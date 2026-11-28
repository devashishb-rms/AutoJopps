"""Planner-side background work. Execution happens in the user's Chrome extension (see ext.py).
Here: tailoring, status polling for the built-in portal, stale-lease cleanup, trial expiry."""
import threading
import time
from datetime import datetime, timedelta

import httpx

from .ai import ask_json
from .config import settings
from .db import session, Application, Subscription

MIN_SCORE = 20.0


def tailor(job, profile, prefs):
    base = {"headline": profile.get("headline") or profile.get("current_designation") or "Experienced professional",
            "summary": f"I bring {prefs.get('experience_years') or profile.get('total_experience_years') or ''} years of experience across "
                       f"{', '.join((prefs.get('skills') or profile.get('skills') or [])[:4])}, which maps directly to the {job.title} role at {job.company}."}
    data, used = ask_json("Write a 2-sentence cover note and a 10-word headline for this job from the profile. Return JSON {headline, summary}. No claims not in the profile.",
                          f"Job: {job.title} at {job.company}. {job.description}\nProfile: {profile}\nPreferences: {prefs}", 300)
    if used and data and data.get("summary"):
        return {"headline": data.get("headline", base["headline"]), "summary": data["summary"], "by": "claude"}
    return {**base, "by": "template"}


def poll_jobhub_statuses(db):
    """The built-in test portal exposes a status API; real portals report status through the extension (status pages) or mail signals."""
    for a in db.query(Application).filter(Application.state.in_(("submitted", "viewed", "in_process")), Application.external_ref != "").all():
        if a.job.portal != "jobhub":
            continue
        try:
            r = httpx.get(settings.BASE_URL + f"/portal/api/status/{a.external_ref}", timeout=5).json()
        except Exception:
            continue
        st = r.get("status")
        if st and st != a.state and st in ("viewed", "in_process", "shortlisted", "rejected"):
            a.history = (a.history or []) + [{"at": datetime.utcnow().isoformat() + "Z", "from": a.state, "to": st, "note": "portal status"}]
            a.state = st
            from .notify import notify
            notify(db, a.user_id, "status", f"{a.job.title} at {a.job.company}: {st.replace('_', ' ')}", "", application_id=a.id, channels=("in_app",))


def cleanup(db):
    stale = datetime.utcnow() - timedelta(minutes=40)
    for a in db.query(Application).filter(Application.state.in_(("preparing", "submitting", "needs_human", "awaiting_approval")), Application.leased_at < stale).all():
        a.history = (a.history or []) + [{"at": datetime.utcnow().isoformat() + "Z", "from": a.state, "to": "failed", "note": "no update from the extension for 40 minutes"}]
        a.state = "failed"
        a.hitl = {}
    for s in db.query(Subscription).filter(Subscription.status == "active", Subscription.ends_at != None, Subscription.ends_at < datetime.utcnow()).all():  # noqa: E711
        s.status = "expired"
        if s.plan == "trial":   # trial ends -> Free tier, so the agent keeps working at the free caps
            db.add(Subscription(user_id=s.user_id, plan="free", provider="free", provider_ref="after-trial", ends_at=None))


def loop():
    while True:
        try:
            with session() as db:
                poll_jobhub_statuses(db)
                cleanup(db)
        except Exception as e:
            print("planner error:", e)
        time.sleep(max(10.0, settings.TICK * 4))


def start():
    threading.Thread(target=loop, daemon=True).start()
