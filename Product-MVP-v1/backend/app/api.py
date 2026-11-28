"""Web-app API: agent control, HITL queue, tracking, learning, admin."""
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

from .ai import COST_LOG
from .auth import current_user
from .billing import active_sub, usage
from .config import settings, PLANS
from .db import get_db, User, Application, RunLog, AnswerMemory, Skill, Recording, Notification, Subscription, Device, Job
from .learning import normalize_q

router = APIRouter(prefix="/api", tags=["app"])


@router.get("/agent/status")
def agent_status(user: User = Depends(current_user), db: Session = Depends(get_db)):
    u = db.get(User, user.id)
    sub = active_sub(db, u.id)
    d, m = usage(db, u.id)
    counts = dict(db.query(Application.state, func.count(Application.id)).filter_by(user_id=u.id).group_by(Application.state).all())
    active = db.query(Application).filter(Application.user_id == u.id, Application.state.in_(("preparing", "submitting", "needs_human", "awaiting_approval", "queued"))).order_by(Application.updated_at.desc()).first()
    devices = db.query(Device).filter_by(user_id=u.id, revoked=False).all()
    online = [x for x in devices if x.last_seen and (datetime.utcnow() - x.last_seen).total_seconds() < 180]
    return {"enabled": u.agent_enabled, "plan": sub.plan if sub else None, "plan_name": PLANS[sub.plan]["name"] if sub else None,
            "used_today": d, "used_month": m, "caps": PLANS[sub.plan] if sub else None, "counts": counts,
            "active_application": active.id if active else None, "active_state": active.state if active else None,
            "extension": {"paired": bool(devices), "online": bool(online), "status": online[0].status if online else ("offline" if devices else "not paired"),
                          "last_seen": max((x.last_seen for x in devices if x.last_seen), default=None).isoformat() + "Z" if any(x.last_seen for x in devices) else None,
                          "portals_logged_in": (online[0].portals_logged_in if online else {}) or {}},
            "modes": settings.modes(), "model_cost": COST_LOG}


class ToggleBody(BaseModel):
    enabled: bool


