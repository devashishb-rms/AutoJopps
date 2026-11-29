/*
 * IIMJobs adapter (www.iimjobs.com). Calibrated 28 Nov 2026 against the MUI-based site.
 *  discover: /search/<kw>-jobs-<loc>  -> cards `.joblist-card-v2` (an <a> wrapping the card). Primary source: React fiber prop
 *            `jobData` (id, title, companyData.companyName, min/max, minSal/maxSal/hideSal, locations[], tags[], applied, applyUrl,
 *            workFromHome, createdTime, jobDetailUrl). DOM fallback: data-testid job_title, job_experience, job_salary, job_location,
 *            date_posted, job_tag_N; job id = trailing digits of /j/<slug>-<id>. Pagination: "Next" button (not used; 50 cards/page).
 *  apply:    /j/<slug>-<id> -> h1 title, "<title> - <company> | iimjobs.com", "Apply" button (two copies: header + sticky).
 *            IMPORTANT: Apply is ONE CLICK and immediate: no review step; the site redirects to /job/applied?ref=jd&jobId=<id>
 *            ("Your application has been submitted successfully!") and the button becomes a disabled "Applied". The applied page
 *            opens a profile drawer (seen: "Sync with LinkedIn" / Not Now; 2-step salary-breakdown survey / Finish this later).
 *            Signed out, Apply opens a "Login to your account" modal (OTP / Google / Apple) and the click is REPLAYED after login,
 *            so we never click Apply while signed out: sign-in hand-off first, approval (if enabled) before the click.
 *            Signed-in markers: header [data-testid="notification_icon"] / "chat_icon"; signed-out: a "Register" button.
 */
