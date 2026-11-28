"""Three tiers. Razorpay test-mode orders with signature verification; demo activation when keys are absent.
Entitlements: daily and monthly caps enforced in one place (reserve / commit / release)."""
import hashlib
import hmac
from datetime import datetime, timedelta

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

from .auth import current_user
from .config import GST_PCT, price_total_inr, settings, PLANS, PAID_PLANS
from .db import get_db, User, Subscription, Payment, Application

router = APIRouter(prefix="/api/billing", tags=["billing"])
RZP = "https://api.razorpay.com/v1"


@router.get("/plans")
def plans():
    return {"plans": [{"id": k, **v, "gst_pct": GST_PCT, "price_total_inr": price_total_inr(k)} for k, v in PLANS.items()], "mode": settings.modes()["razorpay"], "gst_pct": GST_PCT,
            "key_id": settings.RAZORPAY_KEY_ID if settings.razorpay_enabled else ""}


def active_sub(db: Session, user_id: int):
    s = db.query(Subscription).filter_by(user_id=user_id, status="active").order_by(Subscription.id.desc()).first()
    if s and s.ends_at and s.ends_at < datetime.utcnow():
        s.status = "expired"
        return None
    return s


COUNTED = ("submitted", "viewed", "in_process", "shortlisted", "rejected", "submitting", "preparing", "needs_human", "awaiting_approval")


def usage(db: Session, user_id: int):
    """(today, this month) counts across all portals."""
    u = usage_detail(db, user_id)
    return u["today"], u["month"]


def usage_detail(db: Session, user_id: int):
    from .db import Job
    today = datetime.utcnow().date()
    month_start = today.replace(day=1)
    week_start = today - timedelta(days=today.weekday())
    base = db.query(func.count(Application.id)).filter(Application.user_id == user_id, Application.state.in_(COUNTED))
    since = lambda d: Application.created_at >= datetime.combine(d, datetime.min.time())
    careers_today = (db.query(func.count(Application.id)).join(Job, Job.id == Application.job_id)
                     .filter(Application.user_id == user_id, Application.state.in_(COUNTED), since(today), Job.portal == "careers").scalar() or 0)
    t = base.filter(since(today)).scalar() or 0
    return {"today": t, "today_portals": t - careers_today, "today_careers": careers_today,
            "week": base.filter(since(week_start)).scalar() or 0, "month": base.filter(since(month_start)).scalar() or 0}


@router.get("/status")
def status(user: User = Depends(current_user), db: Session = Depends(get_db)):
    s = active_sub(db, user.id)
    d, m = usage(db, user.id)
    plan = PLANS.get(s.plan) if s else None
    ud = usage_detail(db, user.id)
    return {"subscription": {"plan": s.plan, "status": s.status, "provider": s.provider, "ends_at": s.ends_at.isoformat() if s.ends_at else None} if s else None,
            "plan": ({"id": s.plan, **plan} if plan else None), "used_today": d, "used_month": m, "used_week": ud["week"], "used_today_careers": ud["today_careers"],
            "remaining_today": max(0, plan["daily_cap"] - ud["today_portals"]) if plan else 0,
            "remaining_month": max(0, plan["monthly_cap"] - m) if plan else 0,
            "trial_used": bool(db.query(Subscription).filter_by(user_id=user.id, plan="trial").first())}


def can_apply(db: Session, user_id: int, kind: str = "portal"):
    """kind: 'portal' (Naukri, Indeed, ...) or 'careers' (company career sites)."""
    s = active_sub(db, user_id)
    if not s:
        return False, "no active plan"
    plan = PLANS[s.plan]
    ud = usage_detail(db, user_id)
    if ud["month"] >= plan["monthly_cap"]:
        return False, "monthly cap reached"
    if plan.get("weekly_cap") and ud["week"] >= plan["weekly_cap"]:
        return False, "weekly cap reached"
    if kind == "careers" and plan.get("careers_daily_cap"):
        if ud["today_careers"] >= plan["careers_daily_cap"]:
            return False, "daily cap for career sites reached"
        return True, ""
    if ud["today_portals"] >= plan["daily_cap"]:
        return False, "daily cap reached"
    return True, ""


class PlanBody(BaseModel):
    plan: str


def _activate(db: Session, user: User, plan: str, provider: str, ref: str):
    for s in db.query(Subscription).filter_by(user_id=user.id, status="active"):
        s.status = "cancelled"
    days = PLANS[plan].get("days")
    sub = Subscription(user_id=user.id, plan=plan, provider=provider, provider_ref=ref, ends_at=(datetime.utcnow() + timedelta(days=days)) if days else None)
    db.add(sub)
    u = db.get(User, user.id)
    u.onboarding_step = max(u.onboarding_step, 6)
    db.commit()   # the app refreshes /status immediately after; commit before the response, not in dependency teardown
    return sub


