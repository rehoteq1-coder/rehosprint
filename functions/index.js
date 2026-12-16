// ============================================================
// RehoSprint — Server-side scoring (Cloud Functions)
// ============================================================
// WHAT THIS DOES
//   1. scoreAnswer — when a participant's answer is written, computes
//      correctness and points here on the server and updates the session
//      score. The client never learns the correct answer and can never
//      write its own points.
//   2. revealOnTimeout — a screen filing a reveal request (the countdown
//      hit zero) moves the session to REVEAL only if it is still the same
//      live question, so a stale screen can't clobber a newer state.
//   3. attachCorrectIndexOnReveal — the moment a session reaches REVEAL,
//      the correct answer is copied into the current question so the
//      display and participant screens can show it. During LIVE it stays
//      unreadable to participants (database.rules.json blocks the
//      questions node entirely).
//
// DEPLOY (run once, in order — deploy functions BEFORE publishing rules):
//   firebase deploy --only functions
//   ... verify the two functions appear in the console ...
//   firebase deploy --only database
//
// NOTE: Cloud Functions require the Firebase "Blaze" (pay-as-you-go)
// plan on the project. RehoSprint's traffic should stay well inside the
// free allowance, so the bill should remain zero, but the plan upgrade
// itself is required before `firebase deploy --only functions` works.
// ============================================================

const { onValueWritten, onValueCreated } = require("firebase-functions/v2/database");
const admin = require("firebase-admin");

admin.initializeApp({
  // The Realtime Database lives in europe-west1 (see firebase-config.js);
  // pin the Admin SDK to the same instance.
  databaseURL: "https://rehosprint-app-default-rtdb.europe-west1.firebasedatabase.app",
});

// Triggers must point at the europe-west1 instance, not the US default.
const TRIGGER_OPTS = {
  region: "europe-west1",
  instance: "rehosprint-app-default-rtdb",
};

