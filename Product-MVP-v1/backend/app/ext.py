"""Extension API: pairing, heartbeat, work loop (discover / apply), events, model-backed assist.
The Chrome extension is the executor; this service is the planner and the system of record."""
import base64
import re
import hashlib
import json
import random
import secrets
import string
from datetime import datetime, timedelta
from urllib.parse import quote_plus

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.orm import Session

from .ai import ask_json, match_score, COST_LOG
from .auth import current_user
from .billing import active_sub, usage, can_apply
from .config import settings, PLANS, PORTALS
from .db import get_db, User, Device, PairCode, Profile, Resume, Job, Application, AnswerMemory, RunLog, Notification
from .learning import answer_question, remember
from .notify import notify

router = APIRouter(prefix="/api/ext", tags=["extension"])


# ---------------- auth helpers ----------------
def _hash(tok: str) -> str:
    return hashlib.sha256(tok.encode()).hexdigest()


def device_auth(authorization: str = Header(default=""), db: Session = Depends(get_db)) -> Device:
    if not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "device token required")
    d = db.query(Device).filter_by(token_hash=_hash(authorization[7:].strip()), revoked=False).first()
    if not d:
        raise HTTPException(401, "unknown or revoked device")
    d.last_seen = datetime.utcnow()
    return d


def user_settings(u: User) -> dict:
    s = dict(u.settings or {})
    portals = {k: v["default"] for k, v in PORTALS.items()}
    portals.update(s.get("portals") or {})
    return {"portals": portals, "external_sites": s.get("external_sites", "ask"), "pace_seconds": int(s.get("pace_seconds", 90)),
            "search_keywords": s.get("search_keywords") or [], "fresh_days": int(s.get("fresh_days", 7))}


# ---------------- pairing (web side) ----------------
@router.post("/pair-code")
def pair_code(user: User = Depends(current_user), db: Session = Depends(get_db)):
    code = "".join(secrets.choice(string.ascii_uppercase + string.digits) for _ in range(6)).replace("O", "8").replace("0", "7")
    pc = PairCode(user_id=user.id, code=code, expires_at=datetime.utcnow() + timedelta(minutes=10))
    db.add(pc)
    return {"code": code, "expires_at": pc.expires_at.isoformat() + "Z"}


@router.get("/devices")
def list_devices(user: User = Depends(current_user), db: Session = Depends(get_db)):
    rows = db.query(Device).filter_by(user_id=user.id, revoked=False).order_by(Device.id.desc()).all()
    return [{"id": d.id, "name": d.name, "version": d.version, "status": d.status, "last_seen": d.last_seen.isoformat() + "Z" if d.last_seen else None,
             "portals_logged_in": d.portals_logged_in or {}, "online": bool(d.last_seen and (datetime.utcnow() - d.last_seen).total_seconds() < 180)} for d in rows]


