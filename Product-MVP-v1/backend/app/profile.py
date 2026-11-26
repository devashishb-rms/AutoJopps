"""Resume upload + parsing, Naukri-style onboarding form, preferences, target JDs, notification consent."""
import re
import shutil
from datetime import datetime
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from pydantic import BaseModel
from sqlalchemy.orm import Session

from .ai import parse_resume
from .auth import current_user, ensure_profile
from .config import settings
from .db import get_db, User, Resume, Profile

router = APIRouter(prefix="/api/profile", tags=["profile"])


def extract_text(path: Path) -> str:
    ext = path.suffix.lower()
    if ext == ".pdf":
        from pypdf import PdfReader
        return "\n".join((p.extract_text() or "") for p in PdfReader(str(path)).pages)
    if ext == ".docx":
        import docx
        return "\n".join(p.text for p in docx.Document(str(path)).paragraphs)
    return path.read_text(errors="ignore")


@router.post("/resume")
def upload_resume(file: UploadFile = File(...), user: User = Depends(current_user), db: Session = Depends(get_db)):
    ext = Path(file.filename or "").suffix.lower()
    if ext not in (".pdf", ".docx", ".txt", ".md"):
        raise HTTPException(400, "upload a PDF, DOCX or TXT resume")
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", file.filename)
    dest = settings.UPLOAD_DIR / f"u{user.id}_{int(datetime.utcnow().timestamp())}_{safe}"
    with dest.open("wb") as f:
        shutil.copyfileobj(file.file, f)
    text = extract_text(dest)
    if len(text.strip()) < 40:
        raise HTTPException(400, "could not read text from that file (scanned PDF?)")
    parsed, parser = parse_resume(text)
    r = Resume(user_id=user.id, filename=file.filename, path=str(dest), text=text[:20000], parsed=parsed, parser=parser)
    db.add(r)
    p = ensure_profile(db, user)
    if not p.data:
        p.data = {k: v for k, v in parsed.items() if k != "confidence"}
        p.data["_confidence"] = parsed.get("confidence", {})
        if parsed.get("skills") and not p.preferences.get("skills"):
            p.preferences = {**p.preferences, "skills": parsed["skills"]}
    u = db.get(User, user.id)
    u.onboarding_step = max(u.onboarding_step, 1)
    return {"resume_id": r.id, "parser": parser, "parsed": parsed, "chars": len(text)}


@router.get("")
def get_profile(user: User = Depends(current_user), db: Session = Depends(get_db)):
    p = ensure_profile(db, user)
    r = db.query(Resume).filter_by(user_id=user.id).order_by(Resume.id.desc()).first()
    return {"data": p.data, "preferences": p.preferences, "target_jds": p.target_jds, "notify": p.notify,
            "resume": {"id": r.id, "filename": r.filename, "parser": r.parser} if r else None,
            "onboarding_step": db.get(User, user.id).onboarding_step}


class FormBody(BaseModel):
    data: dict


