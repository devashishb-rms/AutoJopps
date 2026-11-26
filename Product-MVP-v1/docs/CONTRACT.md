# AutoJopps MVP-v1 — Extension ↔ Backend contract (v1)

Base URL (dev): `http://localhost:8000`. Production: `https://app.autojopps.com`. All JSON.
Auth for extension calls: header `Authorization: Bearer <device_token>` (obtained by pairing). Web-app calls use the session cookie.

## Pairing
- Web app shows a 6-character code (POST `/api/ext/pair-code` by the signed-in user → `{code, expires_at}`; valid 10 min).
- Extension: `POST /api/ext/pair` `{code, extension_id, version, name}` → `{device_token, user:{email,name}, app_url}`. Store token in `chrome.storage.local`.
- `GET /api/ext/me` → `{user:{id,email,name}, plan:{id,name,daily_cap,monthly_cap}, used_today, used_month, agent_enabled, approval_mode, settings:{portals:{naukri:true,indeed:true,timesjobs:false,careers:true,jobhub:false}, external_sites:"ask"|"skip"|"auto", pace_seconds:90}, profile:{...form fields...}, preferences:{designations,locations,skills,salary_min_lpa,...}, resume:{filename, download_url}, answers:[{question,answer}]}`
- `POST /api/ext/heartbeat` `{status:"idle"|"running"|"paused"|"needs_human", url_host, portals_logged_in:{naukri:true,...}}` → `{ok:true, agent_enabled, pause_reason}`

## Work loop (extension polls every 30–90 s while running)
- `GET /api/ext/next` → one of
  - `{kind:"idle", reason:"caps reached"|"agent paused"|"nothing queued", retry_in:600}`
  - `{kind:"discover", portal:"naukri"|"indeed"|"timesjobs"|"jobhub", searches:[{url, label}], max_jobs:40}` — open each URL, extract job cards, POST them, then close the tab.
  - `{kind:"apply", application_id, portal, job:{id, external_id, url, title, company, location, apply_kind}, profile:{...}, answers:[...], tailored:{headline, summary}, resume:{download_url, filename}, approval_mode, external_sites}`
- `POST /api/ext/jobs` `{portal, jobs:[{external_id, url, title, company, location, work_mode?, exp?, salary?, posted?, apply_kind:"quick"|"easy"|"external"|"unknown", snippet?, skills?:[...]}]}` → `{new, scored}`
- `POST /api/ext/apps/{application_id}/event` `{state, note?, log?:[string], external_ref?, screenshot_b64?, hitl?:{kind:"login"|"otp"|"captcha"|"question"|"approve"|"external"|"blocked", question?, options?, hint?}}`
  - states the extension may send: `preparing`, `submitting`, `needs_human`, `awaiting_approval`, `submitted`, `skipped`, `failed`
  - server returns `{ok, state, cap:{remaining_today, remaining_month}}`
- `POST /api/ext/apps/{application_id}/resolve` is NOT needed: when the human acts in the page, the extension continues and sends the next event.

## Assist (model-backed helpers; always safe to call)
- `POST /api/ext/assist/answer` `{application_id, question, options?:[...], field_type?}` → `{answer, source:"memory"|"profile"|"claude-draft"|"none", confident:bool}`. If `confident=false` the extension must ask the human (in-page panel), then `POST /api/ext/answers {question, answer}` to remember the user's answer.
- `POST /api/ext/assist/map-fields` `{application_id, url, fields:[{key, label, type:"text"|"email"|"tel"|"number"|"select"|"radio"|"checkbox"|"textarea"|"file"|"date", options?:[...], required?:bool, placeholder?, name?, autocomplete?}]}` → `{values:{key: value|null}, files:{key:"resume"}, needs_human:[{key,label,reason}]}`
- `POST /api/ext/assist/tailor` `{application_id}` → `{headline, summary}` (also included in the apply task).

## Rules the extension must follow
1. One application at a time; wait `pace_seconds` (default 90, jittered ±30%) between applications; never run in more than one tab at once.
2. Stop and show the in-page panel (human needed) on: login page, OTP, CAPTCHA/verification, unknown or low-confidence question, external career-site when `external_sites="ask"`, and before final submit when `approval_mode="approve_each"`. Send `needs_human`/`awaiting_approval` with the `hitl` payload; resume when the user clicks the panel's **Continue** (or finishes the step and the page moves on).
3. Never type a password; never solve CAPTCHAs; never create accounts.
4. After submit, confirm success from the page (text like "applied", "application submitted", button turning "Applied"), capture a screenshot (`chrome.tabs.captureVisibleTab`) and send `submitted` with `external_ref` when visible. If unsure, send `needs_human` with `kind:"approve"` and hint "Confirm this was submitted".
5. On any unexpected page or error after 3 attempts: `failed` with `log`.
6. Respect `agent_enabled=false` and caps immediately (stop before opening the next job).

## Portal adapters (content scripts) — minimum behaviours
- **naukri** (`www.naukri.com`): discover on search pages (`.srp-jobtuple-wrapper`: `a.title` href+text, `.comp-name`, `.expwdth`, `.locWdth`, `.job-post-day`); on job pages find the apply control by text (`Apply`, `Quick apply`, `I am interested`; ignore `Applied`); if the control says `Apply on company site` → `apply_kind=external`. After clicking, Naukri may open a chatbot drawer with questions (text answers, radio/checkbox options, "Save" buttons): loop answer via `/assist/answer` until the drawer shows success or the apply button reads `Applied`. Classic and the new "TopTier" (Tailwind) layouts both exist: locate by role/text, not class names.
- **indeed** (`in.indeed.com`, `smartapply.indeed.com`): discover on `/jobs?q=..&l=..` (`[data-jk]` cards, `h2 a`, `[data-testid="company-name"]`, `[data-testid="text-location"]`, "Easily apply" marker → `apply_kind=easy`); on `/viewjob?jk=` the Indeed Apply button is `#indeedApplyButton` or text `Apply now`; `[data-testid="viewjob-apply"]` with text `Apply on company site` → external. Indeed Apply runs at `smartapply.indeed.com`: steps with `Continue` buttons, resume step (prefer "last resume"/uploaded), questions (labels + inputs/selects/radios), review step, final `Submit your application`. Success: page text "Your application has been submitted" or URL contains `post-apply`.
- **careers** (Greenhouse `boards.greenhouse.io`/`job-boards.greenhouse.io`, Lever `jobs.lever.co`, Workable `apply.workable.com`, generic): fill from `/assist/map-fields`, attach resume to file inputs, always `awaiting_approval` before submit unless `external_sites="auto"`.
- **jobhub** (`localhost:8000/portal/*`, the built-in test portal): discover `/portal/` cards; apply flow: job page `#apply-btn` → login (`#email`, `#password`, `#login-btn`: human) → OTP (`#otp`: human) → form (`#f_*` or labels, `input[data-question]` screening questions) → `#continue-btn` → human check (`#captcha`: human) → `#check-btn` → confirmation `#app-ref`.

## In-page panel (shadow DOM, bottom-right)
Shows: AutoJopps logo, current job title/company, status line, log tail, and when human help is needed: the reason, the question with a text box/options if applicable, buttons **Continue**, **Skip this job**, **Pause**. Must not block the page. Must never cover the portal's own submit button.
