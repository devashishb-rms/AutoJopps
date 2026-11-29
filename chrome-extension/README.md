# AutoJopps Chrome extension (MV3)

The in-browser agent of AutoJopps. The backend plans (which jobs, what to answer, caps and pacing); this
extension executes in the user's own Chrome: it opens portal pages, fills forms, asks the user whenever a human
is needed, and reports every step back through the API described in `../CONTRACT.md`.

Plain modern JavaScript, no build step, no external dependencies, no `eval`, CSP-clean.

```
extension/
├── manifest.json                 MV3 manifest
├── icons/                        16/48/128 px (teal circle, white "AJ")
├── background/service-worker.js  pairing, token, work loop, task <-> tab binding, events, screenshots, badge
├── content/
│   ├── common.js                 DOM toolkit (React-safe setters, find-by-label, waits), messaging, in-page panel
│   ├── main.js                   content entry: picks the adapter by host, handshakes with the background
│   └── adapters/
│       ├── jobhub.js             built-in test portal (localhost:8000/portal/*) — the automated test target
│       ├── naukri.js             www.naukri.com
│       ├── indeed.js             in.indeed.com + smartapply.indeed.com
│       ├── careers.js            Greenhouse, Lever, Workable + generic label-based forms
│       └── timesjobs.js          www.timesjobs.com (best effort)
├── popup/                        pairing, Start / Pause / Stop, counters, last log lines, dashboard links
└── options/                      API base, foreground-tab toggle, link to app settings, Unpair
```

## Install (unpacked)

1. Open `chrome://extensions`, switch on **Developer mode**.
2. **Load unpacked** → choose this `extension/` folder.
3. Pin the AutoJopps icon.

Chrome asks for broad site access on install: `<all_urls>` is needed only because
`chrome.tabs.captureVisibleTab` (the proof screenshot after a submission) requires it; content scripts still run
only on the portal hosts listed in the manifest.

## Pair

1. Start the backend (`http://localhost:8000` in development).
2. In the web app go to **Settings → Extension** and generate a pairing code (valid 10 minutes).
3. Click the AutoJopps icon, type the code, check the API base (default `http://localhost:8000`,
   production `https://app.autojopps.com`) and press **Pair**. The device token is stored in
   `chrome.storage.local` and never leaves the service worker: content scripts talk to the backend only through
   the background, so pages never see it.
4. Press **Start**.

## How the loop works

* A `chrome.alarms` tick runs every minute. Each tick sends a heartbeat (`POST /api/ext/heartbeat`), runs a
  watchdog over the current task, and — if the agent is running, not paused, enabled on the server, has no task
  in flight and the pacing timer has elapsed — calls `GET /api/ext/next`.
* **discover**: a background tab is opened per search URL; the content script extracts job cards and returns
  them; after the last URL the jobs are sent with `POST /api/ext/jobs` and the tab is closed.
* **apply**: the job URL is opened in a new tab and the task is *bound to that tab id*. Every page load in that
  tab runs the content script, which asks the background "is this tab bound to a task?" and continues from
  whatever page it is on (adapters are re-entrant). Navigations, including cross-host ones
  (`in.indeed.com` → `smartapply.indeed.com`) and tabs the portal opens itself, keep the binding
  (`tabs.onUpdated` / `onCreated`). Progress goes to `POST /api/ext/apps/{id}/event`.
* **Human needed** (login, OTP, CAPTCHA, unknown question, external career site when the setting is `ask`,
  final approval when `approval_mode=approve_each`): the adapter sends `needs_human` / `awaiting_approval`
  with the `hitl` payload, the badge shows `!`, a desktop notification fires, and the in-page panel shows the
  question with **Continue / Skip this job / Pause**. The adapter resumes when the user presses Continue *or*
  when the page itself moves on (the panel polls a page predicate, and a navigation simply re-enters the adapter
  on the next page).
* After a submission the page is checked for confirmation text, a screenshot is captured and `submitted` is sent
  with the `external_ref` when visible. If success cannot be confirmed the user is asked to confirm
  (`hitl.kind = "approve"`, "Confirm this was submitted").
* Pacing: after each application the next `GET /next` waits `pace_seconds` (from `/api/ext/me`) jittered ±30 %.
  An `idle` reply is honoured for its `retry_in`. `agent_enabled=false` from the heartbeat stops new work
  immediately; caps are enforced by the server and respected through `idle`.
* Robustness: a page that does not report ready within 90 s, or makes no progress for 4 minutes, is reloaded;
  after 3 attempts the application is `failed` with a log. A tab closed by the user marks the application
  `skipped`. Visiting the same path more than 6 times in one application is treated as a loop and fails it.
  Waiting on a human is allowed for up to 2 hours.

Everything in the popup and options page goes through `chrome.runtime.sendMessage` to the service worker;
state lives in `chrome.storage.local` so a restarted worker picks up where it left off.

## Adding a portal adapter

