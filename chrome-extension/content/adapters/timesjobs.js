/*
 * TimesJobs adapter (www.timesjobs.com) — best effort.
 *  discover: /candidate/job-search.html?...  (li.job-bx cards)
 *  apply:    job detail page -> "Apply" button -> success text, with human hand-off for login / anything odd.
 */
(function () {
  "use strict";
  const A = globalThis.AJ;
  const PORTAL = "timesjobs";

  async function discover(ctx) {
    await A.waitFor(() => A.q("li.job-bx, .job-bx, [class*='job-bx']"), { timeout: 20000 }).catch(() => null);
    await A.sleep(500);
    const jobs = [];
    const seen = new Set();
    for (const card of A.qa("li.job-bx, .job-bx, [class*='job-bx']")) {
      const a = card.querySelector("h2 a, h3 a, a[href*='job-detail']");
      if (!a) continue;
      const url = A.absUrl(a.getAttribute("href"));
      const m = /-(\d{5,})(?:\?|$)/.exec(url) || /jobId=(\d+)/.exec(url);
      const external_id = m ? m[1] : url;
      if (seen.has(external_id)) continue;
      seen.add(external_id);
      const dtl = Array.from(card.querySelectorAll("ul.top-jd-dtl li, .top-jd-dtl li")).map((li) => A.text(li));
      jobs.push({
        external_id, url, title: A.text(a) || a.getAttribute("title") || "",
        company: A.text(card.querySelector("h3.joblist-comp-name, .joblist-comp-name, .comp-name")).replace(/\(more jobs\)/i, "").trim(),
        location: A.text(card.querySelector(".srp-loc, [class*='loc']")) || (dtl.find((t) => /location/i.test(t)) || "").replace(/location/i, "").trim(),
        exp: (dtl.find((t) => /yrs|years/i.test(t)) || "").replace(/card_travel/i, "").trim(),
        posted: A.text(card.querySelector(".sim-posted span, .sim-posted")),
        snippet: A.text(card.querySelector(".list-job-dtl li, .job-description__")).slice(0, 500),
        skills: A.text(card.querySelector(".srp-skills, .srp-keyskills")).split(/\s*,\s*/).filter(Boolean),
        apply_kind: "unknown"
      });
    }
    if (!jobs.length) ctx.log("timesjobs: no job cards recognised", "warn");
    return jobs;
  }

  const successSeen = () => /applied successfully|successfully applied|application (sent|submitted)|you have already applied/i.test(A.pageText().slice(0, 6000))
    || !!A.byText("button, a, span", /^applied$/i);

  async function apply(ctx, task) {
    ctx.loginState(PORTAL, !/login\.html/.test(location.pathname) && !!A.q("a[href*='logout'], [class*='user-name'], a[href*='/candidate/my-timesjobs']"));
    if (A.looksLikeLogin()) {
      await ctx.event("needs_human", { hitl: { kind: "login", hint: "Sign in to TimesJobs in this tab; AutoJopps never types passwords." }, note: "login required" });
      await ctx.askHuman({ kind: "login", question: "Please sign in to TimesJobs", hint: "Sign in in this tab, then press Continue.", until: () => !A.looksLikeLogin() });
      await ctx.event("submitting", { note: "signed in" });
      if (/login\.html/.test(location.pathname)) { location.assign(task.job.url); return { state: "navigating" }; }
    }
    if (successSeen() && A.byText("button, a, span", /^applied$/i)) return { state: "skipped", note: "already applied on TimesJobs" };
    let btn;
    try {
      btn = await A.waitFor(() => A.q("#applyBtn, #apply-btn, [id*='apply' i] button, a[id*='apply' i]") || A.clickableByText(/^(apply|apply now|apply to this job)$/i), { timeout: 15000 });
    } catch {
      await ctx.event("needs_human", { hitl: { kind: "blocked", hint: "Could not find the Apply button. Apply by hand or skip." }, note: "apply button not found" });
      await ctx.askHuman({ kind: "approve", question: "I could not find the Apply button on this page.", hint: "If you applied by hand press Approve, otherwise Skip." });
      return { state: "submitted", note: "user confirmed manual submission" };
    }
    if (/company|website/i.test(A.text(btn))) {
      const mode = task.external_sites || "ask";
      if (mode === "skip") return { state: "skipped", note: "applies on company site (skipped by setting)" };
      await ctx.event("needs_human", { hitl: { kind: "external", question: "This job applies on the company's website." }, note: "external site" });
      await ctx.askHuman({ kind: "external", question: "This job applies on the company's website. Open it?", hint: "Continue opens it; finish there and press Continue again, or Skip." });
      await A.click(btn);
      await ctx.askHuman({ kind: "external", question: "Did you submit the application on the company site?", hint: "Press Continue once submitted, or Skip." });
      return { state: "submitted", note: "user confirmed submission on the company site", screenshot: false };
    }
    await ctx.event("submitting", { note: "clicking Apply" });
    ctx.panel.avoid(btn);
    await A.click(btn);
    await A.sleep(2000);
    if (A.looksLikeLogin()) {
      await ctx.event("needs_human", { hitl: { kind: "login", hint: "Sign in to TimesJobs in this tab." }, note: "login required" });
      await ctx.askHuman({ kind: "login", question: "Please sign in to TimesJobs", hint: "Then press Continue.", until: () => !A.looksLikeLogin() });
      await ctx.event("submitting", { note: "signed in" });
      return { state: "navigating" };
    }
    // A small questionnaire may appear; fill what we can, then hand over if anything is required.
    const fields = A.collectFields(document).filter((f) => f.type !== "file");
    if (fields.length && fields.length < 15) {
      const m = await ctx.assist("map-fields", { url: location.href, fields: A.fieldsForServer(fields) });
      for (const f of fields) {
        const v = m && m.values && m.values[f.key];
        if (v != null && v !== "") await A.fillField(f, v);
      }
      const sub = A.byText("button, input[type=submit]", /submit|apply|continue/i);
      if (sub) await A.click(sub);
    }
    try { await A.waitFor(successSeen, { timeout: 15000 }); } catch { /* unsure */ }
    if (successSeen()) return { state: "submitted", note: "TimesJobs confirmed" };
    await ctx.event("needs_human", { hitl: { kind: "approve", hint: "Confirm this was submitted" }, note: "no confirmation seen", screenshot: true });
    await ctx.askHuman({ kind: "approve", question: "Was the application submitted?", hint: "Confirm this was submitted (Approve) or Skip.", until: successSeen });
    return { state: "submitted", note: "submission confirmed by user" };
  }

  A.adapters.timesjobs = { discover, apply };
})();