(function () {
  "use strict";
  const A = globalThis.AJ;
  const PORTAL = "iimjobs";

  const jobIdFromUrl = (url) => { const m = /\/j\/[^/?#]*?-(\d{4,})(?:[/?#]|$)/.exec(url || ""); return m ? m[1] : null; };
  const tid = (root, name) => root.querySelector(`[data-testid="${name}"]`);
  const loginModal = () => !!A.byText("h1, h2, h3, h4, p, div", /login to your account|welcome back/i) && !!A.q("input[placeholder*='Email' i], input[placeholder*='Mobile' i]");
  const signedIn = () => !!A.q('header [data-testid="notification_icon"], header [data-testid="chat_icon"]') || (!A.byText("header a, header button", /^register$/i) && !loginModal());
  const appliedPage = () => /\/job\/applied/.test(location.pathname) || /application has been submitted successfully/i.test(A.pageText().slice(0, 3000));
  // document.title is "<job title> - <company> | iimjobs.com"; job titles themselves contain " - ", so take the last segment.
  const companyFromTitle = () => { const t = (document.title || "").split("|")[0]; const i = t.lastIndexOf(" - "); return i > 0 ? t.slice(i + 3).trim() : ""; };

  /** The cards are React components; the nearest fiber with a `jobData` prop carries the full job record
   *  (companyData.companyName, min/max exp, minSal/maxSal, locations, tags, applied, applyUrl for external applies). */
  function reactJobData(el) {
    try {
      let f = null;
      for (const k of Object.keys(el)) if (k.startsWith("__reactFiber")) { f = el[k]; break; }
      for (let d = 0; f && d < 12; d++, f = f.return) {
        const p = f.memoizedProps;
        if (p && p.jobData && typeof p.jobData === "object") return p.jobData;
      }
    } catch { /* ignore */ }
    return null;
  }

  async function discover(ctx) {
    await A.waitFor(() => A.q(".joblist-card-v2"), { timeout: 25000 }).catch(() => null);
    await A.sleep(800);
    const jobs = [];
    const seen = new Set();
    for (const card of A.qa(".joblist-card-v2")) {
      const a = card.closest("a[href*='/j/']") || card.querySelector("a[href*='/j/']");
      const j = reactJobData(a || card);
      let url = a ? A.absUrl(a.getAttribute("href")).split("?")[0] : "";
      if (j && j.jobDetailUrl) url = j.jobDetailUrl;
      const external_id = (j && j.id && String(j.id)) || jobIdFromUrl(url);
      if (!external_id || seen.has(external_id)) continue;
      seen.add(external_id);
      if (j) {
        if (j.applied) continue;   // already applied under this account
        const locs = (j.locations || j.location || []).map((l) => l.name).filter(Boolean);
        jobs.push({
          external_id, url,
          title: j.title || A.text(tid(card, "job_title")),
          company: (j.companyData && j.companyData.companyName) || (j.confidential ? "Confidential" : "") || "",
          location: locs.join(", ") || A.text(tid(card, "job_location")),
          exp: (j.min != null && j.max != null) ? `${j.min}-${j.max} yrs` : A.text(tid(card, "job_experience")),
          salary: (!j.hideSal && j.maxSal) ? `${j.minSal}-${j.maxSal} LPA` : A.text(tid(card, "job_salary")),
          posted: j.createdTime ? new Date(Number(j.createdTime)).toISOString() : A.text(tid(card, "date_posted")),
          skills: (j.tags || []).map((t) => t.name).filter(Boolean),
          work_mode: j.workFromHome ? "remote" : "",
          snippet: j.jobdesignation || "",
          apply_kind: j.applyUrl ? "external" : "quickApply"
        });
        continue;
      }
      // DOM fallback (markers calibrated 28 Nov 2026)
      jobs.push({
        external_id, url,
        title: A.text(tid(card, "job_title")).replace(/\s*Save Job\s*$/i, "").trim(), company: "",
        location: A.text(tid(card, "job_location")), exp: A.text(tid(card, "job_experience")), salary: A.text(tid(card, "job_salary")),
        posted: A.text(tid(card, "date_posted")), skills: A.qa("[data-testid^='job_tag_']", card).map((e) => A.text(e)).filter(Boolean),
        snippet: "", apply_kind: "quickApply"
      });
    }
    if (!jobs.length) ctx.log("iimjobs: no job cards recognised", "warn");
    return jobs;
  }

  function applyButtons() {
    return A.qa("button").filter((b) => /^apply(\s+now)?$/i.test(A.text(b)) && A.visible(b));
  }
  const appliedSeen = () => A.qa("button").some((b) => /^applied$/i.test(A.text(b)) && (b.disabled || b.getAttribute("aria-disabled") === "true"))
    || /you have already applied|application has been submitted/i.test(A.pageText().slice(0, 3000));

  async function apply(ctx, task) {
    if (appliedPage()) {
      await dismissDrawer();
      return { state: "submitted", note: "IIMJobs: application submitted", external_ref: new URLSearchParams(location.search).get("jobId") || jobIdFromUrl(task.job.url) || "" };
    }
    await A.waitFor(() => A.q("h1"), { timeout: 20000 }).catch(() => null);
    await A.sleep(600);
    ctx.loginState(PORTAL, signedIn());
    if (appliedSeen()) return { state: "skipped", note: "already applied on IIMJobs" };

    // 1. Sign-in first: a click on Apply while signed out is replayed by the site right after login.
    if (!signedIn()) {
      await ctx.event("needs_human", { hitl: { kind: "login", hint: "Sign in to IIMJobs in this tab (OTP or Google). AutoJopps never types passwords or OTPs and will not press Apply until you are signed in." }, note: "login required" });
      await ctx.askHuman({ kind: "login", question: "Please sign in to IIMJobs (top-right Login / Register)", hint: "Sign in in this tab, then press Continue.", until: signedIn });
      ctx.loginState(PORTAL, true);
      await ctx.event("submitting", { note: "signed in" });
      if (loginModal()) return { state: "navigating" };
      await A.sleep(1000);
      if (appliedSeen()) return { state: "skipped", note: "already applied on IIMJobs" };
    }
    const btns = applyButtons();
    if (!btns.length) {
      await ctx.event("needs_human", { hitl: { kind: "blocked", hint: "Could not find the Apply button. Apply by hand or skip." }, note: "apply button not found", screenshot: true });
      await ctx.askHuman({ kind: "approve", question: "I could not find the Apply button on this IIMJobs page.", hint: "If you applied by hand press Approve, otherwise Skip." });
      return { state: "submitted", note: "user confirmed manual submission" };
    }
    // 2. Approval BEFORE the click: on IIMJobs the click is the submission.
    if (task.approval_mode === "approve_each") {
      await ctx.event("awaiting_approval", { hitl: { kind: "approve", hint: "On IIMJobs, Apply submits immediately. Approve to apply." }, note: "awaiting approval", screenshot: true });
      await ctx.askHuman({ kind: "approve", question: `Apply to ${task.job.title} at ${task.job.company || companyFromTitle()}? On IIMJobs this submits immediately.`, hint: "Approve applies with your IIMJobs profile; Skip moves on." });
      await ctx.event("submitting", { note: "approved by user" });
    }
    await ctx.event("submitting", { note: "clicking Apply (one-click submit)" });
    ctx.panel.avoid(btns[0]);
    await A.click(btns[0]);
    await A.sleep(1500);
    if (A.looksLikeCaptcha()) {
      await ctx.event("needs_human", { hitl: { kind: "captcha", hint: "Solve the check in this tab." }, note: "captcha" });
      await ctx.askHuman({ kind: "captcha", question: "IIMJobs is asking for a human check.", hint: "Complete it, then press Continue.", until: () => !A.looksLikeCaptcha() });
    }
    // Rare: a dialog (resume choice / recruiter questions) instead of the immediate redirect.
    const dlg = A.q("[role=dialog] form, .MuiDialog-paper form");
    if (dlg && !appliedPage() && !appliedSeen()) {
      const fields = A.collectFields(dlg).filter((f) => f.type !== "file");
      const m = fields.length ? await ctx.assist("map-fields", { url: location.href, fields: A.fieldsForServer(fields) }) : null;
      for (const f of fields) {
        const v = m && m.values && m.values[f.key];
        if (v != null && v !== "") { await A.fillField(f, v); continue; }
        if (f.required && f.label) { const r = await ctx.resolveQuestion({ question: f.label, options: f.options, field_type: f.type }); if (r && r.answer) await A.fillField(f, r.answer); }
      }
      const sub = A.byText("button", /^(apply|submit|apply now|confirm|send)$/i, dlg);
      if (sub) { ctx.panel.avoid(sub); await A.click(sub); await A.sleep(2000); }
    }
    // The site navigates to /job/applied; the content script re-enters on that page (first branch above).
    try { await A.waitFor(() => appliedPage() || appliedSeen(), { timeout: 15000 }); } catch { /* unsure */ }
    if (appliedPage() || appliedSeen()) { await dismissDrawer(); return { state: "submitted", note: "IIMJobs: application submitted", external_ref: jobIdFromUrl(task.job.url) || "" }; }
    await ctx.event("needs_human", { hitl: { kind: "approve", hint: "Confirm this was submitted" }, note: "no confirmation seen", screenshot: true });
    await ctx.askHuman({ kind: "approve", question: "Was the application submitted on IIMJobs?", hint: "Approve if yes, otherwise Skip.", until: () => appliedPage() || appliedSeen() });
    return { state: "submitted", note: "submission confirmed by user" };
  }

  /** The post-apply page opens a profile drawer ("Sync with LinkedIn" -> Not Now; salary-breakdown survey -> Finish this later);
   *  decline it so the tab stays clean. Profile questions are the user's to answer, not ours. */
  async function dismissDrawer() {
    try {
      await A.sleep(800);
      const b = A.byText("button", /^(not now|finish this later|skip|maybe later)$/i) || A.q(".MuiDrawer-paper button[aria-label='Close'], .MuiDrawer-paper button[aria-label='close']");
      if (b) { await A.click(b); await A.sleep(400); }
    } catch { /* ignore */ }
  }

  A.adapters.iimjobs = { discover, apply };
})();
