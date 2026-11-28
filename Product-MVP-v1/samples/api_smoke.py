"""Drives the MVP-v1 flow through the HTTP API: sign in, resume, targets, alerts, 7-day Premium trial, pair a (simulated) extension,
run discovery + one application against the built-in JobHub portal using the same endpoints the extension uses."""
import time, httpx
B = "http://localhost:8000"
c = httpx.Client(base_url=B, timeout=60)
print("login", c.post("/api/auth/demo", json={"email": "smoke@example.com", "name": "Smoke"}).status_code)
print("resume", c.post("/api/profile/resume", files={"file": ("r.txt", open("samples/sample_resume.txt", "rb"), "text/plain")}).json()["parser"])
c.put("/api/profile/form", json={"data": {"phone": "+919810000000", "total_experience_years": 18, "current_ctc_lpa": 60, "notice_period_days": 30}})
c.put("/api/profile/preferences", json={"preferences": {"designations": ["CTO", "Platform Architect"], "experience_years": 18, "salary_min_lpa": 40, "locations": ["New Delhi", "Remote"], "work_modes": ["remote", "hybrid"], "skills": ["python", "aws", "kubernetes", "architecture", "leadership", "postgres"]}})
c.put("/api/profile/target-jds", json={"target_jds": [{"text": "python aws kubernetes microservices leadership architecture fintech", "title": "CTO"}]})
c.put("/api/profile/notify", json={"email": "smoke@example.com", "email_consent": True})
print("plan", c.post("/api/billing/start-trial").json(), "status", {k: v for k, v in c.get("/api/billing/status").json().items() if k in ("remaining_today", "remaining_month", "trial_used")})
c.put("/api/ext/settings", json={"portals": {"naukri": False, "indeed": False, "jobhub": True}})
code = c.post("/api/ext/pair-code").json()["code"]
e = httpx.Client(base_url=B, timeout=60)
e.headers["Authorization"] = "Bearer " + e.post("/api/ext/pair", json={"code": code, "extension_id": "smoke", "version": "0.1.0"}).json()["device_token"]
c.post("/api/agent/toggle", json={"enabled": True})
t = e.get("/api/ext/next").json(); assert t["kind"] == "discover", t
jobs = httpx.get(B + "/portal/api/jobs").json()["jobs"]
print("jobs", e.post("/api/ext/jobs", json={"portal": "jobhub", "jobs": [{"external_id": j["external_id"], "url": B + j["url"], "title": j["title"], "company": j["company"], "location": j["location"], "work_mode": j["work_mode"], "exp": f"{j['min_exp']}-{j['max_exp']} Yrs", "apply_kind": "quick", "snippet": j["description"], "skills": j["skills"]} for j in jobs]}).json())
t = e.get("/api/ext/next").json(); assert t["kind"] == "apply", t; aid = t["application_id"]; print("apply task", t["job"]["title"])
e.post(f"/api/ext/apps/{aid}/event", json={"state": "preparing", "log": ["opened job page"]})
e.post(f"/api/ext/apps/{aid}/event", json={"state": "needs_human", "hitl": {"kind": "otp", "hint": "Enter the OTP"}})
print("answer", e.post("/api/ext/assist/answer", json={"application_id": aid, "question": "What is your notice period?", "options": ["15 days", "30 days", "60 days"]}).json())
print("map", e.post("/api/ext/assist/map-fields", json={"application_id": aid, "fields": [{"key": "a", "label": "Full name", "type": "text"}, {"key": "b", "label": "Expected CTC", "type": "select", "options": ["20-40 LPA", "40-80 LPA"]}, {"key": "c", "label": "Resume", "type": "file"}]}).json())
print("submitted", e.post(f"/api/ext/apps/{aid}/event", json={"state": "submitted", "external_ref": "APP-SMOKE", "log": ["confirmation seen"]}).json())
print("status", {k: v for k, v in c.get("/api/agent/status").json().items() if k in ("used_today", "extension")})
print("funnel", c.get("/api/applications").json()["funnel"])
print("notifications", [(n["channel"], n["kind"]) for n in c.get("/api/notifications").json()[:3]])
print("OK")
