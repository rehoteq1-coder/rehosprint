// ============================================================
// RehoSprint — Central Display Logic (display.html)
// No login required — signs in anonymously to satisfy Firebase
// read rules (auth != null), then follows the event's active session.
// ============================================================

(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(window.location.search);
  const eventId = params.get("event");

  let eventData = null;
  let activeSessionId = null;
  let sessionData = null;
  let lastQuestionId = null;
  let lastRevealedQuestionId = null;
  let stopTimer = null;
  let stopSessionMeta = null;
  let stopAnsweredCount = null;
  let participantsMap = {};
  let schoolsMap = {};
  let drawBlocking = false;
  let renderedGroupNums = new Set();

  if (!eventId) {
    document.body.innerHTML = `<div class="d-panel active"><p class="d-question-text">Missing event link. Open this display using the URL provided in the admin console.</p></div>`;
    return;
  }

  auth.signInAnonymously().then(init).catch((err) => {
    console.error(err);
    document.body.innerHTML = `<div class="d-panel active"><p class="d-question-text">Couldn't connect. Check your internet connection.</p></div>`;
  });

  async function init() {
    // Database rules only expose name + pin to the display screen; the full
    // event node (question bank with answers, schools) is admin-only now.
    const [nameSnap, pinSnap] = await Promise.all([
      db.ref(`events/${eventId}/name`).get(),
      db.ref(`events/${eventId}/pin`).get(),
    ]);
    if (!nameSnap.exists()) {
      document.body.innerHTML = `<div class="d-panel active"><p class="d-question-text">Event not found.</p></div>`;
      return;
    }
    eventData = { name: nameSnap.val(), pin: pinSnap.val() };
    $("d-event-name").textContent = eventData.name;
    $("d-pin").textContent = eventData.pin;

    db.ref(`events/${eventId}/participants`).on("value", (snap) => {
      participantsMap = snap.exists() ? snap.val() : {};
      $("d-joined-num").textContent = Object.keys(participantsMap).length;
    });

    db.ref(`events/${eventId}/schools`).on("value", (snap) => {
      schoolsMap = snap.exists() ? snap.val() : {};
    });

    db.ref(`events/${eventId}/draw`).on("value", (snap) => {
      const d = snap.val();
      if (d && d.status && d.status !== "complete") {
        drawBlocking = true;
        renderDrawUI(d);
      } else if (drawBlocking) {
        drawBlocking = false;
        renderedGroupNums = new Set();
        render();
      }
    });

    listenForActiveSession();
  }

  function renderDrawUI(d) {
    if (d.status === "shuffling") {
      const names = Object.values(schoolsMap)
        .filter(s => s.status === "activated")
        .map(s => s.schoolName);
      const track = $("draw-marquee-track");
      if (!track.dataset.built) {
        const doubled = [...names, ...names];
        track.innerHTML = doubled.map(n => `<span>${escapeHtml(n)}</span>`).join("");
        track.dataset.built = "1";
      }
      showPanel("d-draw-shuffling");
      return;
    }

    if (d.status === "revealing") {
      $("draw-reveal-progress").textContent = `${d.revealedGroups || 0} / ${d.numGroups} Groups`;
      const board = $("draw-groups-board");
      const revealed = d.revealedGroups || 0;
      for (let g = 1; g <= revealed; g++) {
        if (renderedGroupNums.has(g)) continue;
        renderedGroupNums.add(g);
        const schoolIds = (d.groups && d.groups[g]) || [];
        const card = document.createElement("div");
        card.className = "draw-group-card";
        card.innerHTML = `
          <div class="g-title">Group ${g}</div>
          ${schoolIds.map(id => `<div class="g-school">${escapeHtml((schoolsMap[id] && schoolsMap[id].schoolName) || "School")}</div>`).join("")}
        `;
        board.appendChild(card);
      }
      showPanel("d-draw-revealing");
      return;
    }
  }

  function listenForActiveSession() {
    db.ref(`events/${eventId}/sessions`).orderByChild("createdAt").limitToLast(1).on("value", (snap) => {
      if (!snap.exists()) { showPanel("d-waiting"); return; }
      let newId = null;
      snap.forEach(child => { newId = child.key; });
      if (newId !== activeSessionId) {
        if (activeSessionId && stopSessionMeta) stopSessionMeta();
        if (stopAnsweredCount) { stopAnsweredCount(); stopAnsweredCount = null; }
        activeSessionId = newId;
        // Narrow meta-only subscription (avoids re-downloading answers/scores).
        stopSessionMeta = RehoSprint.watchSessionMeta(
          db.ref(`events/${eventId}/sessions/${activeSessionId}`),
          (meta) => {
            sessionData = meta;
            render();
          }
        );
      }
    });
  }

  function showPanel(id) {
    document.querySelectorAll(".d-panel").forEach(p => p.classList.remove("active"));
    $(id).classList.add("active");
  }

  function render() {
    if (drawBlocking) return;
    const status = sessionData.status;
    const cq = sessionData.currentQuestion;

    if (status === RehoSprint.SESSION_STATUS.WAITING || !cq) {
      showPanel("d-waiting");
      return;
    }

    if (status === RehoSprint.SESSION_STATUS.LIVE) {
      // Same mid-session-join guard as the participant screen: the meta keys
      // arrive one event at a time, so questionOrder can still be missing.
      if (!sessionData.questionOrder) { showPanel("d-waiting"); return; }
      if (cq.id !== lastQuestionId) {
        lastQuestionId = cq.id;
        renderLiveQuestion(cq);
      }
      watchAnsweredCount(cq);
      startTimer(cq);
      showPanel("d-live");
      return;
    }

    if (status === RehoSprint.SESSION_STATUS.REVEAL) {
      if (stopTimer) stopTimer();
      if (stopAnsweredCount) { stopAnsweredCount(); stopAnsweredCount = null; }
      renderRevealQuestion(cq);
      if (lastRevealedQuestionId !== cq.id) {
        lastRevealedQuestionId = cq.id;
        renderFastestList(cq);
      }
      showPanel("d-reveal");
      return;
    }

    if (status === RehoSprint.SESSION_STATUS.ENDED) {
      if (stopTimer) stopTimer();
      if (stopAnsweredCount) { stopAnsweredCount(); stopAnsweredCount = null; }
      renderLadder();
      showPanel("d-ended");
    }
  }

  function renderLiveQuestion(cq) {
    $("d-progress").textContent = `Question ${sessionData.currentIndex + 1} of ${sessionData.questionOrder.length}`;
    $("d-question-text").textContent = cq.text;
    const img = $("d-question-image");
    if (cq.imageUrl) { img.src = cq.imageUrl; img.classList.remove("hidden"); }
    else { img.classList.add("hidden"); }
    $("d-options").innerHTML = cq.options.map(opt => `<div>${escapeHtml(opt)}</div>`).join("");
  }

  function renderRevealQuestion(cq) {
    $("d-reveal-progress").textContent = `Question ${sessionData.currentIndex + 1} of ${sessionData.questionOrder.length}`;
    $("d-reveal-question-text").textContent = cq.text;
    $("d-reveal-options").innerHTML = cq.options.map((opt, i) => `
      <div class="${i === cq.correctIndex ? "correct" : ""}">${escapeHtml(opt)}</div>
    `).join("");
  }

  // Reveals participants who answered correctly, fastest first, with a
  // staggered "climb the ladder" animation — slowest appears first (bottom),
  // fastest appears last (top) for a countdown-style suspense build.
  async function renderFastestList(cq) {
    const listEl = $("d-fastest-list");
    listEl.innerHTML = "";

    const snap = await db.ref(`events/${eventId}/sessions/${activeSessionId}/answers/${cq.id}`).get();
    if (!snap.exists()) return;

    const answers = snap.val();
    const correctEntries = Object.entries(answers)
      .filter(([, a]) => a.correct)
      .map(([uid, a]) => ({ uid, ...a }))
      .sort((a, b) => a.answerTimeMs - b.answerTimeMs);

    if (!correctEntries.length) return;

    // Append slowest -> fastest. Container is column-reverse, so the last
    // element appended renders at the top: the fastest answer lands last.
    const appendOrder = [...correctEntries].reverse();

    appendOrder.forEach((entry, i) => {
      const rank = correctEntries.indexOf(entry) + 1;
      const name = (participantsMap[entry.uid] && participantsMap[entry.uid].name) || "Participant";
      const row = document.createElement("div");
      row.className = "d-fastest-row" + (rank === 1 ? " winner" : "");
      row.style.animationDelay = `${i * 0.4}s`;
      row.innerHTML = `
        <span class="d-fastest-rank">#${rank}</span>
        <span class="d-fastest-name">${escapeHtml(name)}</span>
        <span class="d-fastest-time">${(entry.answerTimeMs / 1000).toFixed(1)}s</span>
        <span class="d-fastest-points">+${entry.points}</span>
      `;
      listEl.appendChild(row);
    });
  }

  function watchAnsweredCount(cq) {
    // Detach any previous answered-count listener before re-attaching so the
    // app doesn't stack listeners (each render currently re-invoked this).
    if (stopAnsweredCount) { stopAnsweredCount(); stopAnsweredCount = null; }
    // Attach to the exact question/session path captured now, so stale
    // listeners can't update the bar for a past question after a session switch.
    const ref = db.ref(`events/${eventId}/sessions/${activeSessionId}/answers/${cq.id}`);
    const cb = (snap) => {
      const answered = snap.exists() ? Object.keys(snap.val()).length : 0;
      const total = Math.max(1, parseInt($("d-joined-num").textContent, 10) || 1);
      $("d-answered-num").textContent = answered;
      $("d-total-num").textContent = $("d-joined-num").textContent;
      $("d-answered-fill").style.width = `${Math.min(100, (answered / total) * 100)}%`;
    };
    ref.on("value", cb);
    stopAnsweredCount = () => ref.off("value", cb);
  }

  function startTimer(cq) {
    if (stopTimer) stopTimer();
    stopTimer = RehoSprint.startCountdown(cq.startedAt, cq.timeLimit, (sec) => {
      const el = $("d-timer");
      el.textContent = RehoSprint.formatTime(sec);
      el.classList.toggle("urgent", sec <= 5);
    }, () => {
      // Auto-advance to reveal when the countdown ends, so nobody is left
      // staring at 0:00 waiting for the host to press Reveal. Uses an atomic
      // transaction so it can't clobber a later state (skipped/ended question).
      autoReveal(cq.id);
    });
  }

  // Fires once when the question timer reaches zero. Asks the server to move
  // the session to REVEAL by filing a reveal request; the scoring trigger
  // (functions/index.js) owns the actual transition, so no client can forge
  // or clobber session state (e.g. if the host already ended the session or
  // skipped the question, the request is ignored).
  function autoReveal(cqId) {
    if (!sessionData || !sessionData.currentQuestion) return;
    if (sessionData.status !== RehoSprint.SESSION_STATUS.LIVE) return;
    if (sessionData.currentQuestion.id !== cqId) return;
    const uid = auth.currentUser && auth.currentUser.uid;
    if (!uid) return;
    db.ref(`events/${eventId}/sessions/${activeSessionId}/revealRequests/${cqId}/${uid}`)
      .set(true)
      .catch((err) => console.error("Auto-reveal failed:", err));
  }

  async function renderLadder() {
    const snap = await db.ref(`events/${eventId}/sessions/${activeSessionId}/scores`).get();
    const leaderboard = RehoSprint.buildLeaderboard(snap.val());
    const el = $("d-ladder");
    if (!leaderboard.length) {
      el.innerHTML = `<p class="d-question-text">No scores recorded this session.</p>`;
      return;
    }
    el.innerHTML = leaderboard.slice(0, 10).map(entry => `
      <div class="d-ladder-row">
        <span class="d-ladder-rank">#${entry.rank}</span>
        <span class="d-ladder-name">${escapeHtml(entry.name || "Participant")}</span>
        <span class="d-ladder-score">${entry.score} pts</span>
      </div>
    `).join("");
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str || "";
    return div.innerHTML;
  }
})();
