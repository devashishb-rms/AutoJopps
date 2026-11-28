import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _load_env():
    for p in (ROOT / ".env", ROOT / "backend" / ".env"):
        if p.exists():
            for line in p.read_text().splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


_load_env()


def env(k, default=""):
    return os.environ.get(k, default)


class Settings:
    SECRET = env("APP_SECRET", "dev-secret-change-me")
    BASE_URL = env("APP_BASE_URL", "http://localhost:8000").rstrip("/")
    ENV = env("APP_ENV", "dev")
    DATABASE_URL = env("DATABASE_URL", "sqlite:///./autojopps.db")
    GOOGLE_CLIENT_ID = env("GOOGLE_CLIENT_ID")
    GOOGLE_CLIENT_SECRET = env("GOOGLE_CLIENT_SECRET")
    GOOGLE_GMAIL_SCOPE = env("GOOGLE_GMAIL_SCOPE", "0") == "1"
    ANTHROPIC_API_KEY = env("ANTHROPIC_API_KEY")
    ANTHROPIC_MODEL = env("ANTHROPIC_MODEL", "claude-haiku-4-5")
    RAZORPAY_KEY_ID = env("RAZORPAY_KEY_ID")
    RAZORPAY_KEY_SECRET = env("RAZORPAY_KEY_SECRET")
    RAZORPAY_WEBHOOK_SECRET = env("RAZORPAY_WEBHOOK_SECRET")
    SMTP_HOST = env("SMTP_HOST")
    SMTP_PORT = int(env("SMTP_PORT", "587") or 587)
    SMTP_USER = env("SMTP_USER")
    SMTP_PASSWORD = env("SMTP_PASSWORD")
    SMTP_FROM = env("SMTP_FROM", "AutoJopps <no-reply@example.com>")
    WHATSAPP_TOKEN = env("WHATSAPP_TOKEN")
    WHATSAPP_PHONE_NUMBER_ID = env("WHATSAPP_PHONE_NUMBER_ID")
    WHATSAPP_TEMPLATE_NAME = env("WHATSAPP_TEMPLATE_NAME", "autojopps_hitl")
    RUNNER_HEADLESS = env("RUNNER_HEADLESS", "1") == "1"
    RUNNER_SLOWMO_MS = int(env("RUNNER_SLOWMO_MS", "150") or 0)
    TICK = float(env("ORCHESTRATOR_TICK_SECONDS", "5") or 5)
    EXT_IDS = [x.strip() for x in env("EXTENSION_IDS", "").split(",") if x.strip()]  # allowed Chrome extension ids (empty = any, dev)
    PUBLIC_APP_URL = env("PUBLIC_APP_URL", env("APP_BASE_URL", "http://localhost:8000"))
    ADMIN_EMAILS = [x.strip().lower() for x in env("ADMIN_EMAILS", "").split(",") if x.strip()]
    UPLOAD_DIR = ROOT / "data" / "uploads"
    SHOT_DIR = ROOT / "data" / "shots"

    @property
    def google_enabled(self):
        return bool(self.GOOGLE_CLIENT_ID and self.GOOGLE_CLIENT_SECRET)

    @property
    def claude_enabled(self):
        return bool(self.ANTHROPIC_API_KEY)

    @property
    def razorpay_enabled(self):
        return bool(self.RAZORPAY_KEY_ID and self.RAZORPAY_KEY_SECRET)

    @property
    def smtp_enabled(self):
        return bool(self.SMTP_HOST)

    @property
    def whatsapp_enabled(self):
        return bool(self.WHATSAPP_TOKEN and self.WHATSAPP_PHONE_NUMBER_ID)

    def modes(self):
        return {
            "google": "live" if self.google_enabled else "demo",
            "gmail_scope": self.GOOGLE_GMAIL_SCOPE,
            "claude": "live" if self.claude_enabled else "heuristic",
            "razorpay": "test" if self.razorpay_enabled else "demo",
            "email": "smtp" if self.smtp_enabled else "in-app only",
            "whatsapp": "cloud-api" if self.whatsapp_enabled else "in-app only",
            "executor": "chrome-extension",
        }


settings = Settings()
settings.UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
settings.SHOT_DIR.mkdir(parents=True, exist_ok=True)

