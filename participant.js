// ============================================================
// RehoSprint — Participant Screen Logic (participant.html)
// ============================================================

(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(window.location.search);
  const eventId = params.get("event");

  let eventData = null;
  let currentUser = null;
  let activeSessionId = null;
  let sessionData = null;
  let lastRenderedQuestionId = null;
  let lastRenderedStatus = null;
  let hasAnsweredCurrent = false;
  let stopTimer = null;
  let stopSessionMeta = null;
  let autoRevealFired = false;

  if (!eventId) {
    document.body.innerHTML = `<div class="p-stage"><p class="p-status-text">Missing event link. Please join again from the RehoSprint home page.</p></div>`;
    return;
  }

  // ----------------------------------------------------------
  // AUTH GATE
  // ----------------------------------------------------------
  auth.onAuthStateChanged(async (user) => {
    if (!user) {
      window.location.href = "index.html";
      return;
    }
    currentUser = user;

    // Database rules only expose name + config to participants; the full
    // event node (question bank with answers, schools) is admin-only now.
    const [nameSnap, cfgSnap] = await Promise.all([
      db.ref(`events/${eventId}/name`).get(),
      db.ref(`events/${eventId}/config`).get(),
    ]);
    if (!nameSnap.exists()) {
      document.body.innerHTML = `<div class="p-stage"><p class="p-status-text">This event no longer exists.</p></div>`;
      return;
    }
    eventData = { name: nameSnap.val(), config: cfgSnap.val() || {} };
    $("p-event-name").textContent = eventData.name;
    $("p-participant-name").textContent = `Playing as ${user.displayName || user.email}`;

    // Re-skin the phone screen with the event's own brand.
    RehoSprint.loadBranding(eventId).then((brand) => RehoSprint.applyBranding(brand));

    listenForActiveSession();
  });

  // ----------------------------------------------------------
  // FIND & FOLLOW THE ACTIVE SESSION
  // ----------------------------------------------------------
  function listenForActiveSession() {
    const sessionsRef = db.ref(`events/${eventId}/sessions`).orderByChild("createdAt").limitToLast(1);
    sessionsRef.on("value", (snap) => {
      if (!snap.exists()) {
        showPanel("p-waiting");
        return;
      }
      let newSessionId = null;
      snap.forEach(child => { newSessionId = child.key; });

      if (newSessionId !== activeSessionId) {
        if (activeSessionId && stopSessionMeta) stopSessionMeta();
        activeSessionId = newSessionId;
        watchSession(activeSessionId);
      }
    });
  }

  function watchSession(sessionId) {
    if (stopSessionMeta) stopSessionMeta();
    // Narrow meta-only subscription: avoids re-downloading the growing
    // answers/scores trees on every answer (a big source of lag).
    stopSessionMeta = RehoSprint.watchSessionMeta(
      db.ref(`events/${eventId}/sessions/${sessionId}`),
      (meta) => {
        sessionData = meta;
        if (!sessionData || !sessionData.status) { showPanel("p-waiting"); return; }
        handleSessionUpdate();
      }
    );
  }

  // ----------------------------------------------------------
  // RENDER BASED ON STATUS
  // ----------------------------------------------------------
  function handleSessionUpdate() {
    const status = sessionData.status;
    const cq = sessionData.currentQuestion;

    if (status === RehoSprint.SESSION_STATUS.WAITING || !cq) {
      showPanel("p-waiting");
      return;
    }

    if (status === RehoSprint.SESSION_STATUS.LIVE) {
      // The meta watcher delivers each key as its own event, so a screen that
      // just joined mid-session can run this while questionOrder is still
      // missing. Wait for the complete meta instead of crashing on the
      // "Question x of y" label.
      if (!sessionData.questionOrder) { showPanel("p-waiting"); return; }
      if (cq.id !== lastRenderedQuestionId) {
        lastRenderedQuestionId = cq.id;
        hasAnsweredCurrent = false;
        autoRevealFired = false;
        renderQuestion(cq);
        checkExistingAnswer(cq);
      }
      showPanel("p-live");
      startPersonalTimer(cq);
      lastRenderedStatus = status;
      return;
    }

    if (status === RehoSprint.SESSION_STATUS.REVEAL) {
      // Never touch lastRenderedQuestionId here. When the host advances, the
      // meta children (currentIndex, currentQuestion, status) arrive as
      // separate child events, so a currentQuestion event for the NEXT
      // question can land while status is still the stale "reveal". Recording
      // that id here made the following LIVE event think the question was
      // already rendered, leaving participants locked on the previous question
      // with a restarted timer. (The display screen tracks its reveal in a
      // separate variable and never had this bug.)
      renderReveal(cq);
      showPanel("p-reveal");
      lastRenderedStatus = status;
      return;
    }

    if (status === RehoSprint.SESSION_STATUS.ENDED) {
      renderFinal();
      showPanel("p-ended");
      lastRenderedStatus = status;
    }
  }

  function showPanel(id) {
    document.querySelectorAll(".p-panel").forEach(p => p.classList.remove("active"));
    $(id).classList.add("active");
  }

  // ----------------------------------------------------------
  // LIVE QUESTION
  // ----------------------------------------------------------
  function renderQuestion(cq) {
    $("p-progress").textContent = `Question ${sessionData.currentIndex + 1} of ${sessionData.questionOrder.length}`;
    $("p-question-text").textContent = cq.text;

    const img = $("p-question-image");
    if (cq.imageUrl) { img.src = cq.imageUrl; img.classList.remove("hidden"); }
    else { img.classList.add("hidden"); }

    const optionsEl = $("p-options");
    optionsEl.innerHTML = "";
    $("p-locked-msg").classList.add("hidden");
    optionsEl.classList.remove("hidden");

    cq.options.forEach((opt, i) => {
      const btn = document.createElement("button");
      btn.className = "p-option-btn";
      btn.textContent = opt;
      btn.addEventListener("click", () => submitAnswer(cq, i, btn));
      optionsEl.appendChild(btn);
    });
  }

  async function checkExistingAnswer(cq) {
    const snap = await db.ref(`events/${eventId}/sessions/${activeSessionId}/answers/${cq.id}/${currentUser.uid}`).get();
    if (snap.exists()) {
      hasAnsweredCurrent = true;
      lockOptions(snap.val().selectedIndex);
    }
  }

  function lockOptions(selectedIndex) {
    const buttons = Array.from(document.querySelectorAll(".p-option-btn"));
    buttons.forEach((btn, i) => {
      btn.disabled = true;
      if (i === selectedIndex) btn.classList.add("selected");
    });
    $("p-locked-msg").classList.remove("hidden");
  }

  async function submitAnswer(cq, selectedIndex, btnEl) {
    if (hasAnsweredCurrent) return;
    hasAnsweredCurrent = true;
    lockOptions(selectedIndex);

    // Compare against the server-consistent clock so a device whose clock
    // drifts from the host can't gain an unfair speed bonus / answer-time rank.
    const answerTimeMs = RehoSprint.serverNow() - cq.startedAt;

    // The client submits only what the participant did. Correctness, points
    // and score accumulation are computed by the server-side scoring trigger
    // (functions/index.js), so a tampered browser can't read the answer early
    // or write itself a bigger score.
    try {
      await db.ref(`events/${eventId}/sessions/${activeSessionId}/answers/${cq.id}/${currentUser.uid}`)
        .set({ selectedIndex, answerTimeMs });
    } catch (err) {
      console.error("Answer submit failed:", err);
      // Give the participant their buttons back so they can try again.
      hasAnsweredCurrent = false;
      document.querySelectorAll(".p-option-btn").forEach((b) => {
        b.disabled = false;
        b.classList.remove("selected");
      });
      $("p-locked-msg").classList.add("hidden");
    }
  }

  // ----------------------------------------------------------
  // TIMER
  // ----------------------------------------------------------
  function startPersonalTimer(cq) {
    if (stopTimer) stopTimer();
    stopTimer = RehoSprint.startCountdown(cq.startedAt, cq.timeLimit, (sec) => {
      const el = $("p-timer");
      el.textContent = sec;
      el.classList.toggle("urgent", sec <= 5);
    }, () => {
      $("p-timer").textContent = "0";
      autoReveal(cq.id);
    });
  }

  // When the clock runs out, ask the server to move everyone to REVEAL
  // together instead of staring at 0:00. The client only files a reveal
  // request; the scoring trigger (functions/index.js) performs the actual
  // transition, so no client can forge or clobber session state. If the host
  // already skipped/advanced/ended, the request is simply ignored.
  function autoReveal(cqId) {
    if (autoRevealFired) return;
    if (!sessionData || !sessionData.currentQuestion) return;
    if (sessionData.status !== RehoSprint.SESSION_STATUS.LIVE) return;
    if (sessionData.currentQuestion.id !== cqId) return;
    autoRevealFired = true;
    db.ref(`events/${eventId}/sessions/${activeSessionId}/revealRequests/${cqId}/${currentUser.uid}`)
      .set(true)
      .catch((err) => {
        console.error("Auto-reveal failed:", err);
        autoRevealFired = false;
      });
  }

  // ----------------------------------------------------------
  // REVEAL
  // ----------------------------------------------------------
  async function renderReveal(cq) {
    if (stopTimer) stopTimer();
    const snap = await db.ref(`events/${eventId}/sessions/${activeSessionId}/answers/${cq.id}/${currentUser.uid}`).get();
    const iconEl = $("p-result-icon");
    const textEl = $("p-result-text");
    const pointsEl = $("p-result-points");

    if (!snap.exists()) {
      iconEl.textContent = "⏱️";
      textEl.textContent = "No answer submitted";
      textEl.className = "p-result-text";
      pointsEl.textContent = "";
      return;
    }
    const answer = snap.val();
    if (answer.correct) {
      iconEl.textContent = "✅";
      textEl.textContent = "Correct!";
      textEl.className = "p-result-text correct";
      pointsEl.textContent = `+${answer.points} points`;
    } else {
      iconEl.textContent = "❌";
      textEl.textContent = "Not quite";
      textEl.className = "p-result-text wrong";
      pointsEl.textContent = "+0 points";
    }
  }

  // ----------------------------------------------------------
  // SESSION ENDED
  // ----------------------------------------------------------
  async function renderFinal() {
    const snap = await db.ref(`events/${eventId}/sessions/${activeSessionId}/scores`).get();
    const leaderboard = RehoSprint.buildLeaderboard(snap.val());
    const mine = leaderboard.find(e => e.participantId === currentUser.uid);

    $("p-rank-badge").textContent = mine ? `#${mine.rank}` : "—";
    $("p-final-score").textContent = `${mine ? mine.score : 0} pts`;

    const listEl = $("p-leaderboard");
    listEl.innerHTML = leaderboard.slice(0, 5).map(entry => `
      <div class="leaderboard-row">
        <span class="leaderboard-rank">#${entry.rank}</span>
        <span class="leaderboard-name">${escapeHtml(entry.name || "Participant")}${entry.participantId === currentUser.uid ? " (you)" : ""}</span>
        <span class="leaderboard-score">${entry.score} pts</span>
      </div>
    `).join("");
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str || "";
    return div.innerHTML;
  }
})();
