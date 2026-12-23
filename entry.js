// ============================================================
// RehoSprint — Entry Page Logic (index.html)
// Handles: event PIN lookup -> login / self-registration -> redirect to participant.html
// ============================================================

(() => {
  const params = new URLSearchParams(window.location.search);
  const tabs = document.querySelectorAll(".tab");
  const forms = {
    join: document.getElementById("form-join"),
    login: document.getElementById("form-login"),
    register: document.getElementById("form-register")
  };

  // Sign in anonymously right away so the PIN lookup below (which happens
  // before the visitor has a real account) is allowed by Firebase's
  // "auth != null" read rules. Logging in or registering afterwards
  // simply replaces this anonymous session with the real account.
  auth.signInAnonymously()
    .then(() => {
      // A scanned event QR code or shared link lands here with
      // ?event=<eventId>: resolve it straight to the register step.
      const preEventId = params.get("event");
      if (!preEventId) return;
      return db.ref(`events/${preEventId}/name`).get().then((snap) => {
        if (!snap.exists()) return;
        resolvedEventId = preEventId;
        sessionStorage.setItem("rehosprint_eventId", resolvedEventId);
        sessionStorage.removeItem("rehosprint_eventPin");
        switchTab("register");
        applyEventBranding(preEventId);
      });
    })
    .catch((err) => console.error("Anonymous sign-in failed:", err));

  function switchTab(name) {
    tabs.forEach(t => t.classList.toggle("active", t.dataset.tab === name));
    Object.entries(forms).forEach(([key, form]) => form.classList.toggle("active", key === name));
  }

  tabs.forEach(tab => {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  });

  // ----------------------------------------------------------
  // STEP 1: Resolve event PIN -> eventId
  // Requires a lookup index at eventPins/{PIN}: eventId
  // (admin.js writes this when an event is created)
  // ----------------------------------------------------------
  let resolvedEventId = sessionStorage.getItem("rehosprint_eventId") || null;

  forms.join.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pin = document.getElementById("event-pin").value.trim().toUpperCase();
    if (!pin) return;

    try {
      const snap = await db.ref(`eventPins/${pin}`).get();
      if (!snap.exists()) {
        alert("We couldn't find an event with that PIN. Check the code and try again.");
        return;
      }
      resolvedEventId = snap.val();
      sessionStorage.setItem("rehosprint_eventId", resolvedEventId);
      sessionStorage.setItem("rehosprint_eventPin", pin);
      switchTab("login");
      applyEventBranding(resolvedEventId);
    } catch (err) {
      console.error(err);
      alert("Something went wrong looking up that event. Check your connection and try again.");
    }
  });

  // ----------------------------------------------------------
  // STEP 2a: Log in (existing participant)
  // ----------------------------------------------------------
  forms.login.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorEl = document.getElementById("login-error");
    errorEl.textContent = "";

    if (!resolvedEventId) {
      errorEl.textContent = "Please join an event with your PIN first.";
      switchTab("join");
      return;
    }

    const email = document.getElementById("login-email").value.trim();
    const password = document.getElementById("login-password").value;

    try {
      const cred = await auth.signInWithEmailAndPassword(email, password);
      await ensureParticipantRecord(cred.user, resolvedEventId);
      goToParticipant(resolvedEventId);
    } catch (err) {
      errorEl.textContent = friendlyAuthError(err);
    }
  });

  // ----------------------------------------------------------
  // STEP 2b: Register (new participant)
  // ----------------------------------------------------------
  forms.register.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errorEl = document.getElementById("register-error");
    errorEl.textContent = "";

    if (!resolvedEventId) {
      errorEl.textContent = "Please join an event with your PIN first.";
      switchTab("join");
      return;
    }

    const name = document.getElementById("reg-name").value.trim();
    const email = document.getElementById("reg-email").value.trim();
    const password = document.getElementById("reg-password").value;
    const orgType = (document.querySelector('input[name="org-type"]:checked') || {}).value || null;
    const orgName = (document.getElementById("reg-org-name").value || "").trim();

    try {
      const cred = await auth.createUserWithEmailAndPassword(email, password);
      await cred.user.updateProfile({ displayName: name });
      await ensureParticipantRecord(cred.user, resolvedEventId, name, { orgType, orgName });
      goToParticipant(resolvedEventId);
    } catch (err) {
      errorEl.textContent = friendlyAuthError(err);
    }
  });

  // ----------------------------------------------------------
  // Helpers
  // ----------------------------------------------------------
  async function ensureParticipantRecord(user, eventId, name, org) {
    const ref = db.ref(`events/${eventId}/participants/${user.uid}`);
    const snap = await ref.get();
    if (!snap.exists()) {
      const record = {
        name: name || user.displayName || "Participant",
        email: user.email,
        joinedAt: firebase.database.ServerValue.TIMESTAMP
      };
      if (org && org.orgType) record.orgType = org.orgType;
      if (org && org.orgName) record.orgName = org.orgName;
      await ref.set(record);
    }
  }

  function goToParticipant(eventId) {
    window.location.href = `participant.html?event=${eventId}`;
  }

  function friendlyAuthError(err) {
    const code = err && err.code;
    const map = {
      "auth/user-not-found": "No account found with that email/phone. Try registering instead.",
      "auth/wrong-password": "Incorrect password. Try again.",
      "auth/email-already-in-use": "That email/phone is already registered. Try logging in instead.",
      "auth/invalid-email": "Please enter a valid email address.",
      "auth/weak-password": "Password should be at least 6 characters.",
      // Firebase's "email enumeration protection" collapses wrong-password and
      // unknown-email into one code, so it must read as a credential problem,
      // not a generic failure.
      "auth/invalid-credential": "Email or password is incorrect. Try again, or register first.",
      "auth/network-request-failed": "Network problem. Check your internet connection and try again.",
      "auth/too-many-requests": "Too many attempts. Wait a minute and try again."
    };
    return map[code] || "Something went wrong. Please try again.";
  }

  // Re-skin the page with the event's own brand (name, logo, colours,
  // welcome note) once we know which event the visitor is joining.
  function applyEventBranding(eventId) {
    RehoSprint.loadBranding(eventId).then((brand) => RehoSprint.applyBranding(brand));
  }

  // If we already have an event from a previous step this session, skip straight to login
  if (resolvedEventId) {
    switchTab("login");
    applyEventBranding(resolvedEventId);
  }
})();
