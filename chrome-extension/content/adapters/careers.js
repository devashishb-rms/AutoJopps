/*
 * Careers adapter: Greenhouse (boards.greenhouse.io, job-boards.greenhouse.io), Lever (jobs.lever.co),
 * Workable (apply.workable.com) and a generic label-based fallback for any other career-site form.
 *  - fields are described to /assist/map-fields and filled from its answer
 *  - resume goes into file inputs
 *  - always awaiting_approval before the final submit unless external_sites === "auto"
 */
(function () {
  "use strict";
  const A = globalThis.AJ;

  const vendor = () => /greenhouse\.io$/.test(location.host) ? "greenhouse" : /lever\.co$/.test(location.host) ? "lever" : /workable\.com$/.test(location.host) ? "workable" : "generic";

  /* ------------------------------------------------------------------ discover (board listing pages, best effort) */

  async function discover(ctx) {
    await A.sleep(800);
    const sel = { greenhouse: ".opening a, [data-mapped='true'] a, table a[href*='/jobs/'], a[href*='/jobs/']", lever: ".posting a.posting-title, a.posting-title", workable: "li[data-ui='job'] a, a[data-ui='job-opening']", generic: "a[href*='job']" }[vendor()];
    const jobs = [];
    const seen = new Set();
    for (const a of A.qa(sel)) {
      const url = A.absUrl(a.getAttribute("href"));
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const card = a.closest(".opening, .posting, li, tr") || a;
      const title = A.text(a.querySelector("h5, h4, .posting-title h5") || a);
      if (!title) continue;
      jobs.push({ external_id: url, url, title, company: A.text(A.q("header h1, .company-name, [data-ui='company-name']")) || location.host.split(".")[0],
        location: A.text(card.querySelector(".location, .posting-categories .sort-by-location, [data-ui='job-location']")), apply_kind: "external" });
    }
    if (!jobs.length) ctx.log("careers: nothing recognised as a job listing", "warn");
    return jobs;
  }

  /* ------------------------------------------------------------------ apply */

  const SUCCESS_RE = /thank you for (applying|your application)|application (has been )?(submitted|received|sent)|we('ve| have) received your application|successfully (submitted|applied)|your application was sent/i;
  const successSeen = () => SUCCESS_RE.test(A.pageText().slice(0, 6000)) || /\/(thanks|thank-you|confirmation|success)/i.test(location.pathname);

  function visibleCaptchaChallenge() {
    return A.qv("iframe[src*='recaptcha'][src*='bframe'], iframe[src*='hcaptcha'][src*='challenge'], iframe[src*='challenges.cloudflare'], .g-recaptcha, [data-sitekey]").some((el) => el.getBoundingClientRect().height > 60);
  }

  function formRoot() {
    return A.q("#application-form, #application_form, form#application, form[data-ui='application-form'], form[action*='apply'], form[action*='application']")
      || A.qa("form").filter((f) => A.qa("input, textarea, select", f).filter((c) => A.visible(c) || c.type === "file").length >= 3)[0]
      || null;
  }

  function applyEntry() {
    return A.q("#apply_button, a.postings-btn[href*='/apply'], [data-ui='overview-apply-now'], [data-ui='apply-button'], a[href$='/apply'], a[href*='#app']")
      || A.clickableByText(/^(apply|apply now|apply for this job|apply to this job|i'm interested)$/i);
  }

  function submitButton(form) {
    const root = form || document;
    return A.byText("button, input[type=submit], [role=button]", /^(submit( application| your application)?|send application|apply)$/i, root)
      || A.qv("button[type=submit], input[type=submit]", root).pop()
      || A.byText("button, input[type=submit]", /submit/i, root);
  }

  async function fillForm(ctx, task, form) {
    const fields = A.collectFields(form);
    if (!fields.length) return 0;
    const m = await ctx.assist("map-fields", { url: location.href, fields: A.fieldsForServer(fields) });
    const values = (m && m.values) || {};
    const files = (m && m.files) || {};
    const needs = new Map(((m && m.needs_human) || []).map((n) => [n.key, n]));
    let filled = 0;
    let resumeAttached = false;
    for (const f of fields) {
      if (f.type === "file") {
        const isResume = files[f.key] === "resume" || /resume|cv/i.test(f.label + " " + f.name) || !resumeAttached;
        if (isResume && !resumeAttached && task.resume && task.resume.download_url && !(f.el.files && f.el.files.length)) {
          try { A.attachFile(f.el, await ctx.fetchResume(task.resume.download_url)); resumeAttached = true; filled++; ctx.log("attached resume"); }
          catch (e) { ctx.log("resume attach failed: " + e.message, "warn"); }
        }
        continue;
      }
      const has = f.type === "radio" ? f.els.some((r) => r.checked) : f.type === "checkbox" ? f.el.checked : !!A.norm(f.el.value || f.el.textContent && f.el.isContentEditable && f.el.textContent);
      if (has) continue;
      let v = values[f.key];
      if ((v == null || v === "") && (needs.has(f.key) || f.required)) {
        const n = needs.get(f.key);
        const r = await ctx.resolveQuestion({ question: f.label || f.placeholder || f.name, options: f.options, field_type: f.type, required: !!f.required });
        v = r.answer;
        if (n && !v && f.required) ctx.log(`left required field empty: ${f.label} (${n.reason})`, "warn");
      }
      if (v != null && v !== "" && await A.fillField(f, v)) filled++;
      await A.jitter(150);
    }
    return filled;
  }

  async function apply(ctx, task) {
    if (successSeen()) return { state: "submitted", note: "confirmation page seen" };
    if (A.looksLikeLogin() && vendor() === "generic") {
      await ctx.event("needs_human", { hitl: { kind: "login", hint: "Sign in on this site; AutoJopps never types passwords or creates accounts." }, note: "login required" });
      await ctx.askHuman({ kind: "login", question: "This site wants you to sign in", hint: "Sign in (or Skip if it needs a new account).", until: () => !A.looksLikeLogin() });
      await ctx.event("submitting", { note: "signed in" });
    }

    // External-site policy applies to the whole careers family.
    if ((task.external_sites || "ask") === "skip") return { state: "skipped", note: "external career site (skipped by setting)" };
    if ((task.external_sites || "ask") === "ask" && !ctx.flags.externalOk) {
      await ctx.event("needs_human", { hitl: { kind: "external", question: `Apply on ${location.host}?`, hint: "AutoJopps fills the form and asks before submitting." }, note: "external site" });
      await ctx.askHuman({ kind: "external", question: `Apply on ${location.host}?`, hint: "Press Continue to fill the form; you approve before it is submitted." });
      await ctx.setFlag("externalOk", true);
      await ctx.event("submitting", { note: "external site approved" });
    }

    let form = formRoot();
    if (!form) {
      const entry = applyEntry();
      if (entry) {
        ctx.log("opening the application form");
        await A.click(entry);
        try { form = await A.waitFor(formRoot, { timeout: 10000 }); } catch { /* maybe navigated */ }
        if (!form) return { state: "navigating" };
      }
    }
    if (!form) {
      await ctx.event("needs_human", { hitl: { kind: "blocked", hint: "No application form recognised on this page." }, note: "no form" });
      await ctx.askHuman({ kind: "approve", question: "I could not find an application form here.", hint: "Apply by hand and press Approve to record it, or Skip." });
      return { state: "submitted", note: "user confirmed manual submission" };
    }

    await ctx.event("submitting", { note: `filling ${vendor()} form` });
    const n = await fillForm(ctx, task, form);
    ctx.log(`filled ${n} field(s)`);

    const submit = submitButton(form);
    if (!submit) throw new Error("submit button not found");
    ctx.panel.avoid(submit);
    const auto = (task.external_sites || "ask") === "auto" && task.approval_mode !== "approve_each";
    if (!auto) {
      await ctx.event("awaiting_approval", { hitl: { kind: "approve", hint: "Review the filled form, then approve to submit." }, note: "awaiting approval", screenshot: true });
      await ctx.askHuman({ kind: "approve", question: "Submit this application?", hint: "Check the form in the page (fix anything you like), then press Approve.", until: successSeen });
      await ctx.event("submitting", { note: "approved by user" });
    }
    if (successSeen()) return { state: "submitted", note: "confirmation page seen" };
    await A.click(submit);
    await A.sleep(1500);

    if (visibleCaptchaChallenge()) {
      await ctx.event("needs_human", { hitl: { kind: "captcha", hint: "Solve the CAPTCHA in the page, then press Continue." }, note: "captcha" });
      await ctx.askHuman({ kind: "blocked", question: "A CAPTCHA appeared", hint: "Solve it in the page, then press Continue.", until: () => successSeen() || !visibleCaptchaChallenge() });
      await ctx.event("submitting", { note: "captcha solved" });
    }
    try { await A.waitFor(successSeen, { timeout: 20000 }); } catch { /* unsure */ }
    if (successSeen()) return { state: "submitted", note: "confirmation page seen" };

    const errs = A.qv("[role=alert], .field-error, .error, [class*='error' i][class*='message' i], [aria-invalid='true']").map((e) => A.text(e) || A.labelFor(e)).filter(Boolean);
    if (errs.length) ctx.log("form errors: " + errs.slice(0, 4).join(" | "), "warn");
    await ctx.event("needs_human", { hitl: { kind: "approve", hint: "Confirm this was submitted", question: errs.length ? "The form reported: " + errs.slice(0, 3).join("; ") : undefined }, note: "no confirmation seen", screenshot: true });
    await ctx.askHuman({ kind: "approve", question: "Was the application submitted?", hint: errs.length ? "Fix the highlighted fields and submit by hand, then Approve; or Skip." : "Confirm this was submitted (Approve) or Skip.", until: successSeen });
    return { state: "submitted", note: "submission confirmed by user" };
  }

  A.adapters.careers = { discover, apply };
})();