@router.post("/agent/toggle")
def agent_toggle(body: ToggleBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    u = db.get(User, user.id)
    if body.enabled and not active_sub(db, u.id):
        raise HTTPException(400, "choose a plan first (Free works without a card)")
    if body.enabled and u.onboarding_step < 5:
        raise HTTPException(400, "finish setup first")
    u.agent_enabled = body.enabled
    if body.enabled:
        u.onboarding_step = max(u.onboarding_step, 8)
    return {"enabled": u.agent_enabled}


@router.post("/agent/apply/{application_id}")
def apply_now(application_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Moves a job to the front of the queue; the extension picks it on its next poll."""
    a = db.get(Application, application_id)
    if not a or a.user_id != user.id:
        raise HTTPException(404)
    if a.state not in ("matched", "skipped", "failed"):
        raise HTTPException(400, f"cannot start from state {a.state}")
    from .billing import can_apply
    ok, why = can_apply(db, user.id)
    if not ok:
        raise HTTPException(400, why)
    a.score = max(a.score or 0, 999)
    a.state = "queued"
    a.hitl = {}
    a.history = (a.history or []) + [{"at": datetime.utcnow().isoformat() + "Z", "from": a.state, "to": "queued", "note": "queued by user"}]
    return {"ok": True}


@router.post("/agent/skip/{application_id}")
def skip(application_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    a = db.get(Application, application_id)
    if not a or a.user_id != user.id:
        raise HTTPException(404)
    a.history = (a.history or []) + [{"at": datetime.utcnow().isoformat() + "Z", "from": a.state, "to": "skipped", "note": "skipped by user"}]
    a.state = "skipped"
    a.hitl = {}
    return {"ok": True}


# ---------------- tracking ----------------
def app_out(a: Application, with_detail=False):
    j = a.job
    o = {"id": a.id, "state": a.state, "score": a.score, "reasons": a.match_reasons, "external_ref": a.external_ref,
         "job": {"id": j.id, "title": j.title, "company": j.company, "location": j.location, "work_mode": j.work_mode, "portal": j.portal, "apply_kind": j.apply_kind,
                 "salary": f"{j.salary_min_lpa:.0f}-{j.salary_max_lpa:.0f} LPA" if j.salary_max_lpa else (j.raw or {}).get("salary", ""), "exp": f"{j.min_exp}-{j.max_exp} yrs" if j.max_exp and j.max_exp < 99 else (j.raw or {}).get("exp", ""), "url": j.url, "skills": j.skills},
         "hitl": a.hitl or {}, "created_at": a.created_at.isoformat() + "Z", "updated_at": (a.updated_at or a.created_at).isoformat() + "Z",
         "submitted_at": a.submitted_at.isoformat() + "Z" if a.submitted_at else None, "cost_inr": a.cost_inr, "has_proof": bool(a.proof_path)}
    if with_detail:
        o["history"] = a.history or []
        o["tailored"] = a.tailored or {}
        o["description"] = j.description
    return o


@router.get("/applications")
def list_apps(user: User = Depends(current_user), db: Session = Depends(get_db)):
    rows = db.query(Application).filter_by(user_id=user.id).order_by(Application.updated_at.desc()).all()
    counts = {}
    for a in rows:
        counts[a.state] = counts.get(a.state, 0) + 1
    funnel = {"discovered": len(rows), "matched": sum(1 for a in rows if a.state != "skipped" or (a.score or 0) >= 20),
              "submitted": sum(1 for a in rows if a.state in ("submitted", "viewed", "in_process", "shortlisted", "rejected")),
              "viewed": sum(1 for a in rows if a.state in ("viewed", "in_process", "shortlisted", "rejected")),
              "in_process": sum(1 for a in rows if a.state in ("in_process", "shortlisted", "rejected")),
              "shortlisted": sum(1 for a in rows if a.state == "shortlisted")}
    return {"applications": [app_out(a) for a in rows], "counts": counts, "funnel": funnel}


@router.get("/applications/{app_id}")
def app_detail(app_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    a = db.get(Application, app_id)
    if not a or a.user_id != user.id:
        raise HTTPException(404)
    logs = db.query(RunLog).filter_by(application_id=app_id).order_by(RunLog.id).all()
    o = app_out(a, True)
    o["logs"] = [{"at": l.at.isoformat() + "Z", "level": l.level, "message": l.message} for l in logs]
    return o


@router.get("/applications/{app_id}/proof")
def app_proof(app_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    a = db.get(Application, app_id)
    if not a or a.user_id != user.id or not a.proof_path:
        raise HTTPException(404)
    return FileResponse(a.proof_path)


class StatusBody(BaseModel):
    state: str


@router.put("/applications/{app_id}/status")
def set_status(app_id: int, body: StatusBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """The user records outcomes they learn by mail or phone (viewed, in process, shortlisted, rejected)."""
    a = db.get(Application, app_id)
    if not a or a.user_id != user.id or body.state not in ("viewed", "in_process", "shortlisted", "rejected"):
        raise HTTPException(400)
    a.history = (a.history or []) + [{"at": datetime.utcnow().isoformat() + "Z", "from": a.state, "to": body.state, "note": "updated by user"}]
    a.state = body.state
    return {"ok": True}


# ---------------- learning ----------------
@router.get("/learning")
def learning(user: User = Depends(current_user), db: Session = Depends(get_db)):
    answers = db.query(AnswerMemory).filter_by(user_id=user.id).order_by(AnswerMemory.id.desc()).all()
    return {"answers": [{"id": r.id, "question": r.question, "answer": r.answer, "source": r.source, "confirmed": r.confirmed, "uses": r.uses} for r in answers]}


class AnswerBody(BaseModel):
    question: str
    answer: str


@router.post("/learning/answers")
def add_answer(body: AnswerBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    from .learning import remember
    remember(db, user.id, body.question, body.answer, "user")
    return {"ok": True}


@router.put("/learning/answers/{aid}")
def edit_answer(aid: int, body: AnswerBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    r = db.get(AnswerMemory, aid)
    if not r or r.user_id != user.id:
        raise HTTPException(404)
    r.answer, r.source, r.confirmed = body.answer, "user", True
    return {"ok": True}


@router.delete("/learning/answers/{aid}")
def del_answer(aid: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    db.query(AnswerMemory).filter_by(id=aid, user_id=user.id).delete()
    return {"ok": True}


# ---------------- admin ----------------
def require_admin(user: User = Depends(current_user)):
    if settings.ADMIN_EMAILS and user.email.lower() not in settings.ADMIN_EMAILS and not user.is_admin:
        raise HTTPException(403, "admin only")
    return user


@router.get("/admin/stats")
def admin_stats(user: User = Depends(require_admin), db: Session = Depends(get_db)):
    users = db.query(User).count()
    subs = db.query(Subscription).filter_by(status="active").all()
    paid = [s for s in subs if PLANS.get(s.plan, {}).get("price_inr")]
    mrr = sum(PLANS[s.plan]["price_inr"] for s in subs if s.plan in PLANS)
    apps = dict(db.query(Application.state, func.count(Application.id)).group_by(Application.state).all())
    submitted = sum(v for k, v in apps.items() if k in ("submitted", "viewed", "in_process", "shortlisted", "rejected"))
    since = datetime.utcnow() - timedelta(days=1)
    hitl = db.query(Notification).filter(Notification.kind == "hitl", Notification.channel == "in_app", Notification.created_at >= since).count()
    devices = db.query(Device).filter_by(revoked=False).count()
    online = db.query(Device).filter(Device.revoked == False, Device.last_seen >= datetime.utcnow() - timedelta(minutes=3)).count()  # noqa: E712
    by_portal = dict(db.query(Job.portal, func.count(Application.id)).join(Application, Application.job_id == Job.id).filter(Application.state.in_(("submitted", "viewed", "in_process", "shortlisted", "rejected"))).group_by(Job.portal).all())
    by_plan = {}
    for x in subs:
        by_plan[x.plan] = by_plan.get(x.plan, 0) + 1
    return {"users": users, "active_subscriptions": len(subs), "paid_subscriptions": len(paid), "trials": len(subs) - len(paid), "by_plan": by_plan, "mrr_inr": mrr, "net_mrr_inr": round(mrr / 1.18 * 0.98),
            "applications": apps, "submitted_total": submitted, "submitted_by_portal": by_portal, "model_cost_inr": round(COST_LOG["inr"], 2), "model_calls": COST_LOG["calls"],
            "cost_per_application_inr": round(COST_LOG["inr"] / submitted, 2) if submitted else None, "hitl_last_24h": hitl, "devices": devices, "devices_online": online, "modes": settings.modes()}
