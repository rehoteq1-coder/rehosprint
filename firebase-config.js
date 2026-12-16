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
  apiKey: "AIzaSyDovLKo3djdRbs963vqKdbj-geRWyzMTrg",  // <-- paste the apiKey from the console here
  authDomain: "rehosprint-app.firebaseapp.com",
  databaseURL: "https://rehosprint-app-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "rehosprint-app",
  storageBucket: "rehosprint-app.firebasestorage.app",
  messagingSenderId: "1034327268900",
  appId: "1:1034327268900:web:fc7ae2098ea334306482b1"
};

// Initialize Firebase (compat SDK — matches RSMS/R.OMNIFLUX pattern
// for consistency and easy debugging without a build step)
firebase.initializeApp(firebaseConfig);

const auth = firebase.auth();
const db = firebase.database();

// Expose globally for other scripts (admin.js, display.js, participant.js)
window.auth = auth;
window.db = db;
