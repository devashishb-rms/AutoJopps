"""E2E: real Chrome + the unpacked AutoJopps extension (../../chrome-extension or EXT_DIR) against the backend on :8000, JobHub flow. A script plays the human."""
import os, time, sys, re, json, httpx, tempfile
from playwright.sync_api import sync_playwright

B = "http://localhost:8000"
S = tempfile.mkdtemp(prefix="aj-ext-")
EXT = os.path.abspath(os.environ.get('EXT_DIR', os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'extension')))
EMAIL = os.environ.get("EMAIL", f"e2e-{int(time.time())}@example.com")   # fresh user per run, so discovery starts clean

c = httpx.Client(base_url=B, timeout=60)
print("login", c.post("/api/auth/demo", json={"email": EMAIL, "name": "E2E User"}).status_code)
print("resume", c.post("/api/profile/resume", files={"file": ("r.txt", open("/home/claude/aj/product/samples/sample_resume.txt", "rb"), "text/plain")}).json()["parser"])
c.put("/api/profile/form", json={"data": {"name": "E2E User", "phone": "+919810000000", "total_experience_years": 18, "current_ctc_lpa": 60, "notice_period_days": 30}})
c.put("/api/profile/preferences", json={"preferences": {"designations": ["CTO", "Platform Architect"], "experience_years": 18, "salary_min_lpa": 40, "locations": ["New Delhi", "Remote"], "work_modes": ["remote", "hybrid"], "skills": ["python", "aws", "kubernetes", "architecture", "leadership", "postgres"]}})
c.put("/api/profile/target-jds", json={"target_jds": [{"text": "python aws kubernetes microservices leadership architecture fintech", "title": "CTO"}]})
c.put("/api/profile/notify", json={"email": EMAIL, "email_consent": True})
print("trial", c.post("/api/billing/start-trial").json())
c.put("/api/ext/settings", json={"portals": {"naukri": False, "indeed": False, "timesjobs": False, "jobhub": True}, "pace_seconds": 45})
c.post("/api/agent/toggle", json={"enabled": True})
import os
print("approval", c.put("/api/profile/settings", json={"approval_mode": os.environ.get("APPROVAL", "auto")}).json())
if os.environ.get("PRESEED", "1") == "1":
    # Playwright loses track of tabs after the extension closes its discover tab, so seed discovery through the API
    # (the extension's own discover path is verified separately).
    code0 = c.post("/api/ext/pair-code").json()["code"]
    e = httpx.Client(base_url=B, timeout=60)
    e.headers["Authorization"] = "Bearer " + e.post("/api/ext/pair", json={"code": code0, "extension_id": "seed", "version": "0.1.0"}).json()["device_token"]
    t = e.get("/api/ext/next").json(); assert t["kind"] == "discover", t
    jobs = httpx.get(B + "/portal/api/jobs").json()["jobs"]
    print("seeded", e.post("/api/ext/jobs", json={"portal": "jobhub", "jobs": [{"external_id": j["external_id"], "url": B + j["url"], "title": j["title"], "company": j["company"], "location": j["location"], "work_mode": j["work_mode"], "exp": f"{j['min_exp']}-{j['max_exp']} Yrs", "apply_kind": "quick", "snippet": j["description"], "skills": j["skills"]} for j in jobs]}).json())
code = c.post("/api/ext/pair-code").json()["code"]
print("pair code", code)

