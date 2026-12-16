// ============================================================
// RehoSprint — Firebase Configuration
// Project: rehosprint-app (rebuilt on the rehoteq1 account)
// ============================================================
// Config below is the live config of Firebase project rehosprint-app
// (web app "RehoSprint", registered Dec 2026). The apiKey must be the
// one from THIS project's console: Project Settings > General >
// "Your apps" > RehoSprint > SDK setup and configuration.
//   - Realtime Database: rehosprint-app-default-rtdb (europe-west1)
//   - Authentication: Anonymous + Email/Password enabled
// ============================================================

const firebaseConfig = {
  apiKey: "AIzaSyDXdlS_uFRK-5aH5w8f07sF6bCNM3swp4o",  // <-- paste the apiKey from the console here
  authDomain: "rehosprint-app.firebaseapp.com",
  databaseURL: "https://rehosprint-app-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "rehosprint-app",
  storageBucket: "rehosprint-app.firebasestorage.app",
  messagingSenderId: "1034327268900",
  appId: "1:1034327268900:web:fc7ae2098ea334306482b1"
};

// Initialize Firebase (compat SDK — matches RSMS/R.OMNIFLUX pattern
// for consistency and easy debugging without a build step)
//
// Participant-facing pages (entry, participant dashboard, school
// registration, display screen) run on their OWN named app instance so their
// auth session is stored separately from the host's. Firebase keeps ONE auth
// session per browser for a given app, so sharing one app across the admin
// console and participant pages meant any participant login — or even the
// anonymous sign-in each entry page does on load — replaced the host's
// session and logged the host console out mid-event. A named second app gets
// its own storage key, so the host and a participant can be signed in on the
// same browser at the same time. admin.html sets window.REHO_AUTH_ROLE =
// "admin" before this file loads; every other page defaults to "participant".
const ROLE = window.REHO_AUTH_ROLE || "participant";
const app = ROLE === "admin"
  ? firebase.initializeApp(firebaseConfig)
  : firebase.initializeApp(firebaseConfig, "participant");

// IMPORTANT: auth()/database() without an app argument always resolve on the
// "[DEFAULT]" app, so on participant pages (where only the named app exists)
// they would throw "No Firebase App '[DEFAULT]'". Always go through the app
// instance we just created.
const auth = app.auth();
const db = app.database();

// Expose globally for other scripts (admin.js, display.js, participant.js)
window.auth = auth;
window.db = db;
