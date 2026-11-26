/*
 * JobHub adapter: the built-in test portal served by the backend at http://localhost:8000/portal/*.
 * Flow (every step is a full page navigation, so apply() is re-entrant and decides from the current URL/DOM):
 *   job page  #apply-btn
 *   -> login  #email #password #login-btn      (human: we never type passwords)
 *   -> otp    #otp #otp-btn                    (human: panel input or typed in the page)
 *   -> form   #f_* / labels, input[data-question] screening questions, #continue-btn
 *   -> check  #captcha #check-btn              (human: we never solve CAPTCHAs)
 *   -> confirmation #app-ref
 */
(function () {
  "use strict";
  const A = globalThis.AJ;
  const PORTAL = "jobhub";

  /* ------------------------------------------------------------------ discover */

  async function discover() {
    await A.waitFor(() => A.q("h2 a[href*='/portal/job/']"), { timeout: 10000 }).catch(() => null);
    const jobs = [];
    for (const card of A.qa(".card")) {
      const a = card.querySelector("h2 a[href*='/portal/job/']");
      if (!a) continue;
      const url = A.absUrl(a.getAttribute("href"));
      const external_id = url.split("/").filter(Boolean).pop();
      const meta = A.text(card.querySelector(".muted")).split("·").map((s) => s.trim());
      const skills = Array.from(card.querySelectorAll(".tag")).map((t) => A.text(t)).filter(Boolean);
      jobs.push({
        external_id, url, title: A.text(a),
        company: meta[0] || "", location: meta[1] || "", work_mode: meta[2] || "",
        exp: meta[3] || "", salary: meta[4] || "", apply_kind: "quick", skills,
        snippet: A.text(card).slice(0, 500)
      });
    }
    return jobs;
  }

  /* ------------------------------------------------------------------ page classification */

  function where() {
    const p = location.pathname;
    if (A.q("#app-ref") || A.q("#confirm-title")) return "confirmed";
    if (/wrong password/i.test(A.text(A.q("h1")))) return "login-error";
    if (/^\/portal\/login/.test(p) || A.q("#login-btn")) return "login";
    if (A.q("#otp-error")) return "otp-error";
    if (/^\/portal\/otp/.test(p) || A.q("#otp")) return "otp";
    if (A.q("#check-error")) return "check-error";
    if (/^\/portal\/check/.test(p) || A.q("#captcha")) return "check";
    if (/^\/portal\/job\/[^/]+\/form/.test(p) || A.q("#apply-form")) return "form";
    if (/^\/portal\/job\/[^/]+\/apply/.test(p)) return "apply-405"; // GET on the POST-only apply route after login redirect
    if (/^\/portal\/job\/[^/]+\/?$/.test(p) || A.q("#apply-btn")) return "job";
    if (/^\/portal\/?$/.test(p)) return "home";
    return "unknown";
  }

  function jobIdFromTask(task) {
    const j = task.job || {};
    if (j.external_id) return j.external_id;
    const m = /\/portal\/job\/([^/?#]+)/.exec(j.url || "");
    return m ? m[1] : null;
  }

  function reportLogin(ctx) {
    const hdr = A.text(A.q("header"));
    ctx.loginState(PORTAL, /signed in as/i.test(hdr));
  }

  function go(ctx, url) {
    ctx.log("navigating to " + url);
    location.assign(url);
    return { state: "navigating" };
  }

  /* ------------------------------------------------------------------ steps */

  async function stepJob(ctx) {
    const btn = await A.waitFor(() => A.q("#apply-btn") || A.clickableByText(/^apply( now)?$/i), { timeout: 8000 });
    await ctx.event("preparing", { note: "clicking Apply" });
    ctx.log("clicking Apply now");
    await A.click(btn);
    return { state: "navigating" };
  }

  async function stepLogin(ctx) {
    reportLogin(ctx);
    const hitl = { kind: "login", hint: "Sign in to JobHub in this tab (email + password, then the OTP). AutoJopps never types passwords." };
    await ctx.event("needs_human", { hitl, note: "login required" });
    // Resolves on Continue, or when the page moves on (navigation kills this script, which is fine).
    await ctx.askHuman({ kind: "login", question: "Please sign in to JobHub", hint: hitl.hint,
      until: () => !A.q("#login-btn") && !A.q("#password") });
    if (where() === "login") {
      // User pressed Continue without signing in; ask again (counts as progress, not a failure).
      ctx.log("still on the login page; waiting for sign-in");
      return stepLogin(ctx);
    }
    await ctx.event("submitting", { note: "signed in" });
    return { state: "navigating" };
  }

  async function stepOtp(ctx) {
    const hitl = { kind: "otp", question: "Enter the OTP sent to your phone", hint: "Type it here and press Continue, or type it in the page and press Verify." };
    await ctx.event("needs_human", { hitl, note: "otp required" });
    // No `until` here: submitting the OTP in the page navigates away, which ends this script naturally.
    const r = await ctx.askHuman({ kind: "otp", question: hitl.question, hint: hitl.hint, placeholder: "4-digit OTP" });
    if (r.source === "human" && r.value) {
      const input = A.q("#otp") || A.findField({ label: /otp/i });
      if (!input) return { state: "navigating" };
      await A.typeInto(input, r.value.replace(/\D/g, "").slice(0, 8));
      await ctx.event("submitting", { note: "otp entered by user" });
      const btn = A.q("#otp-btn") || A.clickableByText(/verify|continue|submit/i);
      await A.click(btn);
      return { state: "navigating" };
    }
    return { state: "navigating" };
  }

  async function clickTryAgain(ctx, what) {
    ctx.log(what + "; trying again");
    const link = A.clickableByText(/try again/i);
    if (link) { await A.click(link); return { state: "navigating" }; }
    return go(ctx, location.href);
  }

  /** Values we can fill without asking anyone. */
  function profileValues(task) {
    const p = task.profile || {};
    const prefs = task.preferences || {};
    const t = task.tailored || {};
    const num = (v) => (v == null || v === "" ? "" : String(v).replace(/[^\d.]/g, ""));
    return {
      name: p.name || p.full_name || "",
      email: p.email || "",
      phone: p.phone || p.mobile || "",
      exp: num(prefs.experience_years || p.total_experience_years || p.experience_years),
      ctc: num(p.current_ctc_lpa || p.current_ctc),
      notice: num(p.notice_period_days || p.notice_period),
      headline: t.headline || p.headline || p.current_designation || "",
      summary: t.summary || p.summary || ""
    };
  }

  // id suffix -> label pattern (labels survive the portal's "chaos" renaming of ids)
  const FORM_FIELDS = [
    ["name", /full name/i], ["email", /^e-?mail/i], ["phone", /mobile|phone/i], ["exp", /total experience/i],
    ["ctc", /current ctc/i], ["notice", /notice period/i], ["headline", /^headline/i], ["summary", /why are you a fit|cover note/i]
  ];

  function formControl(key, labelRe) {
    return A.findField({ label: labelRe }) || A.q(`#f_${key}`) || A.q(`[id^="f_${key}"]`) || A.q(`[name="${key}"]`);
  }

  async function stepForm(ctx, task) {
    reportLogin(ctx);
    await ctx.event("submitting", { note: "filling application form" });
    const form = A.q("#apply-form") || document;
    const vals = profileValues(task);
    const filled = [];
    const blank = [];
    for (const [key, re] of FORM_FIELDS) {
      const el = formControl(key, re);
      if (!el) { ctx.log(`field ${key} not found`, "warn"); continue; }
      if (key === "email" && el.value && !vals.email) continue; // portal pre-fills it
      if (vals[key]) { await A.typeInto(el, vals[key]); filled.push(key); }
      else if (!el.value) blank.push({ key, el });
    }
    ctx.log("filled from profile: " + filled.join(", "));

    // Resume
    const fileInput = formControl("resume", /resume/i) || A.q("input[type=file]", form);
    if (fileInput && task.resume && task.resume.download_url) {
      try {
        const file = await ctx.fetchResume(task.resume.download_url);
        if (!file.filename) file.filename = task.resume.filename || "resume.pdf";
        A.attachFile(fileInput, file);
        ctx.log("attached resume " + file.filename);
      } catch (e) { ctx.log("resume attach failed: " + e.message, "warn"); }
    }

    // Anything still blank among the standard fields: ask the server to map by label, then the human.
    if (blank.length) {
      const fields = blank.map((b, i) => ({ key: "b" + i, label: A.labelFor(b.el), type: A.controlType(b.el), required: !!b.el.required, name: b.el.name, placeholder: b.el.placeholder }));
      const m = await ctx.assist("map-fields", { url: location.href, fields });
      for (let i = 0; i < blank.length; i++) {
        const v = m && m.values && m.values["b" + i];
        if (v != null && v !== "") await A.typeInto(blank[i].el, String(v));
      }
      for (const b of blank) {
        if (b.el.value || !b.el.required) continue;
        const question = A.labelFor(b.el) || b.key;
        const r = await ctx.resolveQuestion({ question, field_type: A.controlType(b.el), required: true });
        if (r.answer) await A.typeInto(b.el, r.answer);
      }
    }

    // Screening questions
    const qs = A.qa("input[data-question], textarea[data-question], select[data-question]", form);
    for (const el of qs) {
      const question = el.getAttribute("data-question") || A.labelFor(el);
      if (el.value) continue;
      const options = el.tagName === "SELECT" ? Array.from(el.options).map((o) => A.text(o)).filter(Boolean) : undefined;
      const r = await ctx.resolveQuestion({ question, options, field_type: A.controlType(el), required: !!el.required || true });
      ctx.log(`Q: ${question.slice(0, 60)} -> ${String(r.answer).slice(0, 40)} (${r.source})`);
      if (el.tagName === "SELECT") A.selectOption(el, r.answer); else await A.typeInto(el, r.answer);
    }

    // Final check: any required control still empty -> ask the human for it rather than submitting a broken form.
    for (const el of A.qa("input[required], textarea[required], select[required]", form)) {
      if (el.type === "file" || el.value) continue;
      const question = A.labelFor(el) || el.name || "Required field";
      const r = await ctx.resolveQuestion({ question, field_type: A.controlType(el), required: true });
      if (r.answer) await A.typeInto(el, r.answer);
    }

    const cont = A.q("#continue-btn") || A.byText("button", /continue|submit|next/i);
    if (!cont) throw new Error("continue button not found on the form");
    ctx.panel.avoid(cont);
    if (task.approval_mode === "approve_each") {
      await ctx.event("awaiting_approval", { hitl: { kind: "approve", hint: "Review the filled form, then approve." }, note: "awaiting approval", screenshot: true });
      await ctx.askHuman({ kind: "approve", question: "Approve this application?", hint: "Review the filled form in the page, then press Approve. Next comes the portal's human check." });
      await ctx.event("submitting", { note: "approved by user" });
    }
    ctx.log("submitting the form");
    await A.click(cont);
    return { state: "navigating" };
  }

  async function stepCheck(ctx) {
    const hitl = { kind: "captcha", question: "Type the word shown in the page", hint: "AutoJopps never solves CAPTCHAs. Type the word here and press Continue, or in the page and press Submit application." };
    await ctx.event("needs_human", { hitl, note: "human check" });
    const btn = A.q("#check-btn");
    if (btn) ctx.panel.avoid(btn);
    const r = await ctx.askHuman({ kind: "captcha", question: hitl.question, hint: hitl.hint, placeholder: "word shown above", until: () => A.q("#app-ref") });
    if (r.source === "page") return stepConfirmed(ctx);
    const input = A.q("#captcha") || A.findField({ label: /word/i });
    if (!input) return { state: "navigating" };
    await A.typeInto(input, r.value);
    await ctx.event("submitting", { note: "human check answered; submitting" });
    await A.click(A.q("#check-btn") || A.clickableByText(/submit application|submit/i));
    return { state: "navigating" };
  }

  async function stepConfirmed(ctx) {
    const ref = A.text(A.q("#app-ref")) || null;
    ctx.log("application submitted" + (ref ? ", ref " + ref : ""));
    ctx.panel.setStatus("Submitted ✓ " + (ref || ""));
    await A.sleep(300); // let the page settle for the screenshot
    return { state: "submitted", external_ref: ref, note: "confirmation page seen" };
  }

  /* ------------------------------------------------------------------ apply (re-entrant) */

  async function apply(ctx, task) {
    await A.sleep(150);
    const w = where();
    ctx.log(`jobhub page: ${w} (${location.pathname})`);
    const jid = jobIdFromTask(task);
    switch (w) {
      case "confirmed": return stepConfirmed(ctx);
      case "job": return stepJob(ctx);
      case "login": return stepLogin(ctx);
      case "login-error": return clickTryAgain(ctx, "wrong password");
      case "otp": return stepOtp(ctx);
      case "otp-error": return clickTryAgain(ctx, "incorrect OTP");
      case "form": return stepForm(ctx, task);
      case "check": return stepCheck(ctx);
      case "check-error": return clickTryAgain(ctx, "human check did not match");
      case "apply-405": return jid ? go(ctx, `/portal/job/${jid}/form`) : go(ctx, task.job.url);
      case "home":
        // Session established but we lost the trail (e.g. after a login retry): start from the job page again.
        return go(ctx, task.job.url);
      default:
        if (A.looksLikeLogin()) return stepLogin(ctx);
        // Unknown page: one more try from the job page; the background's loop detector stops runaway retries.
        ctx.log("unrecognised JobHub page, returning to the job", "warn");
        return go(ctx, task.job.url);
    }
  }

  A.adapters.jobhub = { discover, apply };
})();