// ------------------------------------------------------------
// 1. Scoring
// ------------------------------------------------------------
exports.scoreAnswer = onValueWritten(
  {
    ...TRIGGER_OPTS,
    ref: "/events/{eventId}/sessions/{sessionId}/answers/{questionId}/{userId}",
  },
  async (event) => {
    const after = event.data.after;
    if (!after || !after.exists()) return null;

    const answer = after.val() || {};
    // Idempotency: this function writes back into the same node, which
    // re-fires the trigger. Only score an answer we haven't scored yet.
    if (answer.scored === true) return null;

    const { eventId, sessionId, questionId, userId } = event.params;
    const root = admin.database().ref();

    const [cfgSnap, sessionSnap, questionSnap, nameSnap] = await Promise.all([
      root.child(`events/${eventId}/config`).get(),
      root.child(`events/${eventId}/sessions/${sessionId}`).get(),
      root.child(`events/${eventId}/questions/${questionId}`).get(),
      root.child(`events/${eventId}/participants/${userId}/name`).get(),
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

    const answeredAt = Date.now(); // server clock: the canonical timing source
    await after.ref.update({ correct, points, scored: true, answeredAt });

    const displayName =
      (nameSnap.exists() && nameSnap.val()) || answer.name || "Participant";
    const scoreRef = root.child(`events/${eventId}/sessions/${sessionId}/scores/${userId}`);
    await scoreRef.transaction((current) => {
      const prev = (current && current.score) || 0;
      return {
        name: displayName,
        score: prev + points,
        lastAnswerTime: answeredAt,
      };
    });

    return null;
  }
);

// ------------------------------------------------------------
// 2. Countdown-zero reveal requests
// ------------------------------------------------------------
exports.revealOnTimeout = onValueCreated(
  {
    ...TRIGGER_OPTS,
    ref: "/events/{eventId}/sessions/{sessionId}/revealRequests/{questionId}/{userId}",
  },
  async (event) => {
    const { eventId, sessionId, questionId } = event.params;
    const sessionRef = admin.database().ref(`events/${eventId}/sessions/${sessionId}`);

    // Atomic transition: only flip live -> reveal if it is STILL the same
    // live question (the host may have skipped, advanced or already ended).
    await sessionRef.transaction((session) => {
      if (!session) return session;
      if (session.status !== "live") return session;
      if (!session.currentQuestion || session.currentQuestion.id !== questionId) return session;
      return { ...session, status: "reveal" };
    });

    // Tidy up the request node; harmless if a concurrent write races it.
    await event.ref.remove().catch(() => {});
    return null;
  }
);

// ------------------------------------------------------------
// 3. Attach the correct answer the moment REVEAL begins
// ------------------------------------------------------------
exports.attachCorrectIndexOnReveal = onValueWritten(
  {
    ...TRIGGER_OPTS,
    ref: "/events/{eventId}/sessions/{sessionId}",
  },
  async (event) => {
    const after = event.data.after;
    if (!after || !after.exists()) return null;

    const session = after.val() || {};
    const cq = session.currentQuestion;
    if (!cq) return null;
    // Already attached (our own write re-fires this trigger) — stop.
    if (typeof cq.correctIndex === "number") return null;
    if (session.status !== "reveal" && session.status !== "ended") return null;

    const { eventId } = event.params;
    const qSnap = await admin.database().ref(`events/${eventId}/questions/${cq.id}`).get();
    const q = qSnap.val();
    if (!q || typeof q.correctIndex !== "number") return null;

    return after.ref.child("currentQuestion/correctIndex").set(q.correctIndex);
  }
);

// ------------------------------------------------------------
// 4. Bulk participant import
// ------------------------------------------------------------
// A host pastes a list of contestant names in the admin console; this
// callable creates an Auth account for each one (login email + password
// generated here, shown to the host exactly once), writes the participant
// roster node, and reports per-name success or failure. The Admin SDK
// bypasses database rules, so no rule change is needed.
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const crypto = require("crypto");

const IMPORT_EMAIL_DOMAIN = "contest.rehoteq.com";
const MAX_IMPORT_BATCH = 120; // keeps one call well inside the 60s timeout

function slugify(name) {
  const slug = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 24);
  return slug || "player";
}

function randomPassword() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(12);
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

exports.bulkImportParticipants = onCall(
  { region: "europe-west1", cors: true },
  async (request) => {
    const uid = request.auth && request.auth.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in as a host first.");
    const adminSnap = await admin.database().ref(`admins/${uid}`).get();
    if (!adminSnap.exists()) {
      throw new HttpsError("permission-denied", "Only a RehoSprint host can import participants.");
    }

    const eventId = String((request.data && request.data.eventId) || "");
    const rawNames = Array.isArray(request.data && request.data.names) ? request.data.names : [];
    if (!eventId) throw new HttpsError("invalid-argument", "No event was selected.");

    const eventSnap = await admin.database().ref(`events/${eventId}/name`).get();
    if (!eventSnap.exists()) throw new HttpsError("invalid-argument", "That event doesn't exist.");

    // Trim, drop blanks and duplicates within the batch.
    const seen = new Set();
    const names = [];
    for (const raw of rawNames) {
      const name = String(raw || "").trim();
      if (!name || name.length > 120) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(name);
    }
    const skipped = rawNames.length - names.length;
    if (!names.length) {
      throw new HttpsError("invalid-argument", "Give at least one participant name, one per line.");
    }
    if (names.length > MAX_IMPORT_BATCH) {
      throw new HttpsError("invalid-argument", `Import at most ${MAX_IMPORT_BATCH} participants at a time.`);
    }

    const imported = [];
    const failed = [];
    const participantsRef = admin.database().ref(`events/${eventId}/participants`);
    for (const name of names) {
      try {
        let user = null;
        let email = "";
        let password = "";
        for (let attempt = 0; attempt < 3 && !user; attempt++) {
          email = `${slugify(name)}.${crypto.randomBytes(3).toString("hex")}@${IMPORT_EMAIL_DOMAIN}`;
          password = randomPassword();
          try {
            user = await admin.auth().createUser({ email, password, displayName: name });
          } catch (err) {
            if (err && err.code === "auth/email-already-exists") continue;
            throw err;
          }
        }
        if (!user) throw new Error("couldn't generate a unique login for this name");
        await participantsRef.child(user.uid).set({
          name,
          email,
          importedAt: admin.database.ServerValue.TIMESTAMP,
        });
        imported.push({ name, email, password });
      } catch (err) {
        console.error(`bulkImportParticipants: failed for "${name}"`, err);
        failed.push({ name, error: (err && err.message) || "unknown error" });
      }
    }
    return { imported, failed, skipped };
  }
);