@router.delete("/devices/{device_id}")
def revoke_device(device_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    d = db.get(Device, device_id)
    if not d or d.user_id != user.id:
        raise HTTPException(404)
    d.revoked = True
    return {"ok": True}


class SettingsBody(BaseModel):
    portals: dict | None = None
    external_sites: str | None = None
    pace_seconds: int | None = None
    search_keywords: list | None = None
    fresh_days: int | None = None


@router.put("/settings")
def put_settings(body: SettingsBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    u = db.get(User, user.id)
    s = dict(u.settings or {})
    if body.portals is not None:
        s["portals"] = {k: bool(v) for k, v in body.portals.items() if k in PORTALS}
    if body.external_sites in ("ask", "skip", "auto"):
        s["external_sites"] = body.external_sites
    if body.pace_seconds:
        s["pace_seconds"] = max(45, min(600, int(body.pace_seconds)))
    if body.search_keywords is not None:
        s["search_keywords"] = [k.strip() for k in body.search_keywords if k.strip()][:6]
    if body.fresh_days:
        s["fresh_days"] = max(1, min(30, int(body.fresh_days)))
    u.settings = s
    return user_settings(u)


@router.get("/settings")
def get_settings(user: User = Depends(current_user), db: Session = Depends(get_db)):
    return {**user_settings(db.get(User, user.id)), "portal_catalog": {k: v["name"] for k, v in PORTALS.items()}}


# ---------------- pairing (extension side) ----------------
class PairBody(BaseModel):
    code: str
    extension_id: str = ""
    version: str = ""
    name: str = "Chrome"


@router.post("/pair")
def pair(body: PairBody, db: Session = Depends(get_db)):
    pc = db.query(PairCode).filter_by(code=body.code.strip().upper(), used=False).order_by(PairCode.id.desc()).first()
    if not pc or pc.expires_at < datetime.utcnow():
        raise HTTPException(400, "code invalid or expired; generate a new one in the app")
    if settings.EXT_IDS and body.extension_id not in settings.EXT_IDS:
        raise HTTPException(403, "this extension build is not allowed")
    pc.used = True
    tok = secrets.token_urlsafe(32)
    d = Device(user_id=pc.user_id, token_hash=_hash(tok), name=body.name[:60], extension_id=body.extension_id[:64], version=body.version[:20], last_seen=datetime.utcnow())
    db.add(d)
    u = db.get(User, pc.user_id)
    u.onboarding_step = max(u.onboarding_step, 6)
    db.commit()   # the extension calls /me right after pairing; commit before the response, not in dependency teardown
    return {"device_token": tok, "user": {"email": u.email, "name": u.name}, "app_url": settings.PUBLIC_APP_URL}


def _profile_payload(db: Session, u: User):
    p = db.query(Profile).filter_by(user_id=u.id).first()
    r = db.query(Resume).filter_by(user_id=u.id).order_by(Resume.id.desc()).first()
    answers = [{"question": a.question, "answer": a.answer} for a in db.query(AnswerMemory).filter_by(user_id=u.id, confirmed=True).all()]
    return {"profile": (p.data if p else {}) or {}, "preferences": (p.preferences if p else {}) or {}, "target_jds": [{"title": j.get("title"), "company": j.get("company")} for j in ((p.target_jds if p else []) or [])],
            "resume": {"filename": r.filename, "download_url": f"/api/ext/resume/{r.id}"} if r else None, "answers": answers}


@router.get("/me")
def me(d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    u = db.get(User, d.user_id)
    sub = active_sub(db, u.id)
    plan = PLANS.get(sub.plan) if sub else None
    used_d, used_m = usage(db, u.id)
    return {"user": {"id": u.id, "email": u.email, "name": u.name}, "plan": ({"id": sub.plan, **plan} if plan else None), "used_today": used_d, "used_month": used_m,
            "agent_enabled": u.agent_enabled, "approval_mode": u.approval_mode, "settings": user_settings(u), **_profile_payload(db, u), "app_url": settings.PUBLIC_APP_URL}


@router.get("/resume/{resume_id}")
def resume_file(resume_id: int, d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    from fastapi.responses import FileResponse
    r = db.get(Resume, resume_id)
    if not r or r.user_id != d.user_id:
        raise HTTPException(404)
    return FileResponse(r.path, filename=r.filename)


class HeartbeatBody(BaseModel):
    status: str = "idle"
    url_host: str = ""
    portals_logged_in: dict | None = None
    version: str = ""


@router.post("/heartbeat")
def heartbeat(body: HeartbeatBody, d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    d.status = body.status[:20]
    d.last_url_host = body.url_host[:80]
    if body.portals_logged_in is not None:
        d.portals_logged_in = {**(d.portals_logged_in or {}), **body.portals_logged_in}
    if body.version:
        d.version = body.version[:20]
    u = db.get(User, d.user_id)
    ok, why = can_apply(db, u.id)
    return {"ok": True, "agent_enabled": u.agent_enabled, "pause_reason": "" if ok else why}


# ---------------- planning: discovery searches ----------------
def build_searches(u: User, prefs: dict, portal: str):
    st = user_settings(u)
    kws = st["search_keywords"] or (prefs.get("designations") or [])[:3] or (prefs.get("skills") or [])[:2] or ["software engineer"]
    locs = [l for l in (prefs.get("locations") or []) if l.lower() != "remote"][:3] or ["India"]
    exp = int(prefs.get("experience_years") or 0)
    out = []
    for kw in kws[:3]:
        for loc in locs[:2]:
            if portal == "naukri":
                slug = lambda s: "-".join(s.lower().replace("/", " ").replace("&", "and").split())
                url = f"https://www.naukri.com/{slug(kw)}-jobs-in-{slug(loc)}" + (f"?experience={min(exp, 30)}" if exp else "")
            elif portal == "indeed":
                url = f"https://in.indeed.com/jobs?q={quote_plus(kw)}&l={quote_plus(loc)}&fromage={st['fresh_days']}"
            elif portal == "timesjobs":
                url = PORTALS["timesjobs"]["search"].format(kw=quote_plus(kw), loc=quote_plus(loc))
            elif portal == "iimjobs":
                slug = lambda s: "-".join(re.sub(r"[^a-z0-9 ]", " ", s.lower().replace("&", "and")).split())
                url = PORTALS["iimjobs"]["search"].format(kw=slug(kw), loc=slug(loc))
            elif portal == "jobhub":
                url = settings.BASE_URL + "/portal/"
            else:
                continue
            out.append({"url": url, "label": f"{kw} in {loc}"})
    # de-duplicate, cap
    seen, uniq = set(), []
    for s in out:
        if s["url"] not in seen:
            seen.add(s["url"])
            uniq.append(s)
    return uniq[:4]


def _last_discovery(db: Session, user_id: int, portal: str):
    row = db.query(RunLog).filter(RunLog.application_id == -user_id, RunLog.message == f"discover:{portal}").order_by(RunLog.id.desc()).first()
    return row.at if row else None


def _mark_discovery(db: Session, user_id: int, portal: str):
    db.add(RunLog(application_id=-user_id, level="info", message=f"discover:{portal}"))


@router.get("/next")
def next_task(d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    u = db.get(User, d.user_id)
    if not u.agent_enabled:
        return {"kind": "idle", "reason": "agent paused", "retry_in": 120}
    ok, why = can_apply(db, u.id)
    if not ok:
        return {"kind": "idle", "reason": why, "retry_in": 900}
    p = db.query(Profile).filter_by(user_id=u.id).first()
    prefs = (p.preferences if p else {}) or {}
    st = user_settings(u)
    # 1. Something queued or leased to this device that is still open?
    stale = datetime.utcnow() - timedelta(minutes=25)
    a = (db.query(Application).filter(Application.user_id == u.id, Application.state.in_(("queued", "preparing", "submitting", "needs_human", "awaiting_approval")))
         .order_by(Application.updated_at.desc()).first())
    if a and a.state != "queued" and a.leased_at and a.leased_at > stale and a.device_id == d.id:
        return _apply_task(db, u, a, d)
    if a and a.state != "queued":
        # abandoned by another device/tab: fail it so the queue moves
        a.history = (a.history or []) + [{"at": datetime.utcnow().isoformat() + "Z", "from": a.state, "to": "failed", "note": "abandoned run"}]
        a.state = "failed"
        a.hitl = {}
    # 2. Discovery due? (per enabled portal, every 6 hours or when nothing is matched)
    matched = db.query(Application).filter_by(user_id=u.id, state="matched").count()
    for portal, on in st["portals"].items():
        if not on or portal == "careers":
            continue
        last = _last_discovery(db, u.id, portal)
        if last is None or (datetime.utcnow() - last) > timedelta(hours=6) or (matched == 0 and (datetime.utcnow() - last) > timedelta(minutes=20)):
            _mark_discovery(db, u.id, portal)
            return {"kind": "discover", "portal": portal, "searches": build_searches(u, prefs, portal), "max_jobs": 40}
    # 3. Queue the best matched job whose cap bucket (portals vs career sites) still has room
    def bucket_ok(app):
        kind = "careers" if (app.job.portal == "careers" or app.job.apply_kind == "external") else "portal"
        return can_apply(db, u.id, kind)[0]
    q = next((x for x in db.query(Application).filter_by(user_id=u.id, state="queued").order_by(Application.score.desc()).all() if bucket_ok(x)), None)
    if not q:
        q = next((x for x in db.query(Application).filter_by(user_id=u.id, state="matched").order_by(Application.score.desc()).limit(50).all() if bucket_ok(x)), None)
        if not q:
            return {"kind": "idle", "reason": "nothing queued within today's caps; discovery runs again soon", "retry_in": 600}
        from .orchestrator import tailor
        q.tailored = tailor(q.job, (p.data if p else {}) or {}, prefs)
        q.history = (q.history or []) + [{"at": datetime.utcnow().isoformat() + "Z", "from": q.state, "to": "queued", "note": "picked by planner"}]
        q.state = "queued"
    q.device_id = d.id
    q.leased_at = datetime.utcnow()
    q.attempts = (q.attempts or 0) + 1
    return _apply_task(db, u, q, d)


def _apply_task(db: Session, u: User, a: Application, d: Device):
    j = a.job
    payload = _profile_payload(db, u)
    return {"kind": "apply", "application_id": a.id, "portal": j.portal, "state": a.state,
            "job": {"id": j.id, "external_id": j.external_id, "url": j.url, "title": j.title, "company": j.company, "location": j.location, "apply_kind": j.apply_kind or "unknown"},
            "tailored": a.tailored or {}, "approval_mode": u.approval_mode, "external_sites": user_settings(u)["external_sites"], "pace_seconds": user_settings(u)["pace_seconds"], **payload}


# ---------------- discovered jobs ----------------
class JobsBody(BaseModel):
    portal: str
    jobs: list


@router.post("/jobs")
def post_jobs(body: JobsBody, d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    u = db.get(User, d.user_id)
    p = db.query(Profile).filter_by(user_id=u.id).first()
    prefs, pdata, jds = ((p.preferences or {}), (p.data or {}), (p.target_jds or [])) if p else ({}, {}, [])
    new = scored = 0
    for item in body.jobs[:80]:
        ext = str(item.get("external_id") or item.get("url") or "")[:200]
        if not ext:
            continue
        job = db.query(Job).filter_by(portal=body.portal, external_id=ext).first()
        if not job:
            job = Job(portal=body.portal, external_id=ext, title=(item.get("title") or "")[:200], company=(item.get("company") or "")[:200],
                      location=(item.get("location") or "")[:200], work_mode=(item.get("work_mode") or "")[:40], url=(item.get("url") or "")[:500],
                      description=(item.get("snippet") or "")[:4000], skills=item.get("skills") or [], apply_kind=(item.get("apply_kind") or "unknown")[:20],
                      source_user_id=u.id, raw={k: v for k, v in item.items() if k in ("exp", "salary", "posted")})
            exp = str(item.get("exp") or "")
            import re
            m = re.findall(r"\d+", exp)
            if len(m) >= 2:
                job.min_exp, job.max_exp = int(m[0]), int(m[1])
            elif len(m) == 1:
                job.min_exp = int(m[0])
            db.add(job)
            db.flush()
            new += 1
        if not db.query(Application).filter_by(user_id=u.id, job_id=job.id).first():
            jd = {"title": job.title, "description": job.description, "skills": job.skills, "min_exp": job.min_exp, "max_exp": job.max_exp or 99,
                  "salary_max_lpa": job.salary_max_lpa or 10 ** 6, "work_mode": job.work_mode, "location": job.location, "company": job.company}
            score, reasons, hard = match_score(jd, pdata, prefs, jds)
            st = user_settings(u)
            if job.apply_kind == "external" and st["external_sites"] == "skip":
                hard, reasons = False, reasons + ["external site (skipped by setting)"]
            db.add(Application(user_id=u.id, job_id=job.id, state="matched" if (hard and score >= 20) else "skipped", score=score,
                               match_reasons=reasons + ([] if hard else ["filtered out"])))
            scored += 1
    return {"new": new, "scored": scored}


# ---------------- application events ----------------
class EventBody(BaseModel):
    state: str
    note: str = ""
    log: list | None = None
    external_ref: str = ""
    screenshot_b64: str = ""
    hitl: dict | None = None


ALLOWED = {"preparing", "submitting", "needs_human", "awaiting_approval", "submitted", "skipped", "failed"}


@router.post("/apps/{application_id}/event")
def app_event(application_id: int, body: EventBody, d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    a = db.get(Application, application_id)
    if not a or a.user_id != d.user_id:
        raise HTTPException(404)
    if body.state not in ALLOWED:
        raise HTTPException(400, "bad state")
    if a.state in ("submitted", "viewed", "in_process", "shortlisted", "rejected") and body.state != "submitted":
        return {"ok": True, "state": a.state, "ignored": True}
    for line in (body.log or [])[:50]:
        db.add(RunLog(application_id=a.id, level="info", message=str(line)[:400]))
    if body.state != a.state or body.note:
        a.history = (a.history or []) + [{"at": datetime.utcnow().isoformat() + "Z", "from": a.state, "to": body.state, "note": body.note[:200]}]
    a.state = body.state
    a.leased_at = datetime.utcnow()
    a.device_id = d.id
    if body.hitl:
        a.hitl = {**body.hitl, "created_at": datetime.utcnow().isoformat() + "Z"}
        kind = body.hitl.get("kind", "help")
        msg = {"login": "Please sign in to the portal in the open tab.", "otp": "An OTP is needed in the open tab.", "captcha": "A human check needs you in the open tab.",
               "question": "A question needs your answer: " + str(body.hitl.get("question", "")), "approve": "Ready to submit; approve in the open tab.",
               "external": "This job applies on the company's site; continue or skip in the open tab.", "blocked": "The portal is blocking automation; please take over in the open tab."}.get(kind, "Your help is needed in the open tab.")
        notify(db, a.user_id, "hitl", f"Help needed: {a.job.title} at {a.job.company}", msg, application_id=a.id)
        d.status = "needs_human"
    else:
        a.hitl = {}
        d.status = "running" if body.state in ("preparing", "submitting") else "idle"
    if body.screenshot_b64:
        try:
            raw = base64.b64decode(body.screenshot_b64.split(",")[-1])
            if len(raw) < 3_000_000:
                path = settings.SHOT_DIR / f"app{a.id}_{int(datetime.utcnow().timestamp())}.jpg"
                path.write_bytes(raw)
                a.proof_path = str(path)
        except Exception:
            pass
    if body.external_ref:
        a.external_ref = body.external_ref[:120]
    if body.state == "submitted":
        a.submitted_at = datetime.utcnow()
        a.cost_inr = round((a.cost_inr or 0) + 0.2, 2)
        notify(db, a.user_id, "submitted", f"Applied: {a.job.title} at {a.job.company}", f"Reference {a.external_ref or 'captured by screenshot'}", application_id=a.id, channels=("in_app", "email"))
    from .billing import usage_detail
    ud = usage_detail(db, a.user_id)
    sub = active_sub(db, a.user_id)
    plan = PLANS.get(sub.plan) if sub else {"daily_cap": 0, "monthly_cap": 0, "careers_daily_cap": 0}
    return {"ok": True, "state": a.state, "cap": {"remaining_today": max(0, plan["daily_cap"] - ud["today_portals"]), "remaining_month": max(0, plan["monthly_cap"] - ud["month"]),
                                                 "remaining_today_careers": max(0, (plan.get("careers_daily_cap") or 0) - ud["today_careers"])}}


# ---------------- assist ----------------
class AnswerBody(BaseModel):
    application_id: int | None = None
    question: str
    options: list | None = None
    field_type: str = ""


@router.post("/assist/answer")
def assist_answer(body: AnswerBody, d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    p = db.query(Profile).filter_by(user_id=d.user_id).first()
    r = answer_question(db, d.user_id, body.question, body.options or [], (p.data if p else {}) or {}, (p.preferences if p else {}) or {})
    if body.application_id:
        db.add(RunLog(application_id=body.application_id, level="info", message=f"Q: {body.question[:80]} -> {str(r['answer'])[:60]} ({r['source']}{'' if r['confident'] else ', unsure'})"))
    return r


class RememberBody(BaseModel):
    question: str
    answer: str
    application_id: int | None = None


@router.post("/answers")
def post_answer(body: RememberBody, d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    remember(db, d.user_id, body.question, body.answer, "user")
    if body.application_id:
        db.add(RunLog(application_id=body.application_id, level="info", message=f"user answered: {body.question[:80]} -> {body.answer[:60]}"))
    return {"ok": True}


class MapBody(BaseModel):
    application_id: int | None = None
    url: str = ""
    fields: list


PROFILE_HINTS = [
    (r"first\s*name|given", "first_name"), (r"last\s*name|surname|family", "last_name"), (r"full\s*name|^name$|your name", "name"),
    (r"e-?mail", "email"), (r"phone|mobile|contact number|whatsapp", "phone"), (r"current (ctc|salary|compensation)|present ctc", "current_ctc"),
    (r"expected (ctc|salary|compensation)", "expected_ctc"), (r"notice", "notice_period"), (r"total (years )?(of )?experience|years of experience|experience \(years\)|^experience", "experience"),
    (r"current (location|city)|^location|city", "location"), (r"linkedin", "linkedin"), (r"github|portfolio|website|url", "website"),
    (r"current (company|employer|organi[sz]ation)", "current_company"), (r"current (designation|title|role)|job title", "current_designation"),
    (r"headline|summary|about you|cover (letter|note)|why (do you want|are you)", "summary"), (r"resume|cv", "resume"),
    (r"relocat", "relocate"), (r"work authori[sz]ation|eligible to work|visa|sponsorship", "work_auth"), (r"gender", "gender"), (r"date of birth|dob|age", "dob"),
]


def _profile_value(key: str, pd: dict, prefs: dict, u: User):
    name = (pd.get("name") or u.name or "").strip()
    parts = name.split()
    v = {"name": name, "first_name": parts[0] if parts else "", "last_name": " ".join(parts[1:]) if len(parts) > 1 else "",
         "email": pd.get("email") or u.email, "phone": pd.get("phone", ""), "current_ctc": pd.get("current_ctc_lpa") and f"{pd.get('current_ctc_lpa')} LPA",
         "expected_ctc": prefs.get("salary_min_lpa") and f"{prefs.get('salary_min_lpa')} LPA", "notice_period": pd.get("notice_period_days") and f"{pd.get('notice_period_days')} days",
         "experience": prefs.get("experience_years") or pd.get("total_experience_years"), "location": pd.get("location", ""), "linkedin": pd.get("linkedin", ""),
         "website": pd.get("website", ""), "current_company": pd.get("current_company", ""), "current_designation": pd.get("current_designation", ""),
         "summary": pd.get("summary", ""), "relocate": "Yes" if prefs.get("relocate") else "No"}.get(key)
    return "" if v is None else str(v)


@router.post("/assist/map-fields")
def assist_map(body: MapBody, d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    import re
    u = db.get(User, d.user_id)
    p = db.query(Profile).filter_by(user_id=u.id).first()
    pd, prefs = ((p.data or {}), (p.preferences or {})) if p else ({}, {})
    values, files, needs = {}, {}, []
    unresolved = []
    for f in body.fields[:80]:
        key, label = f.get("key"), " ".join(str(f.get(k) or "") for k in ("label", "placeholder", "name", "autocomplete")).lower()
        ftype = f.get("type", "text")
        if ftype == "file":
            files[key] = "resume"
            continue
        hit = next((k for rx, k in PROFILE_HINTS if re.search(rx, label)), None)
        if hit in ("gender", "dob", "work_auth"):
            needs.append({"key": key, "label": f.get("label"), "reason": "personal or legal detail: only you should answer"})
            continue
        if hit == "resume":
            continue
        val = _profile_value(hit, pd, prefs, u) if hit else ""
        if f.get("options") and val:
            from .learning import _fit_option
            val = _fit_option(val, f["options"])
        if val:
            values[key] = val
        elif ftype in ("checkbox",) and not f.get("required"):
            values[key] = None
        else:
            unresolved.append(f)
    # Model pass for what rules could not fill (never for personal/legal fields)
    if unresolved and settings.claude_enabled:
        data, used = ask_json("You fill a job application form for a candidate. For each field give the best value from the profile, or null if the profile does not contain it "
                              "or if it needs the candidate's own decision (legal, visa, salary negotiation, consent, personal attributes). Return JSON {\"values\": {key: value|null}}.",
                              json.dumps({"fields": unresolved[:30], "profile": pd, "preferences": prefs})[:9000], 1200)
        if used and data and isinstance(data.get("values"), dict):
            for k, v in data["values"].items():
                if v not in (None, "", []):
                    values[k] = v
    for f in unresolved:
        if f.get("key") not in values and f.get("required"):
            needs.append({"key": f.get("key"), "label": f.get("label"), "reason": "not in profile"})
    if body.application_id:
        db.add(RunLog(application_id=body.application_id, level="info", message=f"mapped {len(values)} of {len(body.fields)} fields; {len(needs)} need you"))
    return {"values": values, "files": files, "needs_human": needs}


class TailorBody(BaseModel):
    application_id: int


@router.post("/assist/tailor")
def assist_tailor(body: TailorBody, d: Device = Depends(device_auth), db: Session = Depends(get_db)):
    from .orchestrator import tailor
    a = db.get(Application, body.application_id)
    if not a or a.user_id != d.user_id:
        raise HTTPException(404)
    p = db.query(Profile).filter_by(user_id=d.user_id).first()
    a.tailored = tailor(a.job, (p.data if p else {}) or {}, (p.preferences if p else {}) or {})
    return a.tailored
