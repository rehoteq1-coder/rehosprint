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

    // Re-skin the projector screen with the event's own brand.
    RehoSprint.loadBranding(eventId).then((brand) => RehoSprint.applyBranding(brand));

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
        stopCelebration();
        lastQuestionId = null;
        lastRevealedQuestionId = null;
        lastLeaderboard = [];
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
      if (celebratedSessionId !== activeSessionId) {
        celebratedSessionId = activeSessionId;
        startCelebration();
      }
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
  // Below it, the time every participant spent answering is shown, correct
  // or not, so the room can see who answered and how fast.
  async function renderFastestList(cq) {
    const listEl = $("d-fastest-list");
    const timesEl = $("d-answer-times");
    listEl.innerHTML = "";
    if (timesEl) timesEl.innerHTML = "";

    const snap = await db.ref(`events/${eventId}/sessions/${activeSessionId}/answers/${cq.id}`).get();
    if (!snap.exists()) return;

    const answers = snap.val();
    const correctEntries = Object.entries(answers)
      .filter(([, a]) => a.correct)
      .map(([uid, a]) => ({ uid, ...a }))
      .sort((a, b) => a.answerTimeMs - b.answerTimeMs);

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

    if (!timesEl) return;
    const everyone = Object.entries(answers)
      .map(([uid, a]) => ({ uid, ...a }))
      .filter((a) => typeof a.answerTimeMs === "number")
      .sort((a, b) => a.answerTimeMs - b.answerTimeMs);
    if (everyone.length <= correctEntries.length) return;
    const title = document.createElement("p");
    title.className = "d-times-title";
    title.textContent = "Time spent answering";
    timesEl.appendChild(title);
    const wrap = document.createElement("div");
    wrap.className = "d-times-list";
    everyone.forEach((entry, i) => {
      const name = (participantsMap[entry.uid] && participantsMap[entry.uid].name) || "Participant";
      const chip = document.createElement("span");
      chip.className = "d-time-chip" + (entry.correct ? " correct" : "");
      chip.style.animationDelay = `${0.2 + i * 0.08}s`;
      chip.innerHTML = `${escapeHtml(name)}<b>${(entry.answerTimeMs / 1000).toFixed(1)}s</b>` +
        (entry.correct ? "\u2713" : "\u2717");
      wrap.appendChild(chip);
    });
    timesEl.appendChild(wrap);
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

  let lastLeaderboard = [];

  async function renderLadder() {
    const snap = await db.ref(`events/${eventId}/sessions/${activeSessionId}/scores`).get();
    const leaderboard = RehoSprint.buildLeaderboard(snap.val());
    lastLeaderboard = leaderboard;

    // Total time each participant spent answering across the whole session.
    let totalTimeMs = {};
    try {
      const ansSnap = await db.ref(`events/${eventId}/sessions/${activeSessionId}/answers`).get();
      if (ansSnap.exists()) {
        Object.values(ansSnap.val()).forEach((perUser) => {
          Object.entries(perUser || {}).forEach(([uid, a]) => {
            if (a && typeof a.answerTimeMs === "number") {
              totalTimeMs[uid] = (totalTimeMs[uid] || 0) + a.answerTimeMs;
            }
          });
        });
      }
    } catch (err) { console.error("Reading answer times failed:", err); }

    const el = $("d-ladder");
    if (!leaderboard.length) {
      el.innerHTML = `<p class="d-question-text">No scores recorded this session.</p>`;
      return;
    }
    el.innerHTML = leaderboard.slice(0, 10).map(entry => `
      <div class="d-ladder-row">
        <span class="d-ladder-rank">#${entry.rank}</span>
        <span class="d-ladder-name">${escapeHtml(entry.name || "Participant")}</span>
        <span class="d-ladder-time">${totalTimeMs[entry.participantId] ? (totalTimeMs[entry.participantId] / 1000).toFixed(1) + "s" : ""}</span>
        <span class="d-ladder-score">${entry.score} pts</span>
      </div>
    `).join("");
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str || "";
    return div.innerHTML;
  }

  // ----------------------------------------------------------
  // CHAMPION CELEBRATION
  // When the session ends: a gold champion banner on the ladder,
  // bubble + confetti blasts on a full-screen canvas, and a
  // synthesized victory fanfare with bubble pops. No audio files:
  // everything is generated in the browser. Browsers only allow
  // sound after the screen has been tapped once, so the banner
  // shows a small hint until then.
  // ----------------------------------------------------------
  let celebratedSessionId = null;
  let fanfareSessionId = null;
  let celebCanvas = null;
  let celebCtx = null;
  let celebParticles = [];
  let celebRaf = null;
  let audioCtx = null;
  let audioReady = false;
  const CELEB_COLORS = ["#FF7A1A", "#FFD35C", "#22D3EE", "#A78BFA", "#34D399", "#FFFFFF"];

  document.addEventListener("pointerdown", () => {
    const wasReady = audioReady;
    if (initAudio() && !wasReady) {
      const endedPanel = $("d-ended");
      if (endedPanel && endedPanel.classList.contains("active") && fanfareSessionId !== activeSessionId) {
        fanfareSessionId = activeSessionId;
        playFanfare();
      }
    }
  });

  function initAudio() {
    if (audioReady) return true;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      audioCtx = audioCtx || new AC();
      if (audioCtx.state === "suspended") audioCtx.resume();
      audioReady = audioCtx.state === "running";
      if (audioReady) {
        const hint = $("d-sound-hint");
        if (hint) hint.classList.add("hidden");
      }
      return audioReady;
    } catch (err) {
      return false;
    }
  }

  function playFanfare() {
    if (!initAudio()) return;
    const ctx = audioCtx;
    const t0 = ctx.currentTime + 0.05;
    const master = ctx.createGain();
    master.gain.value = 0.5;
    master.connect(ctx.destination);
    const note = (freq, at, dur, type, vol) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, at);
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(vol, at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      osc.connect(g);
      g.connect(master);
      osc.start(at);
      osc.stop(at + dur + 0.05);
    };
    const chord = [261.63, 329.63, 392.0, 523.25];
    chord.forEach((f, i) => note(f, t0 + i * 0.16, 0.35, "triangle", 0.35));
    chord.forEach((f) => note(f, t0 + 0.7, 1.4, "sawtooth", 0.1));
    note(chord[3] * 2, t0 + 0.7, 1.4, "sine", 0.15);
    chord.forEach((f, i) => note(f * 2, t0 + 0.9 + i * 0.12, 0.5, "sine", 0.12));
  }

  function playPops(count) {
    if (!initAudio()) return;
    const ctx = audioCtx;
    for (let i = 0; i < count; i++) {
      const at = ctx.currentTime + Math.random() * 1.2;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      const f = 400 + Math.random() * 700;
      osc.frequency.setValueAtTime(f, at);
      osc.frequency.exponentialRampToValueAtTime(f * 1.8, at + 0.06);
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(0.18, at + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.09);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.15);
    }
  }

  function ensureCelebCanvas() {
    if (celebCanvas) return;
    celebCanvas = $("d-celebration-canvas");
    celebCtx = celebCanvas ? celebCanvas.getContext("2d") : null;
  }

  function sizeCelebCanvas() {
    if (!celebCanvas || !celebCtx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    celebCanvas.width = window.innerWidth * dpr;
    celebCanvas.height = window.innerHeight * dpr;
    celebCanvas.style.width = window.innerWidth + "px";
    celebCanvas.style.height = window.innerHeight + "px";
    celebCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function spawnBubbles(n) {
    const h = window.innerHeight;
    for (let i = 0; i < n; i++) {
      celebParticles.push({
        kind: "bubble",
        x: Math.random() * window.innerWidth,
        y: h + 10 + Math.random() * 60,
        r: 5 + Math.random() * 16,
        vy: -(60 + Math.random() * 120) / 60,
        wobble: Math.random() * Math.PI * 2
      });
    }
  }

  function spawnConfetti(n) {
    for (let i = 0; i < n; i++) {
      celebParticles.push({
        kind: "confetti",
        x: Math.random() * window.innerWidth,
        y: -10 - Math.random() * 90,
        r: 3 + Math.random() * 5,
        vy: 2 + Math.random() * 3,
        vx: (Math.random() - 0.5) * 2,
        rot: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 0.25,
        color: CELEB_COLORS[Math.floor(Math.random() * CELEB_COLORS.length)]
      });
    }
  }

  function celebLoop() {
    if (!celebCtx) return;
    const w = window.innerWidth, h = window.innerHeight;
    celebCtx.clearRect(0, 0, w, h);
    celebParticles = celebParticles.filter((p) => {
      if (p.kind === "bubble") {
        p.y += p.vy;
        p.wobble += 0.04;
        p.x += Math.sin(p.wobble) * 0.8;
        if (p.y < -p.r * 2) return false;
        celebCtx.beginPath();
        celebCtx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        celebCtx.strokeStyle = "rgba(255,255,255,0.75)";
        celebCtx.lineWidth = 1.5;
        celebCtx.stroke();
        celebCtx.beginPath();
        celebCtx.arc(p.x - p.r * 0.3, p.y - p.r * 0.3, p.r * 0.25, 0, Math.PI * 2);
        celebCtx.fillStyle = "rgba(255,255,255,0.5)";
        celebCtx.fill();
      } else {
        p.y += p.vy;
        p.x += p.vx;
        p.rot += p.vr;
        if (p.y > h + 20) return false;
        celebCtx.save();
        celebCtx.translate(p.x, p.y);
        celebCtx.rotate(p.rot);
        celebCtx.fillStyle = p.color;
        celebCtx.fillRect(-p.r, -p.r * 0.6, p.r * 2, p.r * 1.2);
        celebCtx.restore();
      }
      return true;
    });
    if (celebParticles.length) {
      celebRaf = requestAnimationFrame(celebLoop);
    } else {
      celebRaf = null;
      celebCtx.clearRect(0, 0, w, h);
    }
  }

  function startCelebration() {
    ensureCelebCanvas();
    if (!celebCanvas || !celebCtx) return;
    sizeCelebCanvas();
    const champ = lastLeaderboard[0];
    const banner = $("d-champion");
    if (banner) {
      if (champ) {
        $("d-champion-name").textContent = champ.name || "Participant";
        $("d-champion-score").textContent = `${champ.score} pts`;
        banner.classList.remove("hidden");
      } else {
        banner.classList.add("hidden");
      }
    }
    const hint = $("d-sound-hint");
    if (hint) hint.classList.toggle("hidden", audioReady);
    if (initAudio() && fanfareSessionId !== activeSessionId) {
      fanfareSessionId = activeSessionId;
      playFanfare();
    }
    const blast = () => {
      spawnBubbles(60);
      spawnConfetti(80);
      playPops(14);
      if (!celebRaf) celebRaf = requestAnimationFrame(celebLoop);
    };
    blast();
    setTimeout(blast, 2500);
    setTimeout(blast, 5000);
  }

  function stopCelebration() {
    if (celebRaf) { cancelAnimationFrame(celebRaf); celebRaf = null; }
    celebParticles = [];
    if (celebCtx && celebCanvas) celebCtx.clearRect(0, 0, celebCanvas.width, celebCanvas.height);
    celebratedSessionId = null;
    fanfareSessionId = null;
    const banner = $("d-champion");
    if (banner) banner.classList.add("hidden");
    const hint = $("d-sound-hint");
    if (hint) hint.classList.add("hidden");
  }

  window.addEventListener("resize", () => { if (celebRaf) sizeCelebCanvas(); });
})();
