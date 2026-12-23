// ============================================================
// RehoSprint — Admin Console Logic (admin.html)
// ============================================================
// FIRST-TIME SETUP (Boss T):
// 1. Firebase Console > Authentication > Users > Add user
//    (create your own admin email + password here)
// 2. Copy the User UID shown after creation
// 3. Firebase Console > Realtime Database > add a node:
//      admins/{that-uid} = true
// Only UIDs listed under /admins can access this console.
// ============================================================

(() => {
  // Reuses the same Cloudflare Worker already deployed for lesson-ai.html —
  // no separate Worker needed. It accepts { prompt } and returns text in
  // one of several provider response shapes, handled below.
  const AI_GENERATE_ENDPOINT = "https://lesson-ai.rehoteq.workers.dev";

  let currentUser = null;
  let activeEventId = null;
  let activeEventData = null;
  let questionBank = {}; // { questionId: {...} }
  let aiDraftQuestions = []; // generated-but-not-yet-saved questions
  let stopTimer = null;
  let liveListeners = [];
  let currentLiveEventId = null; // which event the live session listeners belong to
  let participantsData = {}; // { participantId: { name, ... } }
  let participantFilter = "all"; // all | answered | awaiting
  let answeredUids = {}; // { participantId: true } for the current question

  const $ = (id) => document.getElementById(id);

  // ----------------------------------------------------------
  // AUTH
  // Bind the login handler BEFORE touching Firebase: if the
  // sign-in scripts fail to load, a submit should show a message
  // instead of silently reloading the page.
  // ----------------------------------------------------------
  let loginBusy = false;

  function showLoginError(msg) {
    $("admin-login-error").textContent = msg;
  }

  async function enterAdmin(user) {
    // Host gate: verify the signed-in account is an authorized host.
    if (!user || user.isAnonymous) return;
    if (currentUser && currentUser.uid === user.uid) return;
    let adminSnap;
    try {
      adminSnap = await db.ref(`admins/${user.uid}`).get();
    } catch (err) {
      console.error(err);
      showLoginError("Couldn't reach the host list. Check your connection and try again.");
      return;
    }
    if (!adminSnap.exists()) {
      showLoginError("This account isn't authorized as a RehoSprint host. Contact the platform owner to be granted access.");
      await auth.signOut();
      return;
    }
    currentUser = user;
    $("admin-whoami").textContent = user.email;
    $("admin-login-view").classList.add("hidden");
    $("admin-dashboard").classList.remove("hidden");
    loadEvents();
  }

  $("admin-login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (loginBusy) return;
    showLoginError("");
    if (typeof auth === "undefined" || !auth) {
      showLoginError("The sign-in service didn't load. Check your connection and refresh this page.");
      return;
    }
    const btn = $("admin-login-btn");
    const btnText = btn.textContent;
    loginBusy = true;
    btn.disabled = true;
    btn.textContent = "Signing in\u2026";
    try {
      await auth.signInWithEmailAndPassword($("admin-email").value.trim(), $("admin-password").value);
      // Advance explicitly: if this browser already held the session,
      // the auth-state listener will not fire again.
      await enterAdmin(auth.currentUser);
    } catch (err) {
      console.error(err);
      showLoginError(err && err.code === "auth/network-request-failed"
        ? "Connection problem. Check your internet and try again."
        : "Login failed. Check your email and password.");
    } finally {
      loginBusy = false;
      btn.disabled = false;
      btn.textContent = btnText;
    }
  });

  auth.onAuthStateChanged(async (user) => {
    if (!user) {
      currentUser = null;
      $("admin-login-view").classList.remove("hidden");
      $("admin-dashboard").classList.add("hidden");
      return;
    }
    // An anonymous visitor session (from index.html) is not a host
    // session: leave the login form alone instead of bouncing it.
    if (user.isAnonymous) return;
    // A login submit is already running the gate; don't race it.
    if (loginBusy) return;
    await enterAdmin(user);
  });

  $("btn-logout").addEventListener("click", () => auth.signOut());

  // ----------------------------------------------------------
  // NAV
  // ----------------------------------------------------------
  document.querySelectorAll(".nav-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
      document.querySelectorAll(".admin-view").forEach(v => v.classList.remove("active"));
      btn.classList.add("active");
      $(`view-${btn.dataset.view}`).classList.add("active");
      if (btn.dataset.view === "participants") renderParticipantsOverview();
    });
  });

  function unlockEventTabs() {
    document.querySelectorAll(".nav-btn").forEach(b => b.disabled = false);
  }

  // ----------------------------------------------------------
  // EVENTS
  // ----------------------------------------------------------
  function generatePin() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return `SPR-${code}`;
  }

  $("form-create-event").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorEl = $("create-event-error");
    errorEl.textContent = "";

    const name = $("ev-name").value.trim();
    const joinMode = $("ev-join-mode").value;
    const basePoints = parseInt($("ev-base-points").value, 10);
    const maxBonus = parseInt($("ev-max-bonus").value, 10);
    const timer = parseInt($("ev-timer").value, 10);
    const minSchools = parseInt($("ev-min-schools").value, 10);
    const maxSchools = parseInt($("ev-max-schools").value, 10);
    const pin = generatePin();

    try {
      const eventRef = db.ref("events").push();
      const eventId = eventRef.key;
      await eventRef.set({
        name,
        hostUid: currentUser.uid,
        createdAt: firebase.database.ServerValue.TIMESTAMP,
        pin,
        config: {
          join_mode: joinMode,
          base_points: basePoints,
          max_bonus: maxBonus,
          timer_seconds: timer,
          min_schools: minSchools,
          max_schools: maxSchools
        }
      });
      await db.ref(`eventPins/${pin}`).set(eventId);
      $("form-create-event").reset();
      $("ev-base-points").value = 10;
      $("ev-max-bonus").value = 5;
      $("ev-timer").value = 20;
      $("ev-min-schools").value = 16;
      $("ev-max-schools").value = 64;
      loadEvents();
      selectEvent(eventId);
    } catch (err) {
      console.error(err);
      errorEl.textContent = "Couldn't create the event. Check your connection and try again.";
    }
  });

  async function loadEvents() {
    const snap = await db.ref("events").orderByChild("hostUid").equalTo(currentUser.uid).get();
    const listEl = $("events-list");
    listEl.innerHTML = "";
    if (!snap.exists()) {
      listEl.innerHTML = `<p class="muted">No events yet — create one to get started.</p>`;
      return;
    }
    const events = [];
    snap.forEach(child => events.push({ id: child.key, ...child.val() }));
    events.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    events.forEach(ev => {
      const row = document.createElement("div");
      row.className = "list-item";
      row.innerHTML = `
        <div class="list-item-main">
          <div class="list-item-title">${escapeHtml(ev.name)}</div>
          <div class="list-item-sub">${ev.pin} · ${RehoSprint.joinModeLabel(ev.config?.join_mode)}</div>
        </div>
        <button class="btn-small">Manage</button>
      `;
      row.querySelector("button").addEventListener("click", () => selectEvent(ev.id));
      listEl.appendChild(row);
    });
  }

  async function selectEvent(eventId) {
    activeEventId = eventId;
    const snap = await db.ref(`events/${eventId}`).get();
    activeEventData = snap.val();
    $("active-event-name").textContent = activeEventData.name;
    $("active-event-pin").textContent = activeEventData.pin;
    $("active-event-name-2").textContent = activeEventData.name;
    $("active-event-pin-2").textContent = activeEventData.pin;
    $("active-event-name-schools").textContent = activeEventData.name;
    $("active-event-pin-schools").textContent = activeEventData.pin;
    $("active-event-name-draw").textContent = activeEventData.name;
    $("active-event-pin-draw").textContent = activeEventData.pin;
    $("active-event-name-participants").textContent = activeEventData.name;
    $("active-event-pin-participants").textContent = activeEventData.pin;
    $("active-event-name-branding").textContent = activeEventData.name;
    $("active-event-pin-branding").textContent = activeEventData.pin;
    unlockEventTabs();
    loadQuestions();
    resetSessionView();
    setupDisplayLinks(eventId);
    setupRegistrationLink(eventId);
    watchSchools(eventId);
    watchDraw(eventId);
    watchParticipants(eventId);
    loadBrandingForm();
    document.querySelector('.nav-btn[data-view="questions"]').click();
  }

  // ----------------------------------------------------------
  // BRANDING (white-label per event)
  // ----------------------------------------------------------
  // Every event can carry its own brand: the organization's name, a logo,
  // two colours, a tagline and a welcome note, stored at
  // events/{eventId}/branding. The join page, school registration,
  // participant phones and the big display screen re-skin with it, so the
  // brand running the event feels like theirs, not RehoSprint's.
  const BRANDING_DEFAULT_PRIMARY = "#FF6B35";
  const BRANDING_DEFAULT_ACCENT = "#FF3D57";

  async function loadBrandingForm() {
    $("brand-org-name").value = "";
    $("brand-logo-url").value = "";
    $("brand-tagline").value = "";
    $("brand-unit-noun").value = "";
    $("brand-fee-note").value = "";
    $("brand-primary").value = BRANDING_DEFAULT_PRIMARY;
    $("brand-accent").value = BRANDING_DEFAULT_ACCENT;
    $("branding-status").textContent = "";
    $("branding-error").textContent = "";
    try {
      const snap = await db.ref(`events/${activeEventId}/branding`).get();
      const b = snap.val() || {};
      if (b.orgName) $("brand-org-name").value = b.orgName;
      if (b.logoUrl) $("brand-logo-url").value = b.logoUrl;
      if (b.tagline) $("brand-tagline").value = b.tagline;
      if (b.welcomeNote) $("brand-welcome").value = b.welcomeNote;
      if (b.unitNoun) $("brand-unit-noun").value = b.unitNoun;
      if (b.feeNote) $("brand-fee-note").value = b.feeNote;
      if (b.primaryColor) $("brand-primary").value = b.primaryColor;
      if (b.accentColor) $("brand-accent").value = b.accentColor;
    } catch (err) {
      console.error(err);
    }
    updateBrandingPreview(collectBrandingForm());
  }

  function collectBrandingForm() {
    return {
      orgName: $("brand-org-name").value.trim(),
      logoUrl: $("brand-logo-url").value.trim(),
      tagline: $("brand-tagline").value.trim(),
      welcomeNote: $("brand-welcome").value.trim(),
      unitNoun: $("brand-unit-noun").value.trim(),
      feeNote: $("brand-fee-note").value.trim(),
      primaryColor: $("brand-primary").value,
      accentColor: $("brand-accent").value
    };
  }

  function updateBrandingPreview(b) {
    const mark = $("preview-mark");
    const logo = $("preview-logo");
    const isSafeUrl = b.logoUrl && /^https?:\/\/\S+$/i.test(b.logoUrl) && !/[<>"']/.test(b.logoUrl);
    if (isSafeUrl) {
      logo.src = b.logoUrl;
      logo.classList.remove("hidden");
      mark.classList.add("hidden");
    } else {
      logo.classList.add("hidden");
      logo.removeAttribute("src");
      mark.classList.remove("hidden");
      if (b.orgName) {
        mark.textContent = b.orgName;
        mark.style.background = "none";
        mark.style.color = b.primaryColor || BRANDING_DEFAULT_PRIMARY;
      } else {
        mark.innerHTML = 'R<span class="dot">.</span>SPRINT';
        mark.style.background = "";
        mark.style.color = "";
      }
    }
    $("preview-tagline").textContent = b.tagline || "Answer Fast. Rise Fast.";
    $("preview-primary").style.background = b.primaryColor || BRANDING_DEFAULT_PRIMARY;
    $("preview-accent").style.background = b.accentColor || BRANDING_DEFAULT_ACCENT;
    const btn = $("preview-btn");
    if (b.orgName) {
      btn.style.background = b.primaryColor || BRANDING_DEFAULT_PRIMARY;
      const hex = (b.primaryColor || BRANDING_DEFAULT_PRIMARY).replace("#", "");
      const lum = 0.2126 * Math.pow(parseInt(hex.slice(0, 2), 16) / 255, 2.2)
                + 0.7152 * Math.pow(parseInt(hex.slice(2, 4), 16) / 255, 2.2)
                + 0.0722 * Math.pow(parseInt(hex.slice(4, 6), 16) / 255, 2.2);
      btn.style.color = lum > 0.45 ? "#111018" : "#FFFFFF";
    } else {
      btn.style.background = "";
      btn.style.color = "";
    }
  }

  ["brand-org-name", "brand-logo-url", "brand-tagline", "brand-welcome", "brand-unit-noun", "brand-fee-note", "brand-primary", "brand-accent"]
    .forEach((id) => {
      $(id).addEventListener("input", () => updateBrandingPreview(collectBrandingForm()));
    });

  $("form-branding").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorEl = $("branding-error");
    const statusEl = $("branding-status");
    errorEl.textContent = "";
    statusEl.textContent = "";

    const b = collectBrandingForm();
    if (b.logoUrl && !/^https?:\/\//i.test(b.logoUrl)) {
      errorEl.textContent = "The logo URL must start with https://";
      return;
    }

    const clean = {};
    if (b.orgName) clean.orgName = b.orgName;
    if (b.logoUrl) clean.logoUrl = b.logoUrl;
    if (b.tagline) clean.tagline = b.tagline;
    if (b.welcomeNote) clean.welcomeNote = b.welcomeNote;
    if (b.unitNoun) clean.unitNoun = b.unitNoun;
    if (b.feeNote) clean.feeNote = b.feeNote;
    if (b.primaryColor) clean.primaryColor = b.primaryColor;
    if (b.accentColor) clean.accentColor = b.accentColor;

    try {
      if (Object.keys(clean).length === 0) {
        await db.ref(`events/${activeEventId}/branding`).remove();
        statusEl.textContent = "Branding cleared. Every screen shows the RehoSprint look again.";
      } else {
        await db.ref(`events/${activeEventId}/branding`).set(clean);
        statusEl.textContent = "Branding saved. It shows on the join page, school registration, participant phones and the display screen.";
      }
      updateBrandingPreview(collectBrandingForm());
    } catch (err) {
      console.error(err);
      errorEl.textContent = "Couldn't save branding. Check your connection and try again.";
    }
  });

  $("btn-clear-branding").addEventListener("click", async () => {
    if (!confirm("Remove this event's branding? Every screen goes back to the RehoSprint look.")) return;
    try {
      await db.ref(`events/${activeEventId}/branding`).remove();
      await loadBrandingForm();
      $("branding-status").textContent = "Branding cleared. Every screen shows the RehoSprint look again.";
    } catch (err) {
      console.error(err);
      $("branding-error").textContent = "Couldn't clear branding. Check your connection and try again.";
    }
  });

  // ----------------------------------------------------------
  // DISPLAY LINK
  // ----------------------------------------------------------
  function setupDisplayLinks(eventId) {
    const displayUrl = `${window.location.origin}${window.location.pathname.replace("admin.html", "")}display.html?event=${eventId}`;
    [$("link-open-display"), $("link-open-display-2"), $("link-open-display-3")].forEach(a => { if (a) a.href = displayUrl; });

    [$("btn-copy-display-link"), $("btn-copy-display-link-2"), $("btn-copy-display-link-3")].forEach(btn => {
      if (!btn) return;
      btn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(displayUrl);
          const original = btn.textContent;
          btn.textContent = "\u2705 Copied!";
          setTimeout(() => { btn.textContent = original; }, 1800);
        } catch (err) {
          prompt("Copy this link manually:", displayUrl);
        }
      };
    });
  }

  // ----------------------------------------------------------
  // SCHOOLS (registration / activation)
  // ----------------------------------------------------------
  function setupRegistrationLink(eventId) {
    const regUrl = `${window.location.origin}${window.location.pathname.replace("admin.html", "")}register.html?event=${eventId}`;
    $("link-open-register").href = regUrl;
    $("btn-copy-register-link").onclick = async () => {
      try {
        await navigator.clipboard.writeText(regUrl);
        const btn = $("btn-copy-register-link");
        const original = btn.textContent;
        btn.textContent = "\u2705 Copied!";
        setTimeout(() => { btn.textContent = original; }, 1800);
      } catch (err) {
        prompt("Copy this link manually:", regUrl);
      }
    };
  }

  let schoolsData = {};
  let currentFilter = "pending";

  function watchSchools(eventId) {
    db.ref(`events/${eventId}/schools`).on("value", (snap) => {
      // Ignore updates for an event that's no longer the selected one, so a
      // stale listener from a previously managed event can't mix data in.
      if (eventId !== activeEventId) return;
      schoolsData = snap.exists() ? snap.val() : {};
      renderSchoolsSummary();
      renderSchoolsList();
      computeAndRenderPlanPreview();
      if (drawData) renderDrawUI();
    });
  }

  function renderSchoolsSummary() {
    const all = Object.values(schoolsData);
    const activated = all.filter(s => s.status === "activated").length;
    const pending = all.filter(s => s.status === "pending").length;
    $("stat-activated-schools").textContent = activated;
    $("stat-pending-schools").textContent = pending;
    $("stat-total-schools").textContent = all.length;

    const min = activeEventData && activeEventData.config && activeEventData.config.min_schools;
    const max = activeEventData && activeEventData.config && activeEventData.config.max_schools;
    const noteEl = $("schools-target-note");
    if (!min && !max) { noteEl.textContent = ""; return; }

    if (max && activated >= max) {
      noteEl.textContent = `\u2713 Maximum reached (${activated}/${max}) \u2014 consider closing registration.`;
      noteEl.style.color = "#3DFFB0";
    } else if (min && activated < min) {
      noteEl.textContent = `Need at least ${min} activated schools to run the draw \u2014 currently ${activated}/${min}.`;
      noteEl.style.color = "#FFD35C";
    } else {
      noteEl.textContent = `${activated} activated \u00b7 minimum ${min || "\u2014"} \u00b7 maximum ${max || "\u2014"}. Ready to run the draw whenever you close registration.`;
      noteEl.style.color = "";
    }
  }

  // Scope to the schools toolbar so it doesn't collide with the participants
  // filter (which also uses .filter-btn but lives in .participants-toolbar).
  document.querySelectorAll(".schools-filter .filter-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".schools-filter .filter-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      currentFilter = btn.dataset.filter;
      renderSchoolsList();
    });
  });

  function renderSchoolsList() {
    const listEl = $("schools-list");
    let entries = Object.entries(schoolsData);
    if (currentFilter !== "all") {
      entries = entries.filter(([, s]) => s.status === currentFilter);
    }
    entries.sort((a, b) => (a[1].registeredAt || 0) - (b[1].registeredAt || 0));

    if (!entries.length) {
      listEl.innerHTML = `<p class="muted">No schools in this category yet.</p>`;
      return;
    }

    listEl.innerHTML = entries.map(([id, s]) => `
      <div class="school-row" data-id="${id}">
        <div class="school-row-main">
          <div class="school-row-name">${escapeHtml(s.schoolName)}</div>
          <div class="school-row-meta">${escapeHtml(s.contactPerson)} \u00b7 ${escapeHtml(s.contactPhone)} \u00b7 Ref: ${escapeHtml(s.paymentRef)}</div>
        </div>
        <span class="status-pill ${s.status}">${s.status}</span>
        <div class="school-row-actions">
          ${s.status !== "activated" ? `<button class="btn-small activate-btn">Activate</button>` : ""}
          ${s.status !== "rejected" ? `<button class="btn-small danger reject-btn">Reject</button>` : ""}
        </div>
      </div>
    `).join("");

    listEl.querySelectorAll(".activate-btn").forEach(btn => {
      btn.addEventListener("click", (e) => updateSchoolStatus(e.target.closest(".school-row").dataset.id, "activated"));
    });
    listEl.querySelectorAll(".reject-btn").forEach(btn => {
      btn.addEventListener("click", (e) => updateSchoolStatus(e.target.closest(".school-row").dataset.id, "rejected"));
    });
  }

  async function updateSchoolStatus(schoolId, status) {
    if (!activeEventId) return;
    await db.ref(`events/${activeEventId}/schools/${schoolId}/status`).set(status);
  }

  function getFilteredSchoolEntries() {
    let entries = Object.entries(schoolsData);
    if (currentFilter !== "all") {
      entries = entries.filter(([, s]) => s.status === currentFilter);
    }
    entries.sort((a, b) => (a[1].registeredAt || 0) - (b[1].registeredAt || 0));
    return entries;
  }

  $("btn-export-schools-csv").addEventListener("click", () => {
    const entries = getFilteredSchoolEntries();
    if (!entries.length) { alert("No schools to export in the current filter."); return; }

    const header = ["#", "School Name", "Contact Person", "Phone", "Payment Reference", "Status", "Registered At"];
    const rows = entries.map(([, s], i) => [
      i + 1, s.schoolName, s.contactPerson, s.contactPhone, s.paymentRef, s.status,
      s.registeredAt ? new Date(s.registeredAt).toLocaleString() : ""
    ]);
    const csvEscape = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const csv = [header, ...rows].map(row => row.map(csvEscape).join(",")).join("\r\n");

    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeEventData.name.replace(/[^a-z0-9]+/gi, "_")}_schools_${currentFilter}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  $("btn-print-schools").addEventListener("click", () => {
    const entries = getFilteredSchoolEntries();
    if (!entries.length) { alert("No schools to print in the current filter."); return; }

    const rowsHtml = entries.map(([, s], i) => `
      <tr>
        <td>${i + 1}</td>
        <td>${escapeHtml(s.schoolName)}</td>
        <td>${escapeHtml(s.contactPerson)}</td>
        <td>${escapeHtml(s.contactPhone)}</td>
        <td>${escapeHtml(s.paymentRef)}</td>
        <td style="text-transform:capitalize">${escapeHtml(s.status)}</td>
      </tr>
    `).join("");

    const printWindow = window.open("", "_blank");
    printWindow.document.write(`
      <html>
      <head>
        <title>${escapeHtml(activeEventData.name)} \u2014 Registered Schools (${escapeHtml(currentFilter)})</title>
        <style>
          body { font-family: Arial, sans-serif; padding: 30px; color: #111; }
          h1 { font-size: 18px; margin-bottom: 2px; }
          p.meta { color: #666; font-size: 12px; margin-top: 0; margin-bottom: 18px; }
          table { width: 100%; border-collapse: collapse; font-size: 12px; }
          th, td { border: 1px solid #ccc; padding: 6px 8px; text-align: left; }
          th { background: #f0f0f0; }
          @media print { body { padding: 0; } }
        </style>
      </head>
      <body>
        <h1>${escapeHtml(activeEventData.name)} \u2014 Registered Schools</h1>
        <p class="meta">Filter: ${escapeHtml(currentFilter)} \u00b7 Total: ${entries.length} \u00b7 Printed ${new Date().toLocaleString()}</p>
        <table>
          <thead><tr><th>#</th><th>School Name</th><th>Contact Person</th><th>Phone</th><th>Payment Ref</th><th>Status</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <script>window.onload = () => window.print();</script>
      </body>
      </html>
    `);
    printWindow.document.close();
  });

  // ----------------------------------------------------------
  // PARTICIPANTS (live roster for the host)
  // ----------------------------------------------------------
  function watchParticipants(eventId) {
    // Detach any listeners from a previously selected event so a stale
    // event's participant updates can't overwrite the active event's roster.
    detachParticipantsListener();
    participantsData = {};
    answeredUids = {};
    const ref = db.ref(`events/${eventId}/participants`);
    const cb = (snap) => {
      if (eventId !== activeEventId) return;
      participantsData = snap.exists() ? snap.val() : {};
      renderParticipantsList();
    };
    ref.on("value", cb);
    participantsListener = { ref, cb };
    // If a session is active, also watch who answered the current question.
    if (activeSessionId && sessionData && sessionData.currentQuestion) {
      watchCurrentAnswers(eventId, sessionData.currentQuestion.id);
    }
  }
  let participantsListener = null;

  function detachParticipantsListener() {
    if (participantsListener) {
      participantsListener.ref.off("value", participantsListener.cb);
      participantsListener = null;
    }
  }

  function watchCurrentAnswers(eventId, questionId) {
    // Detach any previous answers listener for this event before re-attaching.
    detachAnswersListener();
    if (!questionId || !activeSessionId) return;
    const ref = db.ref(`events/${eventId}/sessions/${activeSessionId}/answers/${questionId}`);
    const cb = (snap) => {
      answeredUids = snap.exists() ? snap.val() : {};
      const statEl = $("stat-answered");
      if (statEl) statEl.textContent = Object.keys(answeredUids).length;
      renderParticipantsList();
    };
    ref.on("value", cb);
    answersListener = { ref, cb };
  }
  let answersListener = null;

  function detachAnswersListener() {
    if (answersListener) {
      answersListener.ref.off("value", answersListener.cb);
      answersListener = null;
    }
  }

  document.querySelectorAll(".participants-toolbar .filter-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".participants-toolbar .filter-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      participantFilter = btn.dataset.participantFilter;
      renderParticipantsList();
    });
  });

  function renderParticipantsList() {
    const panel = $("participants-panel");
    if (!panel) return;

    // Only show the roster while a session is live — it shouldn't sit empty
    // on the Run Session tab before the host hits "Create & Start Session".
    const sessionLive = $("session-live");
    const sessionRunning = !!(activeSessionId && sessionLive && !sessionLive.classList.contains("hidden"));
    if (!sessionRunning) {
      panel.classList.add("hidden");
      return;
    }

    const entries = Object.entries(participantsData);
    const answeredCount = Object.keys(answeredUids).length;

    $("participants-count-label").textContent = `${entries.length} joined · ${answeredCount} answered`;
    panel.classList.remove("hidden");

    const listEl = $("participants-list");
    if (!entries.length) {
      listEl.innerHTML = `<p class="muted">Waiting for participants to join...</p>`;
      return;
    }

    let rows = entries.map(([uid, p]) => ({
      uid,
      name: p.name || p.email || "Participant",
      email: p.email || "",
      answered: !!answeredUids[uid]
    }));

    rows.sort((a, b) => {
      // Answered first, then by name.
      if (a.answered !== b.answered) return a.answered ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    if (participantFilter === "answered") rows = rows.filter(r => r.answered);
    if (participantFilter === "awaiting") rows = rows.filter(r => !r.answered);

    if (!rows.length) {
      listEl.innerHTML = `<p class="muted">No ${participantFilter === "answered" ? "answered" : participantFilter === "awaiting" ? "awaiting" : "matching"} participants.</p>`;
      return;
    }

    listEl.innerHTML = rows.map(r => `
      <div class="participant-row ${r.answered ? "answered" : ""}">
        <span class="participant-status-dot ${r.answered ? "answered" : "awaiting"}"></span>
        <div class="participant-row-main">
          <div class="participant-row-name">${escapeHtml(r.name)}</div>
          ${r.email ? `<div class="participant-row-meta">${escapeHtml(r.email)}</div>` : ""}
        </div>
        <span class="participant-answer-pill">${r.answered ? "Answered" : "Not yet"}</span>
      </div>
    `).join("");
  }

  // ----------------------------------------------------------
  // DRAW
  // ----------------------------------------------------------
  let drawData = null;

  function watchDraw(eventId) {
    db.ref(`events/${eventId}/draw`).on("value", (snap) => {
      if (eventId !== activeEventId) return;
      drawData = snap.exists() ? snap.val() : null;
      renderDrawUI();
    });
  }

  function computeAndRenderPlanPreview() {
    const activated = Object.values(schoolsData).filter(s => s.status === "activated");
    const n = activated.length;
    $("draw-activated-count").textContent = n;
    const plan = RehoSprint.computeGroupPlan(n);
    const min = activeEventData && activeEventData.config && activeEventData.config.min_schools;

    if (!plan.numGroups) {
      $("draw-plan-summary").textContent = "Not enough activated schools yet to plan groups.";
      $("btn-run-draw").disabled = true;
      return;
    }
    const regular = plan.numGroups - plan.groupsWithExtra;
    let summary = plan.groupsWithExtra > 0
      ? `${plan.numGroups} groups \u2014 ${regular} groups of ${plan.baseSize}, ${plan.groupsWithExtra} groups of ${plan.baseSize + 1}.`
      : `${plan.numGroups} groups of ${plan.baseSize} schools each.`;
    if (min && n < min) {
      summary += ` \u26A0\uFE0F Below your minimum of ${min} \u2014 you can still run the draw, but consider waiting for more registrations.`;
    }
    $("draw-plan-summary").textContent = summary;
    $("btn-run-draw").disabled = false;
  }

  $("btn-run-draw").addEventListener("click", async () => {
    const errorEl = $("draw-run-error");
    errorEl.textContent = "";
    const activatedEntries = Object.entries(schoolsData).filter(([, s]) => s.status === "activated");
    const n = activatedEntries.length;
    const plan = RehoSprint.computeGroupPlan(n);
    if (!plan.numGroups) { errorEl.textContent = "Not enough activated schools."; return; }

    if (!confirm(`Run the live draw now for ${n} activated schools, forming ${plan.numGroups} groups? This should only be done once, live on the day of flag-off.`)) return;

    // Fisher-Yates shuffle for a genuinely fair, unbiased draw
    const shuffled = [...activatedEntries];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }

    const groups = {};
    let idx = 0;
    plan.groupSizes.forEach((size, gi) => {
      const groupNum = gi + 1;
      groups[groupNum] = shuffled.slice(idx, idx + size).map(([id]) => id);
      idx += size;
    });

    try {
      await db.ref(`events/${activeEventId}/draw`).set({
        status: "shuffling",
        numGroups: plan.numGroups,
        groupSizes: plan.groupSizes,
        groups,
        revealedGroups: 0,
        totalSchools: n,
        startedAt: firebase.database.ServerValue.TIMESTAMP
      });
    } catch (err) {
      console.error(err);
      errorEl.textContent = "Couldn't save the draw. Check your connection and try again.";
    }
  });

  $("btn-start-reveal").addEventListener("click", async () => {
    await db.ref(`events/${activeEventId}/draw`).update({ status: "revealing", revealedGroups: 1 });
  });

  $("btn-reveal-next-group").addEventListener("click", async () => {
    if (!drawData) return;
    const next = Math.min(drawData.numGroups, (drawData.revealedGroups || 0) + 1);
    const updates = { revealedGroups: next };
    if (next >= drawData.numGroups) updates.status = "complete";
    await db.ref(`events/${activeEventId}/draw`).update(updates);
  });

  $("btn-reset-draw").addEventListener("click", async () => {
    if (!confirm("Reset the draw? This clears all group assignments and cannot be undone.")) return;
    await db.ref(`events/${activeEventId}/draw`).remove();
  });

  function renderDrawUI() {
    if (!drawData) {
      $("draw-setup-card").classList.remove("hidden");
      $("draw-progress-card").classList.add("hidden");
      $("draw-groups-card").classList.add("hidden");
      return;
    }
    $("draw-setup-card").classList.add("hidden");
    $("draw-progress-card").classList.remove("hidden");
    $("draw-groups-card").classList.remove("hidden");

    const statusLabels = {
      shuffling: "\uD83C\uDFB2 Shuffling on the display \u2014 press Start Reveal when the crowd is ready.",
      revealing: `\uD83D\uDCE3 Revealing groups: ${drawData.revealedGroups || 0} of ${drawData.numGroups} shown.`,
      complete: "\u2705 Draw complete \u2014 all groups revealed."
    };
    $("draw-status-text").textContent = statusLabels[drawData.status] || "";

    $("btn-start-reveal").classList.toggle("hidden", drawData.status !== "shuffling");
    $("btn-reveal-next-group").classList.toggle("hidden", drawData.status !== "revealing");

    const revealedCount = drawData.revealedGroups || 0;
    const listEl = $("draw-groups-list");
    const rows = [];
    for (let g = 1; g <= revealedCount; g++) {
      const schoolIds = drawData.groups[g] || [];
      const names = schoolIds.map(id => (schoolsData[id] && schoolsData[id].schoolName) || "Unknown School").join(", ");
      rows.push(`<div class="draw-group-row"><span class="g-num">Group ${g}</span><span class="g-schools">${escapeHtml(names)}</span></div>`);
    }
    listEl.innerHTML = rows.length ? rows.join("") : `<p class="muted">No groups revealed yet.</p>`;
  }

  // ----------------------------------------------------------
  // QUESTIONS
  // ----------------------------------------------------------
  $("form-add-question").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorEl = $("add-question-error");
    errorEl.textContent = "";
    if (!activeEventId) { errorEl.textContent = "Select an event first."; return; }

    const options = Array.from(document.querySelectorAll(".q-option")).map(i => i.value.trim());
    const correctIndex = parseInt(document.querySelector('input[name="q-correct"]:checked').value, 10);
    const text = $("q-text").value.trim();
    const imageUrl = $("q-image").value.trim();
    const timeLimit = $("q-timer").value ? parseInt($("q-timer").value, 10) : null;

    try {
      await db.ref(`events/${activeEventId}/questions`).push({
        text, options, correctIndex,
        imageUrl: imageUrl || null,
        timeLimit: timeLimit || null
      });
      $("form-add-question").reset();
      document.querySelector('input[name="q-correct"][value="0"]').checked = true;
      loadQuestions();
    } catch (err) {
      console.error(err);
      errorEl.textContent = "Couldn't add the question. Try again.";
    }
  });

  $("csv-upload").addEventListener("change", async (e) => {
    const errorEl = $("csv-error");
    errorEl.textContent = "";
    const file = e.target.files[0];
    if (!file || !activeEventId) return;

    try {
      const text = await file.text();
      const rows = parseCSV(text);
      const header = rows[0].map(h => h.trim().toLowerCase());
      const idx = {
        question: header.indexOf("question"),
        a: header.indexOf("optiona"),
        b: header.indexOf("optionb"),
        c: header.indexOf("optionc"),
        d: header.indexOf("optiond"),
        correct: header.indexOf("correct"),
        image: header.indexOf("imageurl"),
        time: header.indexOf("timelimit")
      };
      if ([idx.question, idx.a, idx.b, idx.c, idx.d, idx.correct].some(i => i === -1)) {
        errorEl.textContent = "CSV missing required columns. Need: question, optionA, optionB, optionC, optionD, correct.";
        return;
      }

      const updates = {};
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row || row.every(c => !c || !c.trim())) continue;
        const options = [row[idx.a], row[idx.b], row[idx.c], row[idx.d]].map(s => (s || "").trim());
        const correctLetter = (row[idx.correct] || "A").trim().toUpperCase();
        const correctIndex = "ABCD".indexOf(correctLetter);
        const newRef = db.ref(`events/${activeEventId}/questions`).push();
        updates[newRef.key] = {
          text: (row[idx.question] || "").trim(),
          options,
          correctIndex: correctIndex === -1 ? 0 : correctIndex,
          imageUrl: idx.image !== -1 ? (row[idx.image] || "").trim() || null : null,
          timeLimit: idx.time !== -1 && row[idx.time] ? parseInt(row[idx.time], 10) : null
        };
      }
      await db.ref(`events/${activeEventId}/questions`).update(updates);
      $("csv-upload").value = "";
      loadQuestions();
    } catch (err) {
      console.error(err);
      errorEl.textContent = "Couldn't parse that CSV. Check the format and try again.";
    }
  });

  // Minimal CSV parser — handles quoted fields with embedded commas
  function parseCSV(text) {
    const rows = [];
    let row = [], field = "", inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') { inQuotes = false; }
        else { field += c; }
      } else {
        if (c === '"') inQuotes = true;
        else if (c === ",") { row.push(field); field = ""; }
        else if (c === "\n" || c === "\r") {
          if (field !== "" || row.length) { row.push(field); rows.push(row); row = []; field = ""; }
          if (c === "\r" && text[i + 1] === "\n") i++;
        } else field += c;
      }
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  async function loadQuestions() {
    const snap = await db.ref(`events/${activeEventId}/questions`).get();
    questionBank = snap.exists() ? snap.val() : {};
    const listEl = $("questions-list");
    const ids = Object.keys(questionBank);
    $("question-count").textContent = ids.length;
    listEl.innerHTML = "";
    if (!ids.length) {
      listEl.innerHTML = `<p class="muted">No questions yet.</p>`;
      renderSessionPicker();
      return;
    }
    ids.forEach(qid => {
      const q = questionBank[qid];
      const row = document.createElement("div");
      row.className = "list-item";
      const isDisabled = !!q.disabled;
      row.innerHTML = `
        <div class="list-item-main">
          <div class="list-item-title">${escapeHtml(q.text)}${isDisabled ? ` <span class="status-pill rejected">Disabled</span>` : ""}</div>
          <div class="list-item-sub">Correct: ${escapeHtml(q.options[q.correctIndex] || "")}${q.imageUrl ? " · has image" : ""}</div>
        </div>
        <div class="school-row-actions">
          <button class="btn-small toggle-btn">${isDisabled ? "Enable" : "Disable"}</button>
          <button class="btn-small danger">Delete</button>
        </div>
      `;
      row.querySelector(".toggle-btn").addEventListener("click", async () => {
        const next = !questionBank[qid].disabled;
        await db.ref(`events/${activeEventId}/questions/${qid}/disabled`).set(next);
        loadQuestions();
      });
      row.querySelector(".danger").addEventListener("click", async () => {
        if (!confirm("Delete this question?")) return;
        await db.ref(`events/${activeEventId}/questions/${qid}`).remove();
        loadQuestions();
      });
      listEl.appendChild(row);
    });
    renderSessionPicker();
  }

  $("ai-subject-select").addEventListener("change", (e) => {
    const customInput = $("ai-subject-custom");
    if (e.target.value === "__other__") {
      customInput.classList.remove("hidden");
      customInput.required = true;
      customInput.focus();
    } else {
      customInput.classList.add("hidden");
      customInput.required = false;
      customInput.value = "";
    }
  });

  // ----------------------------------------------------------
  // AI QUESTION GENERATION
  // ----------------------------------------------------------
  $("form-ai-generate").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorEl = $("ai-generate-error");
    errorEl.textContent = "";
    if (!activeEventId) { errorEl.textContent = "Select an event first."; return; }

    const btn = $("btn-ai-generate");
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.innerHTML = `<span class="ai-spinner"></span>Generating...`;

    const selectedSubject = $("ai-subject-select").value;
    const subject = selectedSubject === "__other__" ? $("ai-subject-custom").value.trim() : selectedSubject;
    if (!subject) { errorEl.textContent = "Please select or enter a subject."; btn.disabled = false; btn.textContent = originalLabel; return; }

    const payload = {
      subject,
      topic: $("ai-topic").value.trim(),
      level: $("ai-level").value,
      difficulty: $("ai-difficulty").value,
      count: Math.max(1, Math.min(20, parseInt($("ai-count").value, 10) || 5))
    };

    const prompt = `Generate ${payload.count} multiple-choice quiz questions for a ${payload.level} audience, ${payload.difficulty} difficulty, on the subject "${payload.subject}"${payload.topic ? `, focused specifically on the topic "${payload.topic}"` : ""}.

Return ONLY a valid JSON array, with no markdown formatting, no code fences, and no preamble or explanation text. Each element must have exactly this shape:
{"text": "question text here", "options": ["option A", "option B", "option C", "option D"], "correctIndex": 0}

Rules:
- correctIndex is 0-based (0 = first option, 3 = last option)
- Exactly 4 options per question
- Only one option should be correct
- Questions must be clear, curriculum-appropriate, and unambiguous
- Vary which option position (0-3) is correct across the set — do not always put the answer first`;

    try {
      const res = await fetch(AI_GENERATE_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt })
      });

      const rawResponseText = await res.text();
      let data;
      try {
        data = JSON.parse(rawResponseText);
      } catch (e) {
        throw new Error("Worker returned an invalid response: " + rawResponseText.substring(0, 100));
      }
      if (data.error) throw new Error(data.error.message || data.error || "API error");

      // Handle multiple possible provider response shapes (same pattern as lesson-ai.html)
      let text = "";
      if (data.choices && data.choices[0] && data.choices[0].message) {
        text = data.choices[0].message.content;
      } else if (data.candidates && data.candidates[0]) {
        text = data.candidates[0].content.parts[0].text;
      } else if (data.content && data.content[0]) {
        text = data.content[0].text;
      } else {
        throw new Error("Empty response from AI. Please try again.");
      }

      text = text.trim().replace(/^```json/i, "").replace(/^```/, "").replace(/```$/, "").trim();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        throw new Error("Couldn't parse the AI's response as question data. Try again.");
      }

      aiDraftQuestions = parsed.map(q => ({
        text: q.text || "",
        options: Array.isArray(q.options) && q.options.length === 4 ? q.options : ["", "", "", ""],
        correctIndex: typeof q.correctIndex === "number" ? q.correctIndex : 0
      }));
      renderAIReview();
    } catch (err) {
      console.error(err);
      errorEl.textContent = err.message || "Couldn't generate questions. Try again.";
    } finally {
      btn.disabled = false;
      btn.textContent = originalLabel;
    }
  });

  function renderAIReview() {
    const wrap = $("ai-review-wrap");
    const listEl = $("ai-review-list");
    if (!aiDraftQuestions.length) { wrap.classList.add("hidden"); return; }

    listEl.innerHTML = aiDraftQuestions.map((q, qi) => `
      <div class="ai-review-item" data-index="${qi}">
        <div class="ai-review-item-header">
          <input type="checkbox" class="ai-keep" checked>
          <input type="text" class="ai-text" value="${escapeAttr(q.text)}">
        </div>
        <div class="ai-review-options">
          ${q.options.map((opt, oi) => `
            <div class="option-row">
              <input type="radio" name="ai-correct-${qi}" value="${oi}" ${oi === q.correctIndex ? "checked" : ""}>
              <input type="text" class="ai-option" value="${escapeAttr(opt)}">
            </div>
          `).join("")}
        </div>
      </div>
    `).join("");
    wrap.classList.remove("hidden");
  }

  $("btn-ai-add-selected").addEventListener("click", async () => {
    if (!activeEventId) return;
    const items = Array.from(document.querySelectorAll(".ai-review-item"));
    const updates = {};
    let addedCount = 0;

    items.forEach(item => {
      const keep = item.querySelector(".ai-keep").checked;
      if (!keep) return;
      const text = item.querySelector(".ai-text").value.trim();
      const optionInputs = Array.from(item.querySelectorAll(".ai-option"));
      const options = optionInputs.map(i => i.value.trim());
      const qi = item.dataset.index;
      const correctIndex = parseInt(item.querySelector(`input[name="ai-correct-${qi}"]:checked`).value, 10);
      if (!text || options.some(o => !o)) return;

      const newRef = db.ref(`events/${activeEventId}/questions`).push();
      updates[newRef.key] = { text, options, correctIndex, imageUrl: null, timeLimit: null };
      addedCount++;
    });

    if (!addedCount) { alert("No questions selected to add."); return; }

    await db.ref(`events/${activeEventId}/questions`).update(updates);
    aiDraftQuestions = [];
    $("ai-review-wrap").classList.add("hidden");
    $("form-ai-generate").reset();
    $("ai-subject-custom").classList.add("hidden");
    $("ai-difficulty").value = "medium";
    $("ai-count").value = 5;
    loadQuestions();
  });

  function escapeAttr(str) {
    return (str || "").replace(/"/g, "&quot;");
  }

  // ----------------------------------------------------------
  // SESSIONS
  // ----------------------------------------------------------
  function renderSessionPicker() {
    const picker = $("session-question-picker");
    // Exclude disabled (flagged-wrong) questions so they can't be run.
    const ids = Object.keys(questionBank).filter(qid => !questionBank[qid].disabled);
    if (!ids.length) {
      picker.innerHTML = `<p class="muted">Add questions first.</p>`;
      return;
    }
    picker.innerHTML = ids.map(qid => `
      <label class="picker-row">
        <input type="checkbox" value="${qid}" checked>
        ${escapeHtml(questionBank[qid].text)}
      </label>
    `).join("");
  }

  function resetSessionView() {
    $("session-setup").classList.remove("hidden");
    $("session-live").classList.add("hidden");
    $("session-ended").classList.add("hidden");
    $("participants-panel").classList.add("hidden");
    if (stopTimer) { stopTimer(); stopTimer = null; }
    detachAnswersListener();
    lastWatchedQuestionId = null;
    // Clear any session state carried over from a previously managed event so
    // a stale session can't drive the roster/answers of the newly selected one.
    activeSessionId = null;
    sessionData = null;
    detachLiveListeners();
  }

  let activeSessionId = null;
  let sessionData = null;
  let lastWatchedQuestionId = null;

  $("btn-start-session").addEventListener("click", async () => {
    const errorEl = $("session-setup-error");
    errorEl.textContent = "";
    const checked = Array.from(document.querySelectorAll("#session-question-picker input:checked")).map(i => i.value);
    if (!checked.length) { errorEl.textContent = "Select at least one question."; return; }

    const bonusEnabled = $("session-bonus-toggle").checked;
    const sessionRef = db.ref(`events/${activeEventId}/sessions`).push();
    activeSessionId = sessionRef.key;
    sessionData = {
      status: RehoSprint.SESSION_STATUS.WAITING,
      questionOrder: checked,
      currentIndex: -1,
      bonusEnabled,
      createdAt: firebase.database.ServerValue.TIMESTAMP
    };
    await sessionRef.set(sessionData);

    $("session-setup").classList.add("hidden");
    $("session-live").classList.remove("hidden");
    answeredUids = {};
    participantFilter = "all";
    document.querySelectorAll(".participants-toolbar .filter-btn").forEach(b => b.classList.remove("active"));
    const allBtn = document.querySelector('.participants-toolbar .filter-btn[data-participant-filter="all"]');
    if (allBtn) allBtn.classList.add("active");
    currentLiveEventId = activeEventId;
    attachLiveListeners();
    renderParticipantsList();
    updateProgressLabel();
  });

  $("btn-next-question").addEventListener("click", async () => {
    if (!sessionData) return;
    const nextIndex = sessionData.currentIndex + 1;
    if (nextIndex >= sessionData.questionOrder.length) {
      alert("No more questions in this session. End the session to see final results.");
      return;
    }
    const qid = sessionData.questionOrder[nextIndex];
    const q = questionBank[qid];
    const timeLimit = q.timeLimit || activeEventData.config.timer_seconds;

    const currentQuestion = {
      id: qid,
      text: q.text,
      options: q.options,
      imageUrl: q.imageUrl || null,
      timeLimit,
      // Server timestamp: resolves to the moment the write lands, so every
      // screen starts from the same instant regardless of the host's clock.
      startedAt: firebase.database.ServerValue.TIMESTAMP
    };

    await db.ref(`events/${activeEventId}/sessions/${activeSessionId}`).update({
      currentIndex: nextIndex,
      currentQuestion,
      status: RehoSprint.SESSION_STATUS.LIVE
    });
  });

  $("btn-reveal").addEventListener("click", async () => {
    await db.ref(`events/${activeEventId}/sessions/${activeSessionId}`).update({
      status: RehoSprint.SESSION_STATUS.REVEAL
    });
  });

  // Skip the current live question: void it (remove its answers and roll back
  // the points participants earned from it), then advance to the next one.
  // If there's no next question, the session ends.
  $("btn-skip-question").addEventListener("click", async () => {
    if (!sessionData || !activeSessionId) return;
    const cq = sessionData.currentQuestion;
    if (!cq) { alert("No live question to skip."); return; }

    if (!confirm(`Skip question ${sessionData.currentIndex + 1}? This voids it and removes everyone's points for it.`)) return;

    try {
      // 1. Collect current answers for this question.
      const answersSnap = await db.ref(`events/${activeEventId}/sessions/${activeSessionId}/answers/${cq.id}`).get();
      const answers = answersSnap.exists() ? answersSnap.val() : {};

      // 2. Roll back each participant's score by the points they got here.
      const rollbacks = [];
      Object.entries(answers).forEach(([uid, ans]) => {
        if (!ans || !ans.points) return;
        const pts = ans.points;
        rollbacks.push(db.ref(`events/${activeEventId}/sessions/${activeSessionId}/scores/${uid}`)
          .transaction((current) => {
            const s = (current && current.score) || 0;
            const name = (current && current.name) || "Participant";
            return { ...(current || {}), name, score: Math.max(0, s - pts), lastAnswerTime: (current && current.lastAnswerTime) || RehoSprint.serverNow() };
          }));
      });
      await Promise.all(rollbacks);

      // 3. Remove the voided question's answers.
      await db.ref(`events/${activeEventId}/sessions/${activeSessionId}/answers/${cq.id}`).remove();

      // 4. Advance to the next question, or end the session.
      const nextIndex = sessionData.currentIndex + 1;
      if (nextIndex >= sessionData.questionOrder.length) {
        await db.ref(`events/${activeEventId}/sessions/${activeSessionId}`).update({
          status: RehoSprint.SESSION_STATUS.ENDED
        });
        const scoresSnap = await db.ref(`events/${activeEventId}/sessions/${activeSessionId}/scores`).get();
        renderFinalLeaderboard(RehoSprint.buildLeaderboard(scoresSnap.val()));
        $("session-live").classList.add("hidden");
        $("session-ended").classList.remove("hidden");
        $("participants-panel").classList.add("hidden");
        detachLiveListeners();
        if (stopTimer) { stopTimer(); stopTimer = null; }
      } else {
        const qid = sessionData.questionOrder[nextIndex];
        const q = questionBank[qid];
        const timeLimit = q.timeLimit || activeEventData.config.timer_seconds;
        const currentQuestion = {
          id: qid,
          text: q.text,
          options: q.options,
              imageUrl: q.imageUrl || null,
          timeLimit,
          startedAt: firebase.database.ServerValue.TIMESTAMP
        };
        await db.ref(`events/${activeEventId}/sessions/${activeSessionId}`).update({
          currentIndex: nextIndex,
          currentQuestion,
          status: RehoSprint.SESSION_STATUS.LIVE
        });
      }
    } catch (err) {
      console.error(err);
      alert("Couldn't skip the question. Check your connection and try again.");
    }
  });

  $("btn-end-session").addEventListener("click", async () => {
    if (!confirm("End this session? Final leaderboard will be shown.")) return;
    await db.ref(`events/${activeEventId}/sessions/${activeSessionId}`).update({
      status: RehoSprint.SESSION_STATUS.ENDED
    });
    const scoresSnap = await db.ref(`events/${activeEventId}/sessions/${activeSessionId}/scores`).get();
    const leaderboard = RehoSprint.buildLeaderboard(scoresSnap.val());
    renderFinalLeaderboard(leaderboard);
    $("session-live").classList.add("hidden");
    $("session-ended").classList.remove("hidden");
    $("participants-panel").classList.add("hidden");
    detachLiveListeners();
    if (stopTimer) { stopTimer(); stopTimer = null; }
  });

  $("btn-new-session").addEventListener("click", () => {
    activeSessionId = null;
    sessionData = null;
    $("session-ended").classList.add("hidden");
    $("session-setup").classList.remove("hidden");
    detachAnswersListener();
    lastWatchedQuestionId = null;
    renderSessionPicker();
  });

  $("btn-export-results-csv").addEventListener("click", async () => {
    if (!activeEventId || !activeSessionId) return;
    try {
      const scoresSnap = await db.ref(`events/${activeEventId}/sessions/${activeSessionId}/scores`).get();
      const leaderboard = RehoSprint.buildLeaderboard(scoresSnap.val());
      if (!leaderboard.length) { alert("No results to export for this session."); return; }

      const header = ["Rank", "Participant", "Score", "Last Answer Time"];
      const rows = leaderboard.map((entry) => [
        entry.rank,
        entry.name || "Participant",
        entry.score || 0,
        entry.lastAnswerTime ? new Date(entry.lastAnswerTime).toLocaleString() : ""
      ]);
      const csvEscape = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const csv = [header, ...rows].map((row) => row.map(csvEscape).join(",")).join("\r\n");

      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const eventName = (activeEventData && activeEventData.name) || "rehosprint";
      a.download = `${eventName.replace(/[^a-z0-9]+/gi, "_")}_results.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error(err);
      alert("Couldn't export the results. Check your connection and try again.");
    }
  });

  // ----------------------------------------------------------
  // PARTICIPANTS VIEW: bulk import + roster
  // ----------------------------------------------------------
  async function renderParticipantsOverview() {
    const listEl = $("participants-overview");
    const countEl = $("import-roster-count");
    const entries = Object.entries(participantsData);
    countEl.textContent = `${entries.length} participant${entries.length === 1 ? "" : "s"}`;
    if (!entries.length) {
      listEl.innerHTML = `<p class="muted">No participants yet. Import a list or share the registration link.</p>`;
      return;
    }
    listEl.innerHTML = entries.map(([uid, p]) => {
      const orgLabel = p && p.orgType
        ? `${p.orgType === "church" ? "Church" : "School"}${p.orgName ? ": " + p.orgName : ""}`
        : (p && p.imported ? "imported" : "");
      return `
      <div class="leaderboard-row">
        <span class="leaderboard-name">${escapeHtml((p && p.name) || "Participant")}${orgLabel ? ` <span class="muted">· ${escapeHtml(orgLabel)}</span>` : ""}</span>
        <span class="leaderboard-score muted">${escapeHtml((p && p.email) || "")}</span>
      </div>
    `;
    }).join("");
  }

  function downloadImportCsv(names, eventName) {
    const header = ["Name"];
    const rows = names.map((n) => [n]);
    const csvEscape = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const csv = [header, ...rows].map((row) => row.map(csvEscape).join(",")).join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(eventName || "rehosprint").replace(/[^a-z0-9]+/gi, "_")}_participants.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  $("btn-import-participants").addEventListener("click", async () => {
    const errorEl = $("import-error");
    const statusEl = $("import-status");
    errorEl.textContent = "";
    statusEl.textContent = "";

    if (!activeEventId) { errorEl.textContent = "Choose an event first."; return; }
    // Trim, drop blanks, caps and duplicates within the batch.
    const seen = new Set();
    const names = [];
    for (const raw of $("import-names").value.split(/\r?\n/)) {
      const name = raw.trim();
      if (!name || name.length > 120) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(name);
    }
    const skipped = $("import-names").value.split(/\r?\n/).filter((s) => s.trim()).length - names.length;
    if (!names.length) { errorEl.textContent = "Paste at least one name, one per line."; return; }
    if (names.length > 200) { errorEl.textContent = "Import at most 200 participants at a time."; return; }

    const btn = $("btn-import-participants");
    const btnText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Importing\u2026";
    try {
      // Roster-only import, written straight from the admin console: the host
      // is an admin and already has write access to the event tree, so no
      // Cloud Function (and no Blaze plan) is needed.
      const participantsRef = db.ref(`events/${activeEventId}/participants`);
      const updates = {};
      for (const name of names) {
        updates[participantsRef.push().key] = {
          name,
          email: "",
          imported: true,
          importedAt: firebase.database.ServerValue.TIMESTAMP
        };
      }
      await participantsRef.update(updates);

      const parts = [`${names.length} participant${names.length === 1 ? "" : "s"} added to the roster`];
      if (skipped > 0) parts.push(`${skipped} blank or duplicate line${skipped === 1 ? "" : "s"} skipped`);
      statusEl.textContent = parts.join(" \u00b7 ");

      downloadImportCsv(names, activeEventData && activeEventData.name);
      $("import-names").value = "";
      renderParticipantsOverview();
    } catch (err) {
      console.error(err);
      errorEl.textContent = (err && err.message) || "Import failed. Check your connection and try again.";
    } finally {
      btn.disabled = false;
      btn.textContent = btnText;
    }
  });

  // ----------------------------------------------------------
  // JOIN QR
  // ----------------------------------------------------------
  $("btn-show-join-qr").addEventListener("click", () => {
    if (!activeEventId) return;
    const link = `${location.origin}/index.html?event=${activeEventId}`;
    const qr = window.qrcode(0, "M");
    qr.addData(link);
    qr.make();
    $("join-qr-box").innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2 });
    $("join-qr-link").textContent = link;
    $("join-qr-modal").classList.remove("hidden");
  });

  $("btn-close-join-qr").addEventListener("click", () => {
    $("join-qr-modal").classList.add("hidden");
  });

  $("btn-copy-join-qr-link").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("join-qr-link").textContent);
      $("btn-copy-join-qr-link").textContent = "Copied!";
      setTimeout(() => { $("btn-copy-join-qr-link").textContent = "Copy Link"; }, 1500);
    } catch (err) {
      console.error(err);
    }
  });

  $("btn-print-join-qr").addEventListener("click", () => {
    const win = window.open("", "_blank");
    if (!win) return;
    const eventName = (activeEventData && activeEventData.name) || "RehoSprint";
    const pin = (activeEventData && activeEventData.pin) || "";
    win.document.write(
      `<html><head><title>RehoSprint Join QR</title></head>` +
      `<body style="text-align:center;font-family:sans-serif;">` +
      `<h2>${eventName}</h2>` +
      `<div>${$("join-qr-box").innerHTML}</div>` +
      `<p>Scan to join · PIN ${pin}</p>` +
      `<p>RehoSprint — Answer Fast. Rise Fast.</p>` +
      `</body></html>`
    );
    win.document.close();
    win.focus();
    win.print();
  });

  // ----------------------------------------------------------
  // HOST-SIDE SCORING ENGINE
  // On Firebase's free Spark plan the Cloud Functions triggers in
  // functions/index.js cannot be deployed, so the host console runs
  // the same scoring itself while it is open. The logic mirrors the
  // triggers one for one, so moving to Blaze later changes nothing:
  // deploy the functions and this engine simply stops being needed.
  // The host console must stay open for the whole live session.
  // ----------------------------------------------------------
  let scoringListeners = [];
  let sweepTimer = null;
  let activeSweepFn = null;

  function stopScoringEngine() {
    scoringListeners.forEach(({ ref, cb, type }) => ref.off(type, cb));
    scoringListeners = [];
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    activeSweepFn = null;
  }

  async function hostScoreAnswer(eventId, sessionId, questionId, userId) {
    const sessionRoot = db.ref(`events/${eventId}/sessions/${sessionId}`);
    const answerRef = sessionRoot.child(`answers/${questionId}/${userId}`);
    try {
      const answer = (await answerRef.get()).val();
      if (!answer || answer.scored === true) return;

      const [cfgSnap, sessionSnap, questionSnap, nameSnap] = await Promise.all([
        db.ref(`events/${eventId}/config`).get(),
        sessionRoot.get(),
        db.ref(`events/${eventId}/questions/${questionId}`).get(),
        db.ref(`events/${eventId}/participants/${userId}/name`).get()
      ]);

      const cfg = cfgSnap.val() || {};
      const basePoints = Number(cfg.base_points) || 10;
      const maxBonus = Number(cfg.max_bonus) || 0;

      const session = sessionSnap.val() || {};
      const cq = session.currentQuestion || {};
      const seconds = Number(cq.timeLimit) || Number(cfg.timer_seconds) || 20;
      const timeLimitMs = seconds * 1000;
      const startedAt = Number(cq.startedAt) || 0;

      const question = questionSnap.val() || {};
      const correctIndex = question.correctIndex;
      const selectedIndex = Number(answer.selectedIndex);
      const correct =
        typeof correctIndex === "number" &&
        Number.isInteger(selectedIndex) &&
        selectedIndex === correctIndex;

      let points = 0;
      if (correct) {
        let answerTimeMs = Number(answer.answerTimeMs);
        if (!Number.isFinite(answerTimeMs) || answerTimeMs < 0) answerTimeMs = timeLimitMs;
        // A client that claims a superhuman speed can't earn more than the cap.
        answerTimeMs = Math.min(answerTimeMs, timeLimitMs);
        if (session.bonusEnabled && maxBonus > 0 && startedAt > 0) {
          const fractionRemaining = Math.max(0, (timeLimitMs - answerTimeMs) / timeLimitMs);
          points = basePoints + Math.round(fractionRemaining * maxBonus);
        } else {
          points = basePoints;
        }
      }

      // Transaction: only the write that flips scored to true awards the
      // points, so a second open console can't double-count.
      const result = await answerRef.transaction((cur) => {
        if (!cur || cur.scored === true) return; // already scored or voided
        return { ...cur, correct, points, scored: true, answeredAt: Date.now() };
      });
      if (!result.committed) return;
      const answeredAt = result.snapshot.val().answeredAt;

      const displayName = (nameSnap.exists() && nameSnap.val()) || answer.name || "Participant";
      await sessionRoot.child(`scores/${userId}`).transaction((current) => {
        const prev = (current && current.score) || 0;
        return {
          name: displayName,
          score: prev + points,
          lastAnswerTime: answeredAt
        };
      });
    } catch (err) {
      console.error(`Scoring failed for ${questionId}/${userId}:`, err);
    }
  }

  // Recover fast when the connection comes back or the tab becomes visible
  // again: background tabs get their timers throttled, and a reconnect may
  // have missed events, so run a sweep instead of waiting for the next tick.
  db.ref(".info/connected").on("value", (snap) => {
    if (snap.val() === true && activeSweepFn) {
      setTimeout(() => { if (activeSweepFn) activeSweepFn(); }, 500);
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && activeSweepFn) activeSweepFn();
  });

  function startScoringEngine(eventId, sessionId) {
    stopScoringEngine();
    const sessionRoot = db.ref(`events/${eventId}/sessions/${sessionId}`);
    const answersRef = sessionRoot.child("answers");
    const requestsRef = sessionRoot.child("revealRequests");
    const questionWatch = {};
    const requestWatch = {};

    function watchQuestionAnswers(qSnap) {
      const qid = qSnap.key;
      if (questionWatch[qid]) return;
      const qRef = answersRef.child(qid);
      const cb = (aSnap) => hostScoreAnswer(eventId, sessionId, qid, aSnap.key);
      qRef.on("child_added", cb);
      questionWatch[qid] = { ref: qRef, cb, type: "child_added" };
      scoringListeners.push(questionWatch[qid]);
    }

    function unwatchQuestionAnswers(qSnap) {
      const w = questionWatch[qSnap.key];
      if (!w) return;
      w.ref.off(w.type, w.cb);
      delete questionWatch[qSnap.key];
      scoringListeners = scoringListeners.filter((l) => l !== w);
    }

    answersRef.on("child_added", watchQuestionAnswers);
    scoringListeners.push({ ref: answersRef, cb: watchQuestionAnswers, type: "child_added" });
    answersRef.on("child_removed", unwatchQuestionAnswers);
    scoringListeners.push({ ref: answersRef, cb: unwatchQuestionAnswers, type: "child_removed" });

    // Countdown-zero reveal requests: the same atomic live -> reveal flip
    // the revealOnTimeout trigger performs, guarded to the live question.
    // The guard reads fresh server state inside the transaction, so it is
    // safe to call from the sweep too, even when the local view is stale.
    function flipToReveal(qid) {
      return sessionRoot.transaction((session) => {
        if (!session || session.status !== "live") return session;
        if (!session.currentQuestion || session.currentQuestion.id !== qid) return session;
        return { ...session, status: "reveal" };
      });
    }
    function watchQuestionRequests(rSnap) {
      const qid = rSnap.key;
      if (requestWatch[qid]) return;
      const rRef = requestsRef.child(qid);
      const cb = (uSnap) => {
        flipToReveal(qid).then(() => uSnap.ref.remove().catch(() => {}));
      };
      rRef.on("child_added", cb);
      requestWatch[qid] = { ref: rRef, cb, type: "child_added" };
      scoringListeners.push(requestWatch[qid]);
    }
    requestsRef.on("child_added", watchQuestionRequests);
    scoringListeners.push({ ref: requestsRef, cb: watchQuestionRequests, type: "child_added" });

    // ------------------------------------------------------------
    // SELF-HEALING SWEEP
    // A live connection can stall silently: the socket stays up and
    // writes keep flowing, but the event stream stops delivering, so
    // the answered counter freezes, answers go unscored and reveal
    // requests pile up while everyone waits (seen live on Dec 16,
    // ~18:13, from question 28 onward). Every 10 seconds this re-reads
    // the small session paths directly and does whatever the live
    // listeners would have done, so the console recovers on its own.
    // ------------------------------------------------------------
    async function runSweep() {
      if (!sessionData) return;
      try {
        const [statusSnap, cqSnap, answersSnap, reqSnap] = await Promise.all([
          sessionRoot.child("status").get(),
          sessionRoot.child("currentQuestion").get(),
          answersRef.get(),
          requestsRef.get()
        ]);
        const freshStatus = statusSnap.val();
        const freshCq = cqSnap.val();

        // Score anything the live listeners missed.
        if (answersSnap.exists()) {
          const byQuestion = answersSnap.val();
          for (const qid of Object.keys(byQuestion)) {
            const perUser = byQuestion[qid] || {};
            for (const uid of Object.keys(perUser)) {
              if (perUser[uid] && perUser[uid].scored !== true) {
                hostScoreAnswer(eventId, sessionId, qid, uid);
              }
            }
          }
        }

        // Flip a stalled reveal; the transaction guard keeps it safe.
        if (freshStatus === "live" && reqSnap.exists()) {
          const pending = reqSnap.val();
          for (const qid of Object.keys(pending)) {
            if (pending[qid] && Object.keys(pending[qid]).length) flipToReveal(qid);
          }
        }

        // Re-render the view when the cached copy went stale.
        if (freshStatus !== sessionData.status ||
            (freshCq || {}).id !== ((sessionData.currentQuestion || {}).id)) {
          if (freshCq) sessionData.currentQuestion = freshCq;
          sessionData.status = freshStatus;
          renderLiveState();
        }

        // Refresh the answered counter and roster from live data.
        if (freshCq && answersSnap.exists() && answersSnap.val()[freshCq.id]) {
          answeredUids = answersSnap.val()[freshCq.id];
          const statEl = $("stat-answered");
          if (statEl) statEl.textContent = Object.keys(answeredUids).length;
          renderParticipantsList();
        }
      } catch (err) {
        console.error("Scoring sweep failed:", err);
      }
    }
    activeSweepFn = runSweep;
    sweepTimer = setInterval(runSweep, 10000);

    // The moment the session reaches reveal or ends, copy the correct
    // answer into the current question (attachCorrectIndexOnReveal), and
    // when it ends, sweep any answer that slipped through unscored.
    const onSessionChange = (snap) => {
      const session = snap.val();
      if (!session || !session.currentQuestion) return;
      if (session.status === "reveal" || session.status === "ended") {
        if (typeof session.currentQuestion.correctIndex !== "number") {
          db.ref(`events/${eventId}/questions/${session.currentQuestion.id}`).get().then((qSnap) => {
            const q = qSnap.val();
            if (!q || typeof q.correctIndex !== "number") return;
            return snap.ref.child("currentQuestion/correctIndex").set(q.correctIndex);
          }).catch((err) => console.error(err));
        }
        if (session.status === "ended") sweepUnscoredAnswers();
      }
    };
    sessionRoot.on("value", onSessionChange);
    scoringListeners.push({ ref: sessionRoot, cb: onSessionChange, type: "value" });

    async function sweepUnscoredAnswers() {
      try {
        const answersSnap = await answersRef.get();
        if (!answersSnap.exists()) return;
        const byQuestion = answersSnap.val();
        for (const qid of Object.keys(byQuestion)) {
          for (const uid of Object.keys(byQuestion[qid] || {})) {
            hostScoreAnswer(eventId, sessionId, qid, uid);
          }
        }
      } catch (err) {
        console.error("Final scoring sweep failed:", err);
      }
    }
  }

  function attachLiveListeners() {
    const sessionRef = db.ref(`events/${activeEventId}/sessions/${activeSessionId}`);
    const cb = (snap) => {
      if (activeEventId !== currentLiveEventId) return;
      sessionData = snap.val();
      if (!sessionData) return;
      renderLiveState();
    };
    sessionRef.on("value", cb);
    liveListeners.push({ ref: sessionRef, cb });

    const participantsRef = db.ref(`events/${activeEventId}/participants`);
    const pcb = (snap) => {
      if (activeEventId !== currentLiveEventId) return;
      $("stat-total").textContent = snap.exists() ? Object.keys(snap.val()).length : 0;
    };
    participantsRef.on("value", pcb);
    liveListeners.push({ ref: participantsRef, cb: pcb });

    startScoringEngine(activeEventId, activeSessionId);
  }

  function detachLiveListeners() {
    liveListeners.forEach(({ ref, cb }) => ref.off("value", cb));
    liveListeners = [];
    stopScoringEngine();
    currentLiveEventId = null;
  }

  function renderLiveState() {
    const badge = $("session-status-badge");
    badge.textContent = sessionData.status.toUpperCase();
    badge.className = "status-badge " + (sessionData.status === "live" ? "live" : sessionData.status === "reveal" ? "reveal" : "");

    updateProgressLabel();

    const cq = sessionData.currentQuestion;
    if (!cq) {
      $("current-q-text").textContent = "Press \u201cStart / Next Question\u201d to begin.";
      $("current-q-options").innerHTML = "";
      $("stat-answered").textContent = "0";
      $("stat-time").textContent = "--";
      return;
    }

    // Re-watch who answered whenever the live question changes.
    if (cq.id !== lastWatchedQuestionId) {
      lastWatchedQuestionId = cq.id;
      watchCurrentAnswers(activeEventId, cq.id);
    }

    $("current-q-text").textContent = cq.text;
    $("current-q-options").innerHTML = cq.options.map((opt, i) => `
      <div class="${sessionData.status === 'reveal' && i === cq.correctIndex ? 'correct' : ''}">${escapeHtml(opt)}</div>
    `).join("");

    // Answered count for current question
    db.ref(`events/${activeEventId}/sessions/${activeSessionId}/answers/${cq.id}`).get().then(snap => {
      $("stat-answered").textContent = snap.exists() ? Object.keys(snap.val()).length : 0;
    });

    if (stopTimer) stopTimer();
    if (sessionData.status === "live") {
      stopTimer = RehoSprint.startCountdown(cq.startedAt, cq.timeLimit, (sec) => {
        $("stat-time").textContent = RehoSprint.formatTime(sec);
      }, () => {
        $("stat-time").textContent = "0:00";
      });
    } else {
      $("stat-time").textContent = "--";
    }
  }

  function updateProgressLabel() {
    if (!sessionData) return;
    const total = sessionData.questionOrder.length;
    const current = sessionData.currentIndex + 1;
    $("session-question-progress").textContent = current > 0 ? `Question ${current} of ${total}` : `${total} questions in this session`;
  }

  function renderFinalLeaderboard(leaderboard) {
    const el = $("final-leaderboard");
    if (!leaderboard.length) {
      el.innerHTML = `<p class="muted">No answers were recorded this session.</p>`;
      return;
    }
    el.innerHTML = leaderboard.map(entry => `
      <div class="leaderboard-row">
        <span class="leaderboard-rank">#${entry.rank}</span>
        <span class="leaderboard-name">${escapeHtml(entry.name || "Participant")}</span>
        <span class="leaderboard-score">${entry.score || 0} pts</span>
      </div>
    `).join("");
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str || "";
    return div.innerHTML;
  }
})();