1. Create `content/adapters/<portal>.js`:

   ```js
   (function () {
     const A = globalThis.AJ;
     async function discover(ctx) { /* return [{external_id, url, title, company, location, apply_kind, ...}] */ }
     async function apply(ctx, task) {
       // Look at the current page and do the next thing. Return one of:
       //   {state:"submitted", external_ref?, note?}   {state:"skipped", note}   {state:"failed", note, log?}
       //   {state:"navigating"}  (you triggered a navigation; apply() is called again on the next page)
       // Throw nothing for human decisions: use ctx.askHuman(...) which rejects with AJ.HumanSkip / AJ.HumanPause.
     }
     A.adapters.<portal> = { discover, apply };
   })();
   ```

   `ctx` gives you `task`, `panel`, `log()`, `event(state, extra)`, `assist(path, body)`, `askHuman(opts)`,
   `resolveQuestion({question, options})` (memory → `/assist/answer` → human, and remembers the answer),
   `fetchResume()`, `setFlag()/flags` (survive navigations) and `loginState(portal, bool)`.
   `A` has `findField`, `labelFor`, `typeInto`, `selectOption`, `chooseRadio`, `click`, `byText`, `waitFor`,
   `collectFields` + `fillField` (for `/assist/map-fields`), `attachFile`, `looksLikeLogin/Captcha/Otp` …
2. Add a `content_scripts` entry in `manifest.json` (`common.js`, your adapter, `main.js`, in that order) and the
   host to `host_permissions`.
3. Map the host in `pickAdapter()` in `content/main.js`.
4. Locate elements by role, text and label first; use class names only as fallbacks. Every situation you do not
   recognise should end in `ctx.askHuman` with a clear question, never in a silent guess.

## Limitations

* Never types passwords, never solves CAPTCHAs, never creates accounts: those steps are handed to the user.
* The first runs on a real portal should be supervised: Naukri, Indeed, TimesJobs and the career-site vendors
  change their markup; the adapters fall back to asking the user when they do not recognise a page.
* Naukri and Indeed were implemented from the structures described in the contract and from known layouts; they
  could not be exercised against the live sites from the build environment. The JobHub flow was run end to end
  (login → OTP → form → questions → human check → confirmation) in both `auto` and `approve_each` modes.
* A company site that is not Greenhouse / Lever / Workable has no adapter: the user is asked to finish there and
  confirm.
* One application at a time, one tab at a time, by design.


## Calibration log (supervised runs)

**27 Nov 2026, Naukri (TopTier layout, 18-year profile).** Search cards are plain `div.cursor-pointer.rounded-3xl` elements with the full job record in their React props (`jobData`: `jobId`, `jdURL`, `title`, `companyName`, `placeholders` for experience/salary/location, `tagsAndSkills`, `jobApplyType` in quickApply / companyApply / iim / hirist, `createdDate`). The job page's apply button is a vertical slider that contains both "Quick apply" and "Applied"; the current state is the label positioned inside the button's box, and after applying the button is `disabled` and reads "Applied". A successful quick apply swaps the job view for "Similar opportunities" without changing the URL; the adapter reloads once and reads the disabled Applied button. First real application: HCLTech, Principal AWS Solution Architect, confirmed Applied.

**27 Nov 2026, Indeed India.** Search cards `[data-jk]`; titles in `a.jcs-JobTitle` (`aria-label` "full details of …"); "Easily apply" marker in card text. `viewjob` shows a disabled "Applied" button for jobs already applied. Indeed Apply went straight to `smartapply.indeed.com/…/review-module` (profile already complete): contact information, resume card, optional job-alert checkbox (left unticked), `[data-testid="submit-application-button"]`; success page `…/post-apply` with "Your application has been submitted!". First real application: INFOZECH Software, Associate Director - Delivery, confirmed.

**28 Nov 2026, IIMJobs.** Search page `/search/<kw>-jobs-<loc>` renders 50 MUI cards `.joblist-card-v2`, each wrapped in an `<a href="/j/<slug>-<id>">`. The nearest React fiber carries a `jobData` prop with the full record (`id`, `title`, `companyData.companyName`, `min`/`max` years, `minSal`/`maxSal`/`hideSal`, `locations[]`, `tags[]`, `applied`, `applyUrl` for external applies, `workFromHome`, `createdTime`, `jobDetailUrl`); the adapter reads that first and falls back to `data-testid` markers (`job_title`, `job_experience`, `job_salary`, `job_location`, `date_posted`, `job_tag_N`). Dry run: 49/49 cards parsed from React data, companies resolved for all. Job page: `h1` title, "Apply" button (two copies), `document.title` = "<title> - <company> | iimjobs.com". **Apply is a one-click, immediate submission**: no review step, the site redirects to `/job/applied?ref=jd&jobId=<id>` ("Your application has been submitted successfully!"), opens a "Sync with LinkedIn" drawer (adapter presses "Not Now"), and the job page thereafter shows a disabled "Applied" button. **Signed out, Apply opens a "Login to your account" modal (OTP / Google / Apple) and the click is replayed after login** - this submitted one application during calibration before anyone approved it. The adapter therefore never clicks Apply unless signed in (header `[data-testid="notification_icon"]` / `chat_icon`; signed-out pages show a "Register" button) and, with approve-each on, asks before the click. Search URLs: `/search/<kw-slug>-jobs-<loc-slug>` (no experience parameter found). First supervised application through the final code path (29 Nov 2026): ABS InfoTech, Chief Technology Officer - FinTech (job 1731225), approved by the user before the click; `/job/applied` confirmation seen, drawer this time was a 2-step salary-breakdown survey (dismissed with "Finish this later"), job page re-checked: both Apply buttons disabled "Applied".
