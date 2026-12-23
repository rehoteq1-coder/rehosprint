// ============================================================
// RehoSprint — Shared Engine
// Timer, scoring, leaderboard logic used across admin/display/participant
// ============================================================

const RehoSprint = (() => {

  // ----------------------------------------------------------
  // SERVER-TIME CLOCK (cross-device timer + scoring sync)
  // ----------------------------------------------------------
  // Firebase Realtime Database exposes the offset (in ms) between this
  // device's clock and the Firebase server clock at .info/serverTimeOffset.
  // Adding that offset to Date.now() yields the canonical server time, so
  // the countdown and answer timing stay identical across every screen even
  // when devices have skewed clocks (the cause of "my timer is behind /
  // ahead of everyone else"). Without this, a participant whose clock
  // drifts from the host's laptop gets a shifted countdown.
  let serverTimeOffset = 0;

  function initServerClock() {
    if (typeof db === "undefined" || !db.ref) return;
    db.ref(".info/serverTimeOffset").on("value", (snap) => {
      serverTimeOffset = typeof snap.val() === "number" ? snap.val() : 0;
    });
  }
  initServerClock();

  function serverNow() {
    return Date.now() + serverTimeOffset;
  }

  // ----------------------------------------------------------
  // SCORING
  // ----------------------------------------------------------
  /**
   * Calculates score for a correct answer.
   * @param {number} basePoints - flat points for a correct answer (event config)
   * @param {boolean} bonusEnabled - whether speed bonus is active for this session
   * @param {number} maxBonus - max bonus points possible (event config)
   * @param {number} timeLimitMs - total time allowed for the question
   * @param {number} answerTimeMs - time taken by participant to answer
   * @returns {number} total points awarded
   */
  function calculateScore({ basePoints = 10, bonusEnabled = false, maxBonus = 5, timeLimitMs, answerTimeMs }) {
    if (!bonusEnabled) return basePoints;
    if (typeof timeLimitMs !== "number" || typeof answerTimeMs !== "number" || timeLimitMs <= 0) {
      return basePoints;
    }
    const fractionRemaining = Math.max(0, (timeLimitMs - answerTimeMs) / timeLimitMs);
    const bonus = Math.round(fractionRemaining * maxBonus);
    return basePoints + bonus;
  }

  // ----------------------------------------------------------
  // TIMER
  // ----------------------------------------------------------
  /**
   * Creates a countdown timer synced to a fixed startedAt server timestamp,
   * so every screen (display + all participants) shows the same countdown
   * regardless of local clock drift.
   *
   * @param {number} startedAt - epoch ms when the question went live (server time)
   * @param {number} durationSeconds - total countdown duration
   * @param {function} onTick - callback(secondsRemaining)
   * @param {function} onEnd - callback() fired once when timer hits 0
   * @returns {function} stop - call to clear the interval
   */
  function startCountdown(startedAt, durationSeconds, onTick, onEnd) {
    let ended = false;
    const intervalId = setInterval(() => {
      const elapsedMs = serverNow() - startedAt;
      const remainingMs = (durationSeconds * 1000) - elapsedMs;
      const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
      onTick(remainingSec);
      if (remainingMs <= 0 && !ended) {
        ended = true;
        clearInterval(intervalId);
        onEnd();
      }
    }, 250);
    return () => clearInterval(intervalId);
  }

  // ----------------------------------------------------------
  // NARROW SESSION WATCH (performance)
  // ----------------------------------------------------------
  // Historically display.js / participant.js subscribed to the entire
  // session node with .on("value"), which also carries the growing
  // `answers` and `scores` subtrees. Every time a participant answered,
  // every open screen re-downloaded the WHOLE session and re-rendered —
  // the main cause of lag as the room filled up. This helper subscribes
  // only to the small meta fields a live screen actually needs, so the
  // heavy answer/score trees are never pulled during playback. Screens
  // that need answers still read them with their own narrow listeners.
  const SESSION_META_KEYS = ["status", "currentIndex", "currentQuestion", "questionOrder", "bonusEnabled", "createdAt"];

  /**
   * Listen to just the meta children of a session node and assemble a
   * lightweight sessionData object. Answers/scores are intentionally omitted.
   * @param {object} sessionRef - a Firebase reference to the session node
   * @param {function} onChange - callback(sessionMetaObject)
   * @returns {function} stop - detach all child listeners
   */
  function watchSessionMeta(sessionRef, onChange) {
    const listeners = [];
    const data = {};
    // The meta keys arrive as separate child events, so a burst of writes
    // (the host advancing a question touches currentIndex, currentQuestion
    // and status in one update) can fire onChange with a half-old,
    // half-new mix: the old question re-renders, or the next question's
    // reveal flashes "No answer submitted" before the live event lands.
    // Coalesce every burst into one short debounce, then re-read all the
    // meta paths together so onChange always sees a consistent snapshot.
    let pendingTimer = null;
    const stopped = { value: false };
    const refresh = async () => {
      if (stopped.value) return;
      try {
        const snaps = await Promise.all(
          SESSION_META_KEYS.map((key) => sessionRef.child(key).get())
        );
        if (stopped.value) return;
        let changed = false;
        SESSION_META_KEYS.forEach((key, i) => {
          const snap = snaps[i];
          if (snap.exists()) {
            const val = snap.val();
            if (data[key] !== val) { data[key] = val; changed = true; }
          }
        });
        if (changed && Object.keys(data).length > 0) onChange({ ...data });
      } catch (err) {
        console.error("watchSessionMeta refresh failed:", err);
      }
    };
    const scheduleRefresh = () => {
      if (pendingTimer || stopped.value) return;
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        refresh();
      }, 150);
    };
    SESSION_META_KEYS.forEach((key) => {
      const ref = sessionRef.child(key);
      const cb = (snap) => {
        data[key] = snap.val();
        scheduleRefresh();
      };
      ref.on("value", cb);
      listeners.push({ ref, cb });
    });
    // A dropped connection can lose events entirely; when it comes back,
    // re-read the meta so a missed "next question" never strands a screen.
    const connectedRef = sessionRef.root.child(".info/connected");
    const connectedCb = (snap) => {
      if (snap.val() === true) scheduleRefresh();
    };
    connectedRef.on("value", connectedCb);
    listeners.push({ ref: connectedRef, cb: connectedCb });
    // Slow safety re-read: a socket can stay alive while its event stream
    // silently stalls (seen live on Dec 16 on flaky mobile networks), so no
    // child event and no reconnect fires anything. A once-every-10s re-read
    // guarantees every screen catches up on its own, no matter what stalled.
    const safetyTimer = setInterval(() => {
      if (!stopped.value) scheduleRefresh();
    }, 10000);
    return () => {
      stopped.value = true;
      clearInterval(safetyTimer);
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
      listeners.forEach(({ ref, cb }) => ref.off("value", cb));
    };
  }

  // ----------------------------------------------------------
  // EVENT BRANDING (white-label per event)
  // ----------------------------------------------------------
  // Each event can carry its own brand: the organization's name, a logo,
  // two colours, a tagline and a welcome note, stored at
  // events/{eventId}/branding. The screens a school or church's
  // contestants and audience see (join page, registration, participant
  // phones, the big display) then feel like the brand running the event,
  // not RehoSprint. Readable by any signed-in visitor, writable only by
  // admins through the events-level rules.
  const BRAND_HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
  const BRAND_DEFAULT_PRIMARY = "#FF6B35";
  const BRAND_DEFAULT_ACCENT = "#FF3D57";

  function normalizeBrandHex(value, fallback) {
    if (typeof value === "string" && BRAND_HEX_RE.test(value.trim())) {
      const hex = value.trim();
      return hex.length === 4
        ? "#" + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3]
        : hex.toLowerCase();
    }
    return fallback;
  }

  // Relative luminance (WCAG): decides dark or light text on the brand colour.
  function brandLuminance(hex) {
    const v = hex.replace("#", "");
    const rgb = [0, 2, 4]
      .map((i) => parseInt(v.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  }

  function brandSafeUrl(url) {
    return typeof url === "string"
      && /^https?:\/\/\S+$/i.test(url.trim())
      && !/[<>"']/.test(url.trim());
  }

  /**
   * Reads an event's branding node. Resolves null when none is set or the
   * read fails, so every page keeps the default RehoSprint look.
   */
  function loadBranding(eventId) {
    if (!eventId || typeof db === "undefined" || !db.ref) return Promise.resolve(null);
    return db.ref(`events/${eventId}/branding`).get()
      .then((snap) => (snap.exists() ? snap.val() : null))
      .catch((err) => {
        console.warn("branding load failed:", err);
        return null;
      });
  }

  /**
   * Applies branding to the current page: CSS colour variables, the
   * .brand-applied class that activates the branded styles in
   * branding.css, and the [data-brand-*] slots in the markup.
   * Returns the normalized branding object, or null when nothing applied.
   */
  function applyBranding(branding) {
    if (!branding) return null;
    const b = {};

    const orgName = typeof branding.orgName === "string" ? branding.orgName.trim().slice(0, 80) : "";
    if (orgName) b.orgName = orgName;
    if (brandSafeUrl(branding.logoUrl)) b.logoUrl = branding.logoUrl.trim();
    const tagline = typeof branding.tagline === "string" ? branding.tagline.trim().slice(0, 120) : "";
    if (tagline) b.tagline = tagline;
    const welcome = typeof branding.welcomeNote === "string" ? branding.welcomeNote.trim().slice(0, 200) : "";
    if (welcome) b.welcomeNote = welcome;
    // Who registers (School, Church, Team, Agency...) and the registration
    // fee line: makes the public registration page speak the brand's
    // language. Consumers apply their own defaults when absent.
    const unitNoun = typeof branding.unitNoun === "string" ? branding.unitNoun.trim().slice(0, 24) : "";
    if (unitNoun) b.unitNoun = unitNoun;
    const feeNote = typeof branding.feeNote === "string" ? branding.feeNote.trim().slice(0, 120) : "";
    if (feeNote) b.feeNote = feeNote;
    b.primaryColor = normalizeBrandHex(branding.primaryColor, BRAND_DEFAULT_PRIMARY);
    b.accentColor = normalizeBrandHex(branding.accentColor, BRAND_DEFAULT_ACCENT);
    b.onPrimary = brandLuminance(b.primaryColor) > 0.45 ? "#111018" : "#FFFFFF";

    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--brand-primary", b.primaryColor);
    rootStyle.setProperty("--brand-accent", b.accentColor);
    rootStyle.setProperty("--brand-on-primary", b.onPrimary);
    document.body.classList.add("brand-applied");

    if (b.orgName) {
      document.querySelectorAll("[data-brand-mark]").forEach((el) => { el.textContent = b.orgName; });
    }
    document.querySelectorAll("[data-brand-logo]").forEach((el) => {
      if (b.logoUrl) {
        el.src = b.logoUrl;
        el.classList.add("brand-logo-on");
        el.addEventListener("error", () => el.classList.remove("brand-logo-on"));
      }
    });
    if (b.logoUrl) {
      document.querySelectorAll("[data-brand-mark]").forEach((el) => el.classList.add("brand-mark-hidden"));
    }
    if (b.tagline) {
      document.querySelectorAll("[data-brand-tagline]").forEach((el) => { el.textContent = b.tagline; });
    }
    if (b.welcomeNote) {
      document.querySelectorAll("[data-brand-welcome]").forEach((el) => {
        el.textContent = b.welcomeNote;
        el.style.display = "block";
      });
    }
    return b;
  }

  // ----------------------------------------------------------
  // LEADERBOARD
  // ----------------------------------------------------------
  /**
   * Converts a scores object { participantId: { score, name, ... } }
   * into a sorted leaderboard array, highest score first.
   * Ties broken by earliest lastAnswerTime (rewards consistency).
   */
  function buildLeaderboard(scoresObj) {
    if (!scoresObj) return [];
    return Object.entries(scoresObj)
      .map(([participantId, data]) => ({ participantId, ...data }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (a.lastAnswerTime || Infinity) - (b.lastAnswerTime || Infinity);
      })
      .map((entry, index) => ({ ...entry, rank: index + 1 }));
  }

  // ----------------------------------------------------------
  // JOIN MODE HELPERS
  // ----------------------------------------------------------
  const JOIN_MODES = {
    LOCAL_WIFI: "local_wifi",
    SHARED_DEVICES: "shared_devices",
    REMOTE_ONLINE: "remote_online"
  };

  function joinModeLabel(mode) {
    switch (mode) {
      case JOIN_MODES.LOCAL_WIFI: return "Local WiFi (own devices)";
      case JOIN_MODES.SHARED_DEVICES: return "Shared/venue devices";
      case JOIN_MODES.REMOTE_ONLINE: return "Remote/Online";
      default: return "Unknown";
    }
  }

  // ----------------------------------------------------------
  // SESSION STATUS CONSTANTS
  // ----------------------------------------------------------
  const SESSION_STATUS = {
    WAITING: "waiting",
    LIVE: "live",
    REVEAL: "reveal",
    ENDED: "ended"
  };

  // ----------------------------------------------------------
  // UTILITIES
  // ----------------------------------------------------------
  function generateId(prefix = "id") {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function formatTime(seconds) {
    const m = Math.floor(seconds / 60).toString().padStart(2, "0");
    const s = Math.floor(seconds % 60).toString().padStart(2, "0");
    return `${m}:${s}`;
  }

  // ----------------------------------------------------------
  // GROUP PLANNING (dynamic — works for any number of schools)
  // ----------------------------------------------------------
  /**
   * Given N activated schools, computes a fair group-stage plan:
   * - numGroups is a power of 2, so the knockout stage that follows
   *   (1 qualifier per group) starts at a clean Round of N.
   * - Groups are sized 3-4 on average (adjustable via targetGroupSize),
   *   split as evenly as possible — some groups get one extra school.
   * Mirrors the same math used for the 200-school example
   * (56 groups of 3 + 8 groups of 4), generalized to any N.
   */
  function computeGroupPlan(n, targetGroupSize = 3.5) {
    if (!n || n < 2) return { numGroups: 0, groupSizes: [], baseSize: 0, groupsWithExtra: 0 };
    let g = Math.pow(2, Math.round(Math.log2(Math.max(1, n / targetGroupSize))));
    g = Math.max(1, Math.min(g, Math.floor(n / 2) || 1));
    while (g > 1 && Math.floor(n / g) < 2) g = g / 2;
    const baseSize = Math.floor(n / g);
    const groupsWithExtra = n % g;
    const groupSizes = [];
    for (let i = 0; i < g; i++) groupSizes.push(i < groupsWithExtra ? baseSize + 1 : baseSize);
    return { numGroups: g, baseSize, groupsWithExtra, groupSizes };
  }

  return {
    calculateScore,
    serverNow,
    startCountdown,
    watchSessionMeta,
    buildLeaderboard,
    JOIN_MODES,
    joinModeLabel,
    SESSION_STATUS,
    generateId,
    formatTime,
    computeGroupPlan,
    loadBranding,
    applyBranding
  };
})();

// Expose globally
window.RehoSprint = RehoSprint;
