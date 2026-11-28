# AutoJopps — Product MVP-v1

**AutoJopps** (auto-J-opps) = **Automated New Job Opportunities and Smooth Job-Search Operations and Job Hops**: receive frequent new job opportunities through automated, fast job applies. Also called AutoJobOpps.

MVP-v1 is the real product: an AI job-application agent for India's tech professionals that applies on **Naukri, Indeed India, IIMJobs and company career sites** from the user's **own Chrome** through the AutoJopps extension (the user stays signed in to the portals with their own accounts, Google sign-in included), pauses for the human only when needed, tracks everything with proof, and learns the user's answers.

This repository folder is the **control plane + web app**. The two companion folders are `chrome-extension/` (the executor that runs in the user's browser) and `website/` (marketing site). The three talk through the contract in `CONTRACT.md` (copied here as `docs/CONTRACT.md`).
## Plans and Razorpay

| Plan | Price / month | Caps | Notes |
|---|---|---|---|
| Free | ₹0, no expiry | 3 a day, 10 a week, 30 a month | `POST /api/billing/start-free` |
| Premium trial | ₹0 for 7 days | Premium caps | once per account (`/start-trial`); falls back to Free automatically |
| Premium | ₹999 + 18% GST (₹1,179 billed) | 10 a day, 200 a month | Razorpay order → Checkout → `/verify` (HMAC) |
| Professional | ₹1,999 + 18% GST (₹2,359 billed) | 20 a day, 400 a month | |
| Champion | ₹2,999 + 18% GST (₹3,539 billed) | 20 a day on portals + 10 a day on company career sites, 600 a month | `tailored_resume` flag; career-site bucket counted separately |

Caps are enforced in `billing.can_apply(db, user_id, kind)` and in the extension queue (`ext.next` only hands out a job whose bucket has room). Marketing sites deep-link to `/app/plans?plan=<id>`; the plan id survives demo login (`sessionStorage`) and Google OAuth (`state`) and the plan page opens Razorpay Checkout (or dev-mode activation when keys are absent). Prices and features live in `backend/app/config.py: PLANS`.


## Architecture in one paragraph
The web app (React) handles sign-in, resume parsing, target job, target JDs, alerts and consent, plan (Free tier; 7-day Premium trial; Premium ₹999, Professional ₹1,999, Champion ₹2,999 + 18% GST a month via Razorpay), extension pairing, dashboard, tracker, answer memory, settings and the founder view. The FastAPI backend is the planner and system of record: it builds portal searches from the user's targets, scores discovered jobs, enforces daily/monthly caps, hands one task at a time to the paired extension (`discover` or `apply`), answers screening questions from memory/profile/model, maps form fields to the profile, records every event with proof, and sends alerts (in-app, email, WhatsApp). The extension executes inside the user's Chrome: opens the search, extracts jobs, opens a job, fills and submits, and shows an in-page panel whenever a human is needed (login, OTP, human check, unusual question, approval, company sites).

## Run locally
```bash
cd backend && python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt
cd .. && cp .env.example .env            # fill in keys you have; everything has a demo fallback
./run.sh                                  # http://localhost:8000 (serves the built UI in frontend/dist)
# UI development: cd frontend && npm install && npm run dev (proxied to :8000); npm run build refreshes dist/
```
Then load `../chrome-extension` as an unpacked extension (chrome://extensions → Developer mode → Load unpacked), open its popup, set the API address to `http://localhost:8000`, and pair with the code shown in the app's setup step 7.

## Portals
| Portal | Discovery | Apply | Status |
|---|---|---|---|
| JobHub (built-in test portal at `/portal/`) | yes | full flow incl. login, OTP, questions, human check | automated end-to-end test |
| Naukri | search pages | Apply / Quick apply + chatbot questions | written from live page inspection; **first runs supervised** |
| Indeed India | search pages | Indeed Apply (smartapply) multi-step; company-site applies routed by your setting | written from live page inspection; **first runs supervised** |
| IIMJobs | search pages (React job data, 50/page) | one-click Apply (immediate submit; approval asked before the click) | calibrated live 28 Nov 2026; on by default |
| Company career sites (Greenhouse, Lever, Workable, generic) | via Indeed/Naukri external links | label-based fill + model field mapping; approval before submit by default | best effort |
| TimesJobs | search pages | best effort | optional, off by default |

Real portals change their markup and may rate-limit. The extension locates controls by role/text first, falls back to asking the model to map fields, and asks you when unsure. Keep the pace setting humane (default 90 s between applications).

## Tests
```bash
python3 samples/api_smoke.py          # full flow through the HTTP API (uses the built-in portal)
python3 samples/ui_e2e.py             # UI flow with Playwright (screenshots in samples/shots)
python3 samples/ext_e2e.py            # loads the Chrome extension in Playwright and applies on the built-in portal
```

## Production checklist (not yet done)
Postgres (`DATABASE_URL`), encrypted secrets, Razorpay live keys + Subscriptions, Google OAuth client for `app.autojopps.com`, WhatsApp template approval, SES/SMTP, `EXTENSION_IDS` pinned to the Web Store id, `ADMIN_EMAILS`, HTTPS behind a reverse proxy, backups, DPDP notice and breach runbook.