with sync_playwright() as pw:
    ctx = pw.chromium.launch_persistent_context(S + "/profile", headless=True, channel="chrome",
        args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--headless=new"], viewport={"width": 1280, "height": 900})
    # find the service worker to get the extension id
    sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=15000)
    ext_id = sw.url.split("/")[2]
    print("extension id", ext_id)
    sw.on("console", lambda m: print("  [sw]", m.text))
    pop = ctx.new_page()
    pop.on("console", lambda m: print("  [popup]", m.type, m.text) if m.type in ("error", "warning") else None)
    pop.goto(f"chrome-extension://{ext_id}/popup/popup.html")
    pop.fill("#apiBase", B)
    pop.fill("#code", code)
    pop.click("#pairBtn")
    pop.wait_for_selector("#main:not(.hidden)", timeout=15000)
    print("paired; popup shows", pop.inner_text("#statusText"))
    pop.click("#startBtn")
    time.sleep(1)
    print("status after start:", pop.inner_text("#statusText"))

    def apps():
        return c.get("/api/applications").json()

    def portal_page():
        for p in ctx.pages:
            if "/portal/" in p.url:
                return p
        return None

    # Headless Chrome sometimes hides tabs the extension opened from Playwright. Fall back to driving them through the
    # service worker (chrome.tabs + chrome.scripting), which is what a human would do in that tab.
    def sw_tabs():
        try:
            return sw.evaluate("chrome.tabs.query({}).then(ts => ts.map(t => ({id: t.id, url: t.url})))")
        except Exception:
            return []

    def sw_run(tab_id, js):
        return sw.evaluate("""([id, code]) => chrome.scripting.executeScript({target: {tabId: id}, world: 'MAIN', func: (c) => { try { return (0, eval)(c); } catch (e) { return 'ERR ' + e; } }, args: [code]}).then(r => r && r[0] && r[0].result)""", [tab_id, js])

    def human_via_sw():
        for t in sw_tabs():
            u = t["url"] or ""
            if "/portal/login" in u:
                time.sleep(1.5)
                r = sw_run(t["id"], f"(() => {{ const e = document.querySelector('#email'); if (!e) return 'no-form'; e.value = {json.dumps(EMAIL)}; document.querySelector('#password').value = 'demo'; document.querySelector('#login-btn').click(); return 'ok'; }})()")
                print("  human (via sw): signed in ->", r); return True
            if "/portal/otp" in u:
                time.sleep(1.5)
                otp = httpx.get(B + "/portal/_demo/last-otp", params={"email": EMAIL}).json()["otp"]
                r = sw_run(t["id"], f"(() => {{ const e = document.querySelector('#otp'); if (!e) return 'no-form'; e.value = '{otp}'; document.querySelector('#otp-btn').click(); return 'ok'; }})()")
                print("  human (via sw): otp ->", r); return True
            if "/portal/check" in u:
                time.sleep(1.5)
                r = sw_run(t["id"], "(() => { const w = document.querySelector('#captcha-word'); if (!w || document.querySelector('#app-ref')) return 'no-captcha'; document.querySelector('#captcha').value = w.textContent.trim(); document.querySelector('#check-btn').click(); return 'ok'; })()")
                print("  human (via sw): captcha ->", r); return True
            if "/portal/" in u:
                r = sw_run(t["id"], """(() => { const h = document.querySelector('div[data-autojopps]'); if (!h) return null; const r = h.shadowRoot; const q = r.querySelector('.ask:not(.hidden) .q'); if (!q) return null;
                    const inp = r.querySelector('.ask textarea, .ask input'); if (inp) inp.value = 'Yes, I led a team of 40+ engineers; not applicable otherwise.';
                    const b = [...r.querySelectorAll('.ask button')].find(b => /Continue|Approve/.test(b.textContent)); if (!b) return 'no-button'; b.click(); return 'answered: ' + q.textContent.slice(0, 60); })()""")
                if r:
                    print("  human (via sw):", r); return True
        return False

    t0 = time.time()
    done = False
    handled = set()
    last_state = None
    while time.time() - t0 < 150 and not done:
        time.sleep(1.0)
        data = apps()
        items = data.get("items") or data.get("applications") or []
        cur = [a for a in items if a.get("state") not in ("matched", "skipped")]
        if cur:
            a = cur[0]
            if a["state"] != last_state:
                print(f"{time.time()-t0:5.1f}s app {a['id']} state={a['state']} hitl={json.dumps(a.get('hitl') or {})[:80]}")
                last_state = a["state"]
            if a["state"] == "submitted":
                done = True
                print("SUBMITTED ref=", a.get("external_ref"), "has_proof=", a.get("has_proof"))
                break
            if a["state"] == "failed":
                print("FAILED", a)
                break
        pg = portal_page()
        if not pg:
            if cur and cur[0]["state"] in ("needs_human", "awaiting_approval"):
                human_via_sw()
            continue
        if id(pg) not in handled:
            handled.add(id(pg))
            pg.on("console", lambda m: print("  [page]", m.type, m.text) if m.type in ("error",) else None)
        url = pg.url
        try:
            if "/portal/login" in url and pg.locator("#login-btn").count():
                # the human signs in (the extension never types passwords)
                time.sleep(1.5)  # give the extension time to send needs_human first
                pg.fill("#email", EMAIL); pg.fill("#password", "demo"); pg.click("#login-btn")
                print("  human: signed in")
            elif "/portal/otp" in url and pg.locator("#otp").count():
                time.sleep(1.5)
                otp = httpx.get(B + "/portal/_demo/last-otp", params={"email": EMAIL}).json()["otp"]
                # type the OTP in the extension's panel this time, to exercise that path
                panel = pg.locator("div[data-autojopps]")
                if panel.count():
                    ok = pg.evaluate("""(otp) => { const h = document.querySelector('div[data-autojopps]'); if (!h) return false;
                        const r = h.shadowRoot; const inp = r.querySelector('.ask input, .ask textarea'); if (!inp) return false;
                        inp.value = otp; const b = [...r.querySelectorAll('.ask button')].find(b => b.textContent.trim() === 'Continue'); if (!b) return false; b.click(); return true; }""", otp)
                    print("  human: otp via panel ->", ok)
                    if not ok:
                        pg.fill("#otp", otp); pg.click("#otp-btn"); print("  human: otp via page")
                else:
                    pg.fill("#otp", otp); pg.click("#otp-btn"); print("  human: otp via page (no panel)")
            elif "/portal/check" in url and pg.locator("#captcha").count() and not pg.locator("#app-ref").count():
                time.sleep(1.5)
                word = pg.inner_text("#captcha-word").strip()
                # answer directly in the page this time
                pg.fill("#captcha", word); pg.click("#check-btn")
                print("  human: captcha typed in page:", word)
            elif pg.locator("div[data-autojopps]").count():
                # a screening question the assist could not answer? answer it in the panel
                q = pg.evaluate("""() => { const h = document.querySelector('div[data-autojopps]'); const r = h.shadowRoot; const q = r.querySelector('.ask:not(.hidden) .q'); return q ? q.textContent : null; }""")
                if q:
                    ok = pg.evaluate("""(ans) => { const r = document.querySelector('div[data-autojopps]').shadowRoot; const inp = r.querySelector('.ask textarea, .ask input'); if (inp) inp.value = ans;
                        const b = [...r.querySelectorAll('.ask button')].find(b => /Continue|Approve/.test(b.textContent)); if (!b) return false; b.click(); return true; }""", "Yes, I led a team of 40+ engineers; not applicable otherwise.")
                    print("  human: answered panel question:", q[:60], "->", ok)
        except Exception as e:
            print("  (page interaction error)", str(e)[:120])
    print("popup log:")
    pop.reload(); time.sleep(0.5)
    print(pop.inner_text("#log"))
    pop.screenshot(path=S + "/popup.png")
    if portal_page():
        portal_page().screenshot(path=S + "/portal.png")
    ctx.close()
print("E2E done:", done)
sys.exit(0 if done else 1)
