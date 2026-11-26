/*
 * Indeed adapter (in.indeed.com + smartapply.indeed.com).
 *  discover: /jobs?q=..&l=..  ([data-jk] cards)
 *  apply:    /viewjob?jk=..  -> Indeed Apply button -> smartapply.indeed.com multi-step form
 *            (resume, questions, review, "Submit your application") -> "Your application has been submitted".
 * smartapply is a React SPA; steps may change the DOM without navigation, so apply() loops over steps and is
 * also safe to re-enter after a navigation.
 */
(function () {
  "use strict";
  const A = globalThis.AJ;
  const PORTAL = "indeed";

  /* ------------------------------------------------------------------ discover */

  async function discover(ctx) {
    await A.waitFor(() => A.q("[data-jk]"), { timeout: 20000 }).catch(() => null);
    await A.sleep(600);
    const jobs = [];
    const seen = new Set();
    for (const el of A.qa("[data-jk]")) {
      const jk = el.getAttribute("data-jk");
      if (!jk || seen.has(jk)) continue;
      seen.add(jk);
      const card = el.closest("li, .cardOutline, .job_seen_beacon, .result, [data-testid='slider_item']") || el;
      const titleA = card.querySelector("h2 a, a.jcs-JobTitle, a[data-jk]") || (el.tagName === "A" ? el : null);
      const aria = titleA && (titleA.getAttribute("aria-label") || "");
      const title = A.text(card.querySelector("h2 a span[title], h2 span[title]")) || (aria && aria.replace(/^full details of\s*/i, "").trim())
        || (titleA && (titleA.getAttribute("title") || A.text(titleA))) || "";
      const easy = !!(card.querySelector("[data-testid='indeedApply'], .iaLabel, [class*='indeedApply']") || /easily apply/i.test(A.text(card)));
      jobs.push({
        external_id: jk,
        url: "https://in.indeed.com/viewjob?jk=" + encodeURIComponent(jk),
        title,
        company: A.text(card.querySelector("[data-testid='company-name'], .companyName, .company")),
        location: A.text(card.querySelector("[data-testid='text-location'], .companyLocation, .location")),
        salary: A.text(card.querySelector(".salary-snippet-container, [data-testid='attribute_snippet_testid'], .estimated-salary")),
        posted: A.text(card.querySelector("[data-testid='myJobsStateDate'], .date")),
        snippet: A.text(card.querySelector("[data-testid='jobsnippet'], .job-snippet, [class*='jobsnippet']")).slice(0, 500),
        apply_kind: easy ? "easy" : "unknown"
      });
    }
    if (!jobs.length) ctx.log("indeed: no [data-jk] cards found on " + location.pathname, "warn");
    return jobs;
  }

  /* ------------------------------------------------------------------ helpers */

  const SUCCESS_RE = /your application has been submitted|application submitted|you(?:'ve| have) applied/i;
  const onSmartApply = () => location.host === "smartapply.indeed.com";

  function submittedNow() {
    return /post-apply|postapply/i.test(location.href) || SUCCESS_RE.test(A.pageText().slice(0, 5000));
  }

  function heading() {
    return A.text(A.qv("h1, h2, [role=heading]")[0]);
  }

  function continueButton() {
    return A.byText("button, [role=button], a", /^(continue|next|save and continue|continue to next step|review your application|continue applying)$/i)
      || A.q("button[type=submit]:not([aria-label*='Submit'])")
      || A.byText("button", /continue|next/i);
  }
  function submitButton() {
    return A.byText("button, [role=button]", /submit your application|submit application|^submit$/i);
  }

  async function needLogin(ctx) {
    await ctx.event("needs_human", { hitl: { kind: "login", hint: "Sign in to Indeed in this tab; AutoJopps never types passwords." }, note: "login required" });
    await ctx.askHuman({ kind: "login", question: "Please sign in to Indeed", hint: "Sign in in this tab, then press Continue.", until: () => !A.looksLikeLogin() });
    await ctx.event("submitting", { note: "signed in" });
  }

  async function needCaptcha(ctx) {
    await ctx.event("needs_human", { hitl: { kind: "captcha", hint: "Complete the verification in the page, then press Continue." }, note: "captcha" });
    await ctx.askHuman({ kind: "blocked", question: "Indeed is asking for a verification", hint: "Complete it in the page, then press Continue.", until: () => !A.looksLikeCaptcha() });
    await ctx.event("submitting", { note: "verification done" });
  }

  /* ------------------------------------------------------------------ viewjob page */

  async function viewJob(ctx, task) {
    if (A.looksLikeLogin()) await needLogin(ctx);
    if (A.looksLikeCaptcha()) await needCaptcha(ctx);
    let btn;
    try {
      btn = await A.waitFor(() => A.q("#indeedApplyButton") || A.q("[data-testid='viewjob-apply'] button, [data-testid='viewjob-apply'] a, [data-testid='viewjob-apply']")
        || A.clickableByText(/^(apply now|apply on company site|apply)$/i), { timeout: 20000 });
    } catch {
      if (/this job has expired|no longer available/i.test(A.pageText())) return { state: "skipped", note: "job expired" };
      await ctx.event("needs_human", { hitl: { kind: "blocked", hint: "Could not find the Apply button. Apply by hand or skip." }, note: "apply button not found" });
      await ctx.askHuman({ kind: "approve", question: "I could not find the Apply button on this page.", hint: "If you applied by hand press Approve, otherwise Skip." });
      return { state: "submitted", note: "user confirmed manual submission" };
    }
    const label = A.text(btn) || A.norm(btn.getAttribute("aria-label"));
    if (/applied/i.test(label) && !/apply now/i.test(label)) return { state: "skipped", note: "already applied on Indeed" };
    if (/company site/i.test(label)) {
      const mode = task.external_sites || "ask";
      if (mode === "skip") return { state: "skipped", note: "applies on company site (skipped by setting)" };
      if (mode === "ask") {
        await ctx.event("needs_human", { hitl: { kind: "external", question: "This job applies on the company's website. Continue there?" }, note: "external site" });
        await ctx.askHuman({ kind: "external", question: "This job applies on the company's website. Continue there?", hint: "Continue opens the company site; Skip moves on." });
      }
      await ctx.event("submitting", { note: "opening company site" });
      await A.click(btn);
      await A.sleep(1500);
      await ctx.event("needs_human", { hitl: { kind: "external", question: "Finish the application on the company site, then press Continue.", hint: "Greenhouse, Lever and Workable pages are handled by AutoJopps automatically." }, note: "external site opened" });
      await ctx.askHuman({ kind: "external", question: "Did you submit the application on the company site?", hint: "Press Continue once submitted, or Skip." });
      return { state: "submitted", note: "user confirmed submission on the company site", screenshot: false };
    }
    await ctx.event("submitting", { note: "starting Indeed Apply" });
    ctx.panel.avoid(btn);
    await A.click(btn);
    // Indeed Apply loads in the same tab (smartapply.indeed.com) or a new tab; both are followed by the background.
    await A.sleep(2500);
    if (A.looksLikeLogin()) { await needLogin(ctx); return { state: "navigating" }; }
    return { state: "navigating" };
  }

  /* ------------------------------------------------------------------ smartapply steps */

  async function resumeStep(ctx, task) {
    // Prefer an already uploaded / last used resume; otherwise upload ours.
    const pick = A.byText("[role=radio], input[type=radio] + label, label, [data-testid*='resume'] button, [data-testid*='Resume'] *, button, div[role=button]",
      /last resume|previously uploaded|saved resume|indeed resume|use (this|my) resume|\.pdf|\.docx?/i);
    if (pick) {
      await A.click(pick.querySelector("input") || pick);
      ctx.log("selected an existing resume");
      return true;
    }
    const file = A.q("input[type=file]");
    if (file && task.resume && task.resume.download_url) {
      try {
        const f = await ctx.fetchResume(task.resume.download_url);
        A.attachFile(file, f);
        ctx.log("uploaded resume " + f.filename);
        await A.waitFor(() => /uploaded|\.pdf|\.docx?/i.test(A.pageText()), { timeout: 10000 }).catch(() => null);
        return true;
      } catch (e) { ctx.log("resume upload failed: " + e.message, "warn"); }
    }
    return false;
  }

  async function questionsStep(ctx, task) {
    const fields = A.collectFields(document).filter((f) => f.type !== "file" || true);
    if (!fields.length) return false;
    const m = await ctx.assist("map-fields", { url: location.href, fields: A.fieldsForServer(fields) });
    const values = (m && m.values) || {};
    const files = (m && m.files) || {};
    const needs = new Map(((m && m.needs_human) || []).map((n) => [n.key, n]));
    let filledAny = false;
    for (const f of fields) {
      if (f.type === "file") {
        if (files[f.key] === "resume" && task.resume && task.resume.download_url && !(f.el.files && f.el.files.length)) {
          try { A.attachFile(f.el, await ctx.fetchResume(task.resume.download_url)); filledAny = true; } catch (e) { ctx.log("resume attach failed: " + e.message, "warn"); }
        }
        continue;
      }
      const current = f.type === "radio" ? f.els.some((r) => r.checked) : f.type === "checkbox" ? f.el.checked : !!f.el.value;
      if (current && f.type !== "radio") continue;
      let v = values[f.key];
      if ((v == null || v === "") && (needs.has(f.key) || f.required) && !current) {
        const r = await ctx.resolveQuestion({ question: f.label || f.placeholder || f.name, options: f.options, field_type: f.type, required: !!f.required });
        v = r.answer;
      }
      if (v != null && v !== "" && await A.fillField(f, v)) filledAny = true;
    }
    return filledAny;
  }

  async function smartApply(ctx, task) {
    if (A.looksLikeLogin()) await needLogin(ctx);
    if (A.looksLikeCaptcha()) await needCaptcha(ctx);
    const seen = {};
    for (let i = 0; i < 16; i++) {
      await A.waitFor(() => A.qv("button, input, [role=button]").length > 0 || submittedNow(), { timeout: 15000 }).catch(() => null);
      if (submittedNow()) return { state: "submitted", note: "Indeed confirmed submission" };
      if (A.looksLikeLogin()) { await needLogin(ctx); continue; }
      if (A.looksLikeCaptcha()) { await needCaptcha(ctx); continue; }

      const sig = location.pathname + "|" + heading();
      seen[sig] = (seen[sig] || 0) + 1;
      ctx.log(`step: ${heading() || location.pathname}`);
      if (seen[sig] > 3) {
        await ctx.event("needs_human", { hitl: { kind: "question", question: heading() || "This step", hint: "I could not complete this step; please do it in the page and press Continue." }, note: "stuck on step" });
        await ctx.askHuman({ kind: "approve", question: "Please complete this step in the page", hint: heading(), until: () => location.pathname + "|" + heading() !== sig || submittedNow() });
        await ctx.event("submitting", { note: "step completed by user" });
        continue;
      }

      const submit = submitButton();
      if (submit) {
        ctx.panel.avoid(submit);
        if (task.approval_mode === "approve_each") {
          await ctx.event("awaiting_approval", { hitl: { kind: "approve", hint: "Review the application, then approve." }, note: "awaiting approval", screenshot: true });
          await ctx.askHuman({ kind: "approve", question: "Submit this application?", hint: "Review the summary in the page, then press Approve.", until: () => submittedNow() });
          await ctx.event("submitting", { note: "approved by user" });
        }
        if (!submittedNow()) { await ctx.event("submitting", { note: "submitting application" }); await A.click(submit); }
        try { await A.waitFor(submittedNow, { timeout: 20000 }); } catch { /* fallthrough to check below */ }
        if (submittedNow()) return { state: "submitted", note: "Indeed confirmed submission" };
        await ctx.event("needs_human", { hitl: { kind: "approve", hint: "Confirm this was submitted" }, note: "no confirmation seen", screenshot: true });
        await ctx.askHuman({ kind: "approve", question: "Was the application submitted?", hint: "Confirm this was submitted (Approve) or Skip.", until: submittedNow });
        return { state: "submitted", note: "submission confirmed by user" };
      }

      // Step content
      if (/resume|cv/i.test(heading()) || A.q("input[type=file]")) await resumeStep(ctx, task);
      if (A.collectFields(document).some((f) => f.type !== "file")) await questionsStep(ctx, task);

      const cont = continueButton();
      if (!cont) {
        await A.sleep(1500);
        if (submittedNow()) return { state: "submitted", note: "Indeed confirmed submission" };
        if (!continueButton() && !submitButton()) {
          await ctx.event("needs_human", { hitl: { kind: "question", question: heading() || "Unrecognised step", hint: "Please complete this step in the page." }, note: "no continue button" });
          await ctx.askHuman({ kind: "approve", question: "Please complete this step in the page", hint: heading(), until: () => location.pathname + "|" + heading() !== sig || submittedNow() });
        }
        continue;
      }
      ctx.panel.avoid(cont);
      await A.jitter(600);
      await A.click(cont);
      // Wait for the step to change (SPA) or the page to navigate.
      await A.waitFor(() => location.pathname + "|" + heading() !== sig || submittedNow() || A.qv("[role=alert], [class*='error' i]").length, { timeout: 12000 }).catch(() => null);
      const errs = A.qv("[role=alert], [aria-invalid='true'], [class*='error' i][class*='message' i]").map((e) => A.text(e)).filter(Boolean);
      if (errs.length && location.pathname + "|" + heading() === sig) ctx.log("validation: " + errs.slice(0, 3).join(" | "), "warn");
    }
    return { state: "failed", note: "too many steps on Indeed Apply", log: ["gave up after 16 step iterations", location.href] };
  }

  /* ------------------------------------------------------------------ apply entry */

  async function apply(ctx, task) {
    ctx.loginState(PORTAL, !!A.q("[data-gnav-element-name='AccountMenu'], [aria-label*='account' i]"));
    if (submittedNow()) return { state: "submitted", note: "Indeed confirmed submission" };
    if (onSmartApply()) return smartApply(ctx, task);
    return viewJob(ctx, task);
  }

  A.adapters.indeed = { discover, apply };
})();