@router.post("/start-free")
def start_free(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """The Free tier: no card, no expiry."""
    _activate(db, user, "free", "free", "free")
    return {"ok": True, "plan": "free"}


@router.post("/start-trial")
def start_trial(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """One 7-day Premium trial per account; falls back to Free when it ends (see orchestrator.cleanup)."""
    if db.query(Subscription).filter_by(user_id=user.id, plan="trial").first():
        raise HTTPException(400, "the Premium trial was already used on this account; choose Free or a paid plan")
    _activate(db, user, "trial", "trial", "trial")
    return {"ok": True, "plan": "trial"}


@router.post("/demo-activate")
def demo_activate(body: PlanBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if body.plan not in PAID_PLANS or settings.razorpay_enabled or settings.ENV == "production":
        raise HTTPException(400, "demo activation is only available in development without Razorpay keys")
    db.add(Payment(user_id=user.id, plan=body.plan, amount_paise=price_total_inr(body.plan) * 100, provider="demo", status="paid"))
    _activate(db, user, body.plan, "demo", "demo")
    return {"ok": True, "plan": body.plan, "mode": "demo"}


@router.post("/order")
async def create_order(body: PlanBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if body.plan not in PAID_PLANS:
        raise HTTPException(400, "choose Premium, Professional or Champion")
    if not settings.razorpay_enabled:
        raise HTTPException(400, "Razorpay keys not configured; use demo activation")
    amount = price_total_inr(body.plan) * 100   # base + 18% GST, in paise
    async with httpx.AsyncClient(auth=(settings.RAZORPAY_KEY_ID, settings.RAZORPAY_KEY_SECRET), timeout=20) as c:
        r = await c.post(RZP + "/orders", json={"amount": amount, "currency": "INR", "receipt": f"aj_{user.id}_{int(datetime.utcnow().timestamp())}",
                                                 "notes": {"plan": body.plan, "user_id": str(user.id)}})
    if r.status_code >= 300:
        raise HTTPException(502, "Razorpay order failed: " + r.text[:200])
    o = r.json()
    db.add(Payment(user_id=user.id, plan=body.plan, amount_paise=amount, provider="razorpay", order_id=o["id"], status="created"))
    return {"order_id": o["id"], "amount": amount, "currency": "INR", "key_id": settings.RAZORPAY_KEY_ID,
            "prefill": {"name": user.name, "email": user.email}, "plan": PLANS[body.plan]}


class VerifyBody(BaseModel):
    razorpay_order_id: str
    razorpay_payment_id: str
    razorpay_signature: str


@router.post("/verify")
def verify(body: VerifyBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    expected = hmac.new(settings.RAZORPAY_KEY_SECRET.encode(), f"{body.razorpay_order_id}|{body.razorpay_payment_id}".encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, body.razorpay_signature):
        raise HTTPException(400, "signature mismatch")
    p = db.query(Payment).filter_by(order_id=body.razorpay_order_id, user_id=user.id).first()
    if not p:
        raise HTTPException(404, "order not found")
    p.payment_id = body.razorpay_payment_id
    p.status = "paid"
    _activate(db, user, p.plan, "razorpay", body.razorpay_payment_id)
    return {"ok": True, "plan": p.plan}


@router.post("/webhook")
async def webhook(request: Request, db: Session = Depends(get_db)):
    raw = await request.body()
    sig = request.headers.get("X-Razorpay-Signature", "")
    if settings.RAZORPAY_WEBHOOK_SECRET:
        exp = hmac.new(settings.RAZORPAY_WEBHOOK_SECRET.encode(), raw, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(exp, sig):
            raise HTTPException(400, "bad signature")
    ev = await request.json()
    if ev.get("event") == "payment.captured":
        pay = ev["payload"]["payment"]["entity"]
        p = db.query(Payment).filter_by(order_id=pay.get("order_id", "")).first()
        if p and p.status != "paid":
            p.status = "paid"
            p.payment_id = pay["id"]
            _activate(db, db.get(User, p.user_id), p.plan, "razorpay", pay["id"])
    return {"ok": True}


@router.post("/cancel")
def cancel(user: User = Depends(current_user), db: Session = Depends(get_db)):
    s = active_sub(db, user.id)
    if s:
        s.status = "cancelled"
    u = db.get(User, user.id)
    u.agent_enabled = False
    return {"ok": True}