# Pricing: one free tier, a 7-day Premium trial, and three paid plans (₹999 / ₹1,999 / ₹2,999 + 18% GST). Caps are enforced server-side (billing.can_apply).
# weekly_cap applies to the free tier; careers_daily_cap is a separate daily allowance for company career sites (Champion).
PLANS = {
    "free": {"name": "Free", "price_inr": 0, "daily_cap": 3, "weekly_cap": 10, "monthly_cap": 30, "careers_daily_cap": 0, "days": None,
             "tagline": "Try the agent on real jobs, for as long as you like",
             "features": ["Up to 3 applies a day, 10 a week, 30 a month", "Naukri and Indeed India", "Tailored headline and cover note per job",
                          "In-app and email alerts when your help is needed", "Application tracker with proof screenshots", "Answer memory: asked once, reused forever"]},
    "trial": {"name": "Premium trial", "price_inr": 0, "daily_cap": 10, "weekly_cap": None, "monthly_cap": 200, "careers_daily_cap": 0, "days": 7, "trial_of": "premium",
              "tagline": "Everything in Premium, free for 7 days, no card needed",
              "features": ["All Premium features for one week", "Up to 10 applies a day", "WhatsApp alerts", "Company career sites (ask-before-submit)", "Switches to Free automatically unless you upgrade"]},
    "premium": {"name": "Premium", "price_inr": 999, "daily_cap": 10, "weekly_cap": None, "monthly_cap": 200, "careers_daily_cap": 0, "days": 30,
                "tagline": "For an active search on the big portals",
                "features": ["Up to 10 applies a day, 200 a month", "Naukri, Indeed India and IIMJobs, plus company career sites (ask-before-submit)",
                             "WhatsApp and email alerts for OTPs, checks and questions", "Fresh job discovery every 2 hours",
                             "Tailored headline and cover note per job", "Proof screenshot, reference and answer memory for every application"]},
    "professional": {"name": "Professional", "price_inr": 1999, "daily_cap": 20, "weekly_cap": None, "monthly_cap": 400, "careers_daily_cap": 0, "days": 30,
                     "tagline": "Double the volume, with the controls a senior search needs",
                     "features": ["Up to 20 applies a day, 400 a month", "Everything in Premium", "Pair two browsers (home and work laptop)",
                                  "Unlimited custom search keywords and company lists", "Weekly progress report by email", "Priority support on WhatsApp"]},
    "champion": {"name": "Champion", "price_inr": 2999, "daily_cap": 20, "weekly_cap": None, "monthly_cap": 600, "careers_daily_cap": 10, "days": 30, "tailored_resume": True,
                 "tagline": "Portals plus company career sites, with a resume customised for each role",
                 "features": ["Up to 20 applies a day on job portals plus 10 a day on company career sites: 600 a month",
                              "AI-customised resume for every application, matched to the JD", "Target-company watchlist with alerts for new openings",
                              "Everything in Professional", "Onboarding call with the founder", "Early access to new portals and countries"]},
}
PAID_PLANS = ("premium", "professional", "champion")
GST_PCT = 18   # price_inr is the base price; the customer is billed price_total_inr(plan) = base + 18% GST


def price_total_inr(plan: str) -> int:
    return round(PLANS[plan]["price_inr"] * (100 + GST_PCT) / 100)
GST_PCT = 18   # price_inr is the base price; the customer is billed price_total_inr(plan) = base + 18% GST


def price_total_inr(plan: str) -> int:
    return round(PLANS[plan]["price_inr"] * (100 + GST_PCT) / 100)
# Portals the extension may act on, and defaults. Users can switch each one off.
PORTALS = {
    "naukri": {"name": "Naukri", "hosts": ["www.naukri.com"], "default": True, "search": "https://www.naukri.com/{kw}-jobs-in-{loc}?experience={exp}"},
    "indeed": {"name": "Indeed India", "hosts": ["in.indeed.com", "smartapply.indeed.com"], "default": True, "search": "https://in.indeed.com/jobs?q={kw}&l={loc}&fromage=7"},
    "iimjobs": {"name": "IIMJobs", "hosts": ["www.iimjobs.com"], "default": True, "search": "https://www.iimjobs.com/search/{kw}-jobs-{loc}"},
    "timesjobs": {"name": "TimesJobs", "hosts": ["www.timesjobs.com"], "default": False, "search": "https://www.timesjobs.com/candidate/job-search.html?searchType=personalizedSearch&from=submit&txtKeywords={kw}&txtLocation={loc}"},
    "careers": {"name": "Company career sites (Greenhouse, Lever, Workable, generic)", "hosts": ["boards.greenhouse.io", "job-boards.greenhouse.io", "jobs.lever.co", "apply.workable.com"], "default": True, "search": ""},
    "jobhub": {"name": "JobHub (built-in test portal)", "hosts": ["localhost"], "default": False, "search": "{base}/portal/"},
}
