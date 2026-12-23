# RehoSprint

A live quiz-contest platform for schools and events. A host runs the contest
from a console, contestants join with a PIN, a projector screen shows the
question and the ladder, and scoring happens on the server so nobody can
award themselves points.

**Pages**

| Page | What it is |
| --- | --- |
| `index.html` | Contestants join with an event PIN, log in or self-register |
| `admin.html` | Host console: events, question bank, sessions, roster, results |
| `display.html` | Projector / big screen for the live question and leaderboard |
| `participant.html` | The contestant's answer screen |
| `register.html` | Self-registration page linked from the host console |

## How it fits together

- **Realtime Database** (europe-west1) holds events, questions, sessions,
  answers and scores.
- **Cloud Functions** (`functions/index.js`) score every answer server-side:
  `scoreAnswer`, `revealOnTimeout` and `attachCorrectIndexOnReveal`. The
  correct answer is unreadable to participants while a question is live.
- **Database rules** (`database.rules.json`) are locked down: closed by
  default, admins write events, participants can only read what the join
  flow needs.
- **Static pages** are served by GitHub Pages, pinned to
  `rehosprint.rehoteq.com` by the `CNAME` file.

## First-time setup

1. **Firebase project**: create one, then in Authentication enable
   **Email/Password** and **Anonymous** (anonymous sign-in is what lets a
   visitor look up an event PIN before registering).
2. **Realtime Database**: create it in the **europe-west1** region. The
   functions pin that instance (`rehosprint-default-rtdb`); a US-default
   database will not be reached by them.
3. **Web config**: paste the project's web app config into
   `firebase-config.js`.
4. **Host account**: in Authentication add your host user, copy its UID,
   then in Realtime Database add a node `admins/{that-uid}` = `true`.
   Only UIDs under `admins` can open `admin.html`.
5. **Deploy the backend** (needs the Blaze plan for Cloud Functions; normal
   contest traffic stays inside the free allowance):

   ```
   firebase deploy --only functions   # first
   firebase deploy --only database    # then the rules
   ```

   Deploy functions BEFORE publishing the rules, so the scoring triggers
   are in place when the database locks down.
6. **Publish the pages**: push to GitHub and enable Pages on `main` from
   the repo root; the `CNAME` file pins the custom domain. Point the DNS
   record for `rehosprint.rehoteq.com` at your Pages host.

## Running a contest

1. In the host console, create an event. It gets a PIN like `SPR-XXXX` and
   a registration link you can copy for contestants.
   Contestants can also scan instead of typing: the Participants tab has
   **Show Join QR**, which opens a printable QR code for the event. Scanning
   it lands contestants straight on the registration step, where they choose
   whether they are joining through a school or a church (saved with their
   roster entry and visible to the host).
2. Import questions with the CSV upload (template:
   `question-template.csv`, columns `question, optionA, optionB,
   optionC, optionD, correct`), or add them one by one, or generate a
   draft set with the AI helper.
3. On contest day: open `display.html` on the projector, share the PIN,
   and start a session from the host console. Pick the questions, set the
   timer and speed bonus, then drive the questions live.
4. When the session ends, the Champions Ladder shows the final standings,
   and **Export Results (CSV)** downloads them for your records. The
   schools list has its own CSV export.
5. **Bulk import**: on the Participants tab, paste contestant names (one
   per line) and hit Import. The names go straight onto the event's roster
   (roster-only, no logins are created) and a CSV of the names downloads
   for your records. Contestants join by scanning the event's QR code or
   registering, and choose School or Church as they do.

## Results and exports

- **Results CSV**: rank, participant, score and last-answer time for the
  finished session, downloaded from the session-complete panel.
- **Schools CSV**: the event's registered schools with contact and payment
  reference, filterable by status.

## Security notes

- A participant browser can read its own session and write an answer,
  nothing more. Scoring, the correct-answer index during a live question
  and the reveal handshake are computed for it, never by it: on the
  Firebase Blaze plan they run in the Cloud Functions triggers in
  `functions/index.js`; on the free Spark plan the open host console runs
  the same logic client-side (the host-side scoring engine in
  `admin.js`), so keep the host console open for the whole live session.
- Skip voids a question and rolls back the points it awarded, so a bad
  question can't decide the contest.

## Deploying

- **The site**: GitHub Pages republishes on every merge to `main`;
  nothing to deploy by hand.
- **Database rules**: deploy once after a rules change (works on the
  free Spark plan):
  `firebase use rehosprint-app && firebase deploy --only database`
- **Cloud Functions**: need the paid Blaze plan. The app runs fully
  without them (see Security notes); deploy them only if you upgrade:
  `firebase deploy --only functions`


## Per-event branding (white-label)

RehoSprint serves schools, churches, brands and agencies. Every event can
carry its own brand so the screens that event's contestants and audience see
feel like the brand running the event, not RehoSprint. Set it in the admin
console under the **Branding** tab while an event is selected:

- **Organization name** replaces the R.SPRINT wordmark on the join page,
  school registration, participant phones and the big display screen.
- **Logo URL** (https) shows above the wordmark; when set, the wordmark
  hides in favour of the logo.
- **Primary / accent colours** re-skin the buttons, tabs, lanes, timers,
  progress bar and focus states. Text on buttons stays readable
  automatically (dark text on light brand colours, white on dark).
- **Tagline** replaces "Answer Fast. Rise Fast." on the join page.
- **Welcome note** shows on the join page once the event is picked.
- **Participants register as** ("School", "Church", "Team", "Agency"...)
  drives the registration page wording: "{noun} Name", "fee per {noun}".
  Defaults to School when left blank.
- **Registration fee line** replaces the default "₦5,000 fee per school"
  on the registration page.

It is stored at `events/{eventId}/branding` and is readable by any signed-in
visitor (participants, the display screen, the public registration page) but
writable only by admins. The **Revert to RehoSprint Look** button clears an
event's branding. Branding needs the rules in `database.rules.json`, so run
`firebase deploy --only database` after pulling this change (the same deploy
the scoring fix needs).