@router.put("/form")
def save_form(body: FormBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    p = ensure_profile(db, user)
    p.data = {**p.data, **body.data}
    u = db.get(User, user.id)
    u.onboarding_step = max(u.onboarding_step, 2)
    if body.data.get("name") and not u.name:
        u.name = body.data["name"]
    return {"ok": True}


@router.get("/suggest-targets")
def suggest_targets_ep(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Pre-fills the job-targets step from the resume."""
    from .ai import suggest_targets
    p = ensure_profile(db, user)
    r = db.query(Resume).filter_by(user_id=user.id).order_by(Resume.id.desc()).first()
    return suggest_targets(p.data or {}, r.text if r else "")


class PrefsBody(BaseModel):
    preferences: dict


@router.put("/preferences")
def save_prefs(body: PrefsBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    p = ensure_profile(db, user)
    p.preferences = {**p.preferences, **body.preferences}
    u = db.get(User, user.id)
    u.onboarding_step = max(u.onboarding_step, 3)
    return {"ok": True}


class JDsBody(BaseModel):
    target_jds: list


JD_KEYS = ("url", "text", "company", "title", "compensation", "location", "source", "fetched_at", "cache_key")


@router.put("/target-jds")
def save_jds(body: JDsBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    jds = []
    for j in body.target_jds:
        j = {k: (j.get(k) or "").strip() if isinstance(j.get(k), str) else (j.get(k) or "") for k in JD_KEYS}
        if not j["text"] and j["url"]:
            fetched = fetch_jd(j["url"])
            j.update({k: fetched[k] for k in ("text", "cache_key", "fetched_at", "source")})
            j["title"] = j["title"] or fetched.get("title", "")
            j["company"] = j["company"] or fetched.get("company", "")
        if j["text"]:
            if not j.get("source"):
                j["source"] = "pasted"
            jds.append(j)
    if not 1 <= len(jds) <= 3:
        raise HTTPException(400, "give 1 to 3 target job descriptions (a URL we can read, or the pasted text)")
    p = ensure_profile(db, user)
    p.target_jds = jds
    u = db.get(User, user.id)
    u.onboarding_step = max(u.onboarding_step, 4)
    return {"ok": True}


JD_CACHE = settings.UPLOAD_DIR.parent / "jd_cache"
JD_CACHE.mkdir(parents=True, exist_ok=True)


def _html_to_text(html: str) -> str:
    """Small, dependency-free HTML to text: drops scripts/styles/nav, keeps block breaks."""
    import html as _h
    html = re.sub(r"(?is)<(script|style|noscript|svg|header|footer|nav)[^>]*>.*?</\1>", " ", html)
    html = re.sub(r"(?i)<br\s*/?>|</(p|div|li|h[1-6]|tr|section|article)>", "\n", html)
    text = re.sub(r"(?s)<[^>]+>", " ", html)
    text = _h.unescape(text)
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n", text)
    return text.strip()


def _guess_title(html: str, text: str) -> str:
    m = re.search(r"(?is)<meta[^>]+property=[\"']og:title[\"'][^>]+content=[\"']([^\"']+)", html) or re.search(r"(?is)<h1[^>]*>(.*?)</h1>", html) or re.search(r"(?is)<title[^>]*>(.*?)</title>", html)
    t = re.sub(r"(?s)<[^>]+>", " ", m.group(1)).strip() if m else ""
    return re.sub(r"\s+", " ", t)[:120]


def fetch_jd(url: str) -> dict:
    """Downloads a JD page, extracts text, caches it under data/jd_cache/<sha>.txt. Returns text, title guess, cache_key."""
    import hashlib
    import httpx
    url = url.strip()
    if not re.match(r"^https?://", url):
        raise HTTPException(400, "the JD link must start with http:// or https://")
    key = hashlib.sha256(url.encode()).hexdigest()[:24]
    cached = JD_CACHE / f"{key}.txt"
    meta = JD_CACHE / f"{key}.json"
    if cached.exists() and meta.exists():
        import json
        m = json.loads(meta.read_text())
        return {"text": cached.read_text(), "title": m.get("title", ""), "company": m.get("company", ""), "cache_key": key,
                "fetched_at": m.get("fetched_at", ""), "source": "url-cache", "url": url}
    try:
        r = httpx.get(url, follow_redirects=True, timeout=20,
                      headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
                               "Accept": "text/html,application/xhtml+xml,*/*;q=0.8", "Accept-Language": "en-IN,en;q=0.9"})
    except Exception as e:
        raise HTTPException(502, f"could not reach that link ({type(e).__name__}); paste the JD text instead")
    if r.status_code >= 400:
        raise HTTPException(502, f"the site answered HTTP {r.status_code}; paste the JD text instead")
    ctype = r.headers.get("content-type", "")
    html = r.text if "html" in ctype or r.text.lstrip().startswith("<") else ""
    text = _html_to_text(html) if html else r.text
    if len(text) < 200:
        raise HTTPException(422, "that page has too little readable text (it may need sign-in or render with JavaScript); paste the JD text instead")
    # Many sites put the JD inside JSON-LD JobPosting; prefer it when present
    company = ""
    m = re.search(r'(?is)<script[^>]+application/ld\+json[^>]*>(.*?)</script>', html or "")
    if m:
        try:
            import json
            data = json.loads(m.group(1))
            items = data if isinstance(data, list) else [data]
            for it in items:
                if isinstance(it, dict) and it.get("@type") == "JobPosting":
                    desc = _html_to_text(it.get("description", "")) if it.get("description") else ""
                    if len(desc) > 200:
                        text = desc
                    company = (it.get("hiringOrganization") or {}).get("name", "") if isinstance(it.get("hiringOrganization"), dict) else ""
                    break
        except Exception:
            pass
    text = text[:30000]
    title = _guess_title(html, text) if html else ""
    import json
    fetched_at = datetime.utcnow().isoformat() + "Z"
    cached.write_text(text)
    meta.write_text(json.dumps({"url": url, "title": title, "company": company, "fetched_at": fetched_at, "chars": len(text)}))
    return {"text": text, "title": title, "company": company, "cache_key": key, "fetched_at": fetched_at, "source": "url", "url": url}


class JDFetchBody(BaseModel):
    url: str


@router.post("/jd-fetch")
def jd_fetch(body: JDFetchBody, user: User = Depends(current_user)):
    """Pulls the JD text from a link so the user can review it before saving. Cached on disk by URL."""
    r = fetch_jd(body.url)
    return {**r, "preview": r["text"][:1200], "chars": len(r["text"])}


class NotifyBody(BaseModel):
    email: str = ""
    whatsapp: str = ""
    email_consent: bool = False
    whatsapp_consent: bool = False


@router.put("/notify")
def save_notify(body: NotifyBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if body.whatsapp_consent and not re.fullmatch(r"\+?\d{10,15}", body.whatsapp.replace(" ", "")):
        raise HTTPException(400, "enter the WhatsApp number with country code, e.g. +919876543210")
    p = ensure_profile(db, user)
    p.notify = {"email": body.email or user.email, "whatsapp": body.whatsapp, "email_consent": body.email_consent,
                "whatsapp_consent": body.whatsapp_consent, "consent_at": datetime.utcnow().isoformat() + "Z"}
    u = db.get(User, user.id)
    u.onboarding_step = max(u.onboarding_step, 5)
    return {"ok": True}


class StepBody(BaseModel):
    step: int


@router.put("/step")
def set_step(body: StepBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    u = db.get(User, user.id)
    u.onboarding_step = max(u.onboarding_step, body.step)
    return {"onboarding_step": u.onboarding_step}


class SettingsBody(BaseModel):
    approval_mode: str | None = None


@router.put("/settings")
def set_settings(body: SettingsBody, user: User = Depends(current_user), db: Session = Depends(get_db)):
    u = db.get(User, user.id)
    if body.approval_mode in ("auto", "approve_each"):
        u.approval_mode = body.approval_mode
    return {"approval_mode": u.approval_mode}


@router.post("/delete-my-data")
def delete_my_data(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """DPDP erasure: removes resume files, profile, answers, recordings, applications, notifications."""
    from .db import AnswerMemory, Recording, Application, Notification, RunLog, Subscription, Payment
    for r in db.query(Resume).filter_by(user_id=user.id):
        try:
            Path(r.path).unlink(missing_ok=True)
        except Exception:
            pass
        db.delete(r)
    app_ids = [a.id for a in db.query(Application).filter_by(user_id=user.id)]
    for a in db.query(Application).filter_by(user_id=user.id):
        if a.proof_path:
            Path(a.proof_path).unlink(missing_ok=True)
    if app_ids:
        db.query(RunLog).filter(RunLog.application_id.in_(app_ids)).delete(synchronize_session=False)
    from .db import Device, PairCode
    for model in (Profile, AnswerMemory, Recording, Application, Notification, Subscription, Payment, Device, PairCode):
        db.query(model).filter_by(user_id=user.id).delete()
    from .config import ROOT
    for f in (ROOT / "data" / "vault").glob(f"u{user.id}_*.json"):
        f.unlink(missing_ok=True)
    u = db.get(User, user.id)
    u.onboarding_step = 0
    u.agent_enabled = False
    u.gmail_connected = False
    u.gmail_refresh_token = ""
    return {"ok": True, "deleted": True}
