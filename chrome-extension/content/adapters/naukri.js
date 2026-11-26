/*
 * Naukri adapter (www.naukri.com).
 *  discover: search result pages (.srp-jobtuple-wrapper cards)
 *  apply:    job page -> Apply / Quick apply / I am interested -> optional chatbot drawer with screening
 *            questions -> success toast or button reading "Applied".
 * Both the classic and the newer "TopTier" (Tailwind) layouts exist, so controls are found by role and
 * text first; class names are only fallbacks. Anything unrecognised ends in a clear needs_human.
 */
(function () {
  "use strict";
  const A = globalThis.AJ;
  const PORTAL = "naukri";

  /* ------------------------------------------------------------------ discover */

  function jobIdFromHref(href) {
    const m = /-(\d{8,})(?:[?#].*)?$/.exec(href || "");
    return m ? m[1] : null;
  }

  /** React fiber walk: Naukri's newer "TopTier" search (Next.js) keeps the full job record in the card's props. */
  function reactJobData(el) {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    let f = key ? el[key] : null;
    for (let i = 0; i < 25 && f; i++) {
      const p = f.memoizedProps;
      if (p && p.jobData && p.jobData.jobId) return p.jobData;
      f = f.return;
    }
    return null;
  }

  const APPLY_KIND = { quickApply: "quick", companyApply: "external" };

  function discoverTopTier() {
    const cards = A.qa("#jobs-list-header div.cursor-pointer, main div.cursor-pointer.rounded-3xl, div.cursor-pointer.rounded-3xl");
    const jobs = []; const seen = new Set();
    for (const card of cards) {
      const j = reactJobData(card);
      if (!j || seen.has(j.jobId)) continue;
      seen.add(j.jobId);
      const ph = Array.isArray(j.placeholders) ? j.placeholders : [];
      const pick = (t) => (ph.find((x) => x && x.type === t) || {}).label || "";
      const loc = pick("location") || "";
      jobs.push({
        external_id: String(j.jobId), url: A.absUrl(j.jdURL || j.staticUrl || ("/job-listings-" + j.jobId)), title: j.title || "",
        company: j.companyName || "", location: loc, work_mode: /remote/i.test(loc) ? "remote" : (/hybrid/i.test(loc) ? "hybrid" : ""),
        exp: pick("experience") || (j.minimumExperience ? `${j.minimumExperience}-${j.maximumExperience} Yrs` : ""),
        salary: pick("salary"), posted: j.createdDate ? new Date(Number(j.createdDate)).toISOString() : "",
        snippet: String(j.jobDescription || "").replace(/<[^>]+>/g, " ").slice(0, 500),
        skills: String(j.tagsAndSkills || "").split(",").map((x) => x.trim()).filter(Boolean),
        apply_kind: APPLY_KIND[j.jobApplyType] || (j.companyApplyJob ? "external" : "unknown")
      });
    }
    return jobs;
  }

  async function discover(ctx) {
    await A.waitFor(() => A.q(".srp-jobtuple-wrapper, [data-job-id], article.jobTuple, .jobTuple, div.cursor-pointer.rounded-3xl"), { timeout: 20000 }).catch(() => null);
    await A.sleep(800); // lazy content
    const top = discoverTopTier();
    if (top.length) { ctx.log(`naukri (TopTier layout): ${top.length} job(s)`); return top; }
    const cards = A.qa(".srp-jobtuple-wrapper, article.jobTuple, .jobTuple, [data-job-id]");
    const jobs = [];
    const seen = new Set();
    for (const card of cards) {
      const a = card.querySelector("a.title, a.title.ellipsis, h2 a, a[href*='job-listings']");
      if (!a) continue;
      const url = A.absUrl(a.getAttribute("href"));
      const external_id = card.getAttribute("data-job-id") || jobIdFromHref(url) || url;
      if (!external_id || seen.has(external_id)) continue;
      seen.add(external_id);
      const skills = Array.from(card.querySelectorAll(".tags-gt li, .tag-li, ul.tags li, .tags li")).map((t) => A.text(t)).filter(Boolean);
      jobs.push({
        external_id, url, title: A.text(a) || a.getAttribute("title") || "",
        company: A.text(card.querySelector(".comp-name, a.comp-name, .companyInfo .subTitle, [class*='comp-name']")),
        location: A.text(card.querySelector(".locWdth, .loc-wrap, .location, [class*='locWdth']")),
        exp: A.text(card.querySelector(".expwdth, .exp-wrap, .experience, [class*='expwdth']")),
        salary: A.text(card.querySelector(".sal-wrap, .salary, [class*='sal-wrap']")),
        posted: A.text(card.querySelector(".job-post-day, .jobTupleFooter .fleft, [class*='job-post-day']")),
        snippet: A.text(card.querySelector(".job-desc, .job-description, [class*='job-desc']")).slice(0, 500),
        skills, apply_kind: "unknown"
      });
    }
    if (!jobs.length) ctx.log("naukri: no job cards recognised on " + location.pathname, "warn");
    return jobs;
  }

  /* ------------------------------------------------------------------ apply helpers */

  const APPLY_RE = /^(apply|quick apply|apply now|i am interested|i'm interested|interested)$/i;
  const APPLIED_RE = /^(applied|already applied)$/i;
  const EXTERNAL_RE = /apply on company (web)?site|company site/i;

  function applyControls() {
    return A.allByText("button, a, [role=button], div[class*='apply'], span[class*='apply']", /apply|interested|applied/i)
      .filter((el) => A.text(el).length < 40);
  }

  /** The label currently shown by a control. TopTier's apply button is a vertical slider that contains BOTH
   *  "Quick apply" and "Applied"; only the span positioned inside the button's box is the real state. */
  function stateLabel(el) {
    const r = el.getBoundingClientRect();
    const leaves = Array.from(el.querySelectorAll("span, div")).filter((x) => x.children.length === 0 && (x.textContent || "").trim());
    const inside = leaves.filter((x) => { const b = x.getBoundingClientRect(); return b.height > 0 && b.top >= r.top - 1 && b.top < r.bottom; });
    const txt = (inside.length ? inside : leaves).map((x) => x.textContent.trim()).join(" ").replace(/\s+/g, " ").trim();
    return txt || A.text(el);
  }

  function findApply() {
    const list = applyControls();
    const lab = (el) => stateLabel(el);
    const external = list.find((el) => EXTERNAL_RE.test(lab(el)));
    const applied = list.find((el) => APPLIED_RE.test(lab(el)) || (el.disabled && /applied/i.test(A.text(el))));
    const apply = list.find((el) => !el.disabled && APPLY_RE.test(lab(el)))
      || A.q("#apply-button, #company-site-button, button.apply-button, .apply-button button, [class*='apply-button']");
    return { apply, external, applied };
  }

  function isLoggedIn() {
    return !!(A.q("[class*='nI-gNb-drawer'], .nI-gNb-drawer__icon, [class*='user-name'], img[alt*='profile' i], a[href*='mnjuser/profile']") && !A.looksLikeLogin());
  }

  /** The chatbot drawer Naukri opens for screening questions (classic: .chatbot_Drawer). */
  function drawer() {
    const d = A.qv("[class*='chatbot_Drawer'], [class*='chatbot_drawer'], [class*='chatBot'], [class*='chatbot'][class*='Container'], [role=dialog][class*='chat']")[0];
    if (d) return d.closest("[class*='Drawer']") || d;
    return null;
  }

  function successSeen(d) {
    const t = (d ? A.text(d) : "") + " " + A.pageText().slice(0, 6000);
    if (/successfully applied|application (has been )?sent|applied successfully|you have applied|thank you for applying/i.test(t)) return true;
    return !!findApply().applied;
  }

  /** TopTier: after a successful quick apply the job view is swapped for "Similar opportunities" and the apply control
   *  disappears; the URL does not change. A reload then shows a disabled "Applied" button. */
  function topTierPostApply() {
    const c = findApply();
    return !c.apply && !c.applied && /similar opportunities/i.test(A.pageText().slice(0, 4000));
  }

  /** Last question text inside the drawer. */
  function lastBotQuestion(d) {
    const msgs = A.qv("[class*='botMsg'], [class*='bot-msg'], [class*='botItem'], li[class*='bot'], .msg[class*='bot']", d);
    if (msgs.length) return A.text(msgs[msgs.length - 1]);
    // fallback: the last text block that is not part of the input area
    const blocks = A.qv("p, div, span", d).filter((el) => !el.querySelector("input, textarea, button, [contenteditable]") && A.text(el).length > 3 && A.text(el).length < 400);
    return blocks.length ? A.text(blocks[blocks.length - 1]) : "";
  }

  function drawerInputs(d) {
    const radios = A.qv("input[type=radio], [role=radio]", d);
    const checks = A.qv("input[type=checkbox], [role=checkbox]", d);
    const chips = A.qv("[class*='chip'], [class*='Chip'], [class*='option'] label, [class*='radio'] label", d).filter((el) => !radios.length && A.text(el).length < 60);
    const select = A.qv("select", d)[0];
    const textbox = A.qv("[contenteditable='true'], textarea, input[type=text], input:not([type]), input[type=number], input[type=tel], input[type=email], [role=textbox]", d)[0];
    const send = A.byText("button, [role=button], div, span", /^(save|send|submit|next|continue|done|ok)$/i, d)
      || A.qv("[class*='sendMsg'], [class*='send'], button[type=submit]", d)[0];
    return { radios, checks, chips, select, textbox, send };
  }

  async function answerDrawer(ctx, d, seenQuestions) {
    const question = lastBotQuestion(d);
    const inp = drawerInputs(d);
    const options = inp.radios.length ? inp.radios.map((r) => A.labelFor(r) || r.value).filter(Boolean)
      : inp.checks.length ? inp.checks.map((c) => A.labelFor(c) || c.value).filter(Boolean)
        : inp.chips.length ? inp.chips.map((c) => A.text(c)).filter(Boolean)
          : inp.select ? Array.from(inp.select.options).map((o) => A.text(o)).filter(Boolean) : undefined;
    if (!question && !options) return false;
    const key = A.normalizeQ(question) + "|" + (options || []).join(",");
    seenQuestions[key] = (seenQuestions[key] || 0) + 1;
    if (seenQuestions[key] > 3) throw Object.assign(new Error("the same chatbot question keeps coming back"), { stuck: true });

    const fieldType = inp.radios.length ? "radio" : inp.checks.length ? "checkbox" : inp.select ? "select" : "text";
    const r = await ctx.resolveQuestion({ question: question || "Choose an option", options, field_type: fieldType, required: true });
    const answer = String(r.answer || "");
    ctx.log(`chatbot: ${question.slice(0, 60)} -> ${answer.slice(0, 40)} (${r.source})`);

    if (inp.radios.length) {
      if (!A.chooseRadio(inp.radios, answer)) {
        const lab = A.byText("label, [class*='radio'] *", new RegExp(answer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), d);
        if (lab) await A.click(lab); else await A.click(inp.radios[0].closest("label") || inp.radios[0]);
      }
    } else if (inp.checks.length) {
      const wanted = answer.split(/,|;|\band\b/).map((s) => A.norm(s).toLowerCase()).filter(Boolean);
      let any = false;
      for (const c of inp.checks) {
        const l = (A.labelFor(c) || c.value || "").toLowerCase();
        if (wanted.some((w) => l.includes(w) || w.includes(l))) { A.setChecked(c, true); any = true; }
      }
      if (!any) A.setChecked(inp.checks[0], true);
    } else if (inp.chips.length) {
      const chip = inp.chips.find((c) => A.text(c).toLowerCase() === answer.toLowerCase()) || inp.chips.find((c) => A.text(c).toLowerCase().includes(answer.toLowerCase())) || inp.chips[0];
      await A.click(chip);
    } else if (inp.select) {
      A.selectOption(inp.select, answer);
    } else if (inp.textbox) {
      await A.typeInto(inp.textbox, answer);
    } else {
      return false;
    }
    await A.jitter(500);
    const send = drawerInputs(d).send;
    if (send) await A.click(send);
    else if (inp.textbox) { A.fire(inp.textbox, "keydown", { key: "Enter", code: "Enter", keyCode: 13 }); A.fire(inp.textbox, "keypress", { key: "Enter", keyCode: 13 }); }
    await A.jitter(1200);
    return true;
  }

  /* ------------------------------------------------------------------ apply */

  async function externalFlow(ctx, task, btn) {
    const mode = task.external_sites || "ask";
    if (mode === "skip") return { state: "skipped", note: "applies on company site (skipped by setting)" };
    if (mode === "ask") {
      await ctx.event("needs_human", { hitl: { kind: "external", question: "This job applies on the company's website. Continue there?", hint: "Press Continue to open the company site, or Skip." }, note: "external site" });
      await ctx.askHuman({ kind: "external", question: "This job applies on the company's website. Continue there?", hint: "Continue opens the company site in this browser." });
    }
    await ctx.event("submitting", { note: "opening company site" });
    await A.click(btn);
    await A.sleep(1500);
    await ctx.event("needs_human", { hitl: { kind: "external", question: "Finish the application on the company site, then press Continue.", hint: "If the site is Greenhouse, Lever or Workable, AutoJopps continues there by itself." }, note: "external site opened" });
    await ctx.askHuman({ kind: "external", question: "Did you submit the application on the company site?", hint: "Press Continue once it is submitted, or Skip." });
    return { state: "submitted", note: "user confirmed submission on the company site", screenshot: false };
  }

  async function apply(ctx, task) {
    ctx.loginState(PORTAL, isLoggedIn());
    if (A.looksLikeLogin()) {
      await ctx.event("needs_human", { hitl: { kind: "login", hint: "Sign in to Naukri in this tab; AutoJopps never types passwords." }, note: "login required" });
      await ctx.askHuman({ kind: "login", question: "Please sign in to Naukri", hint: "Sign in in this tab, then press Continue.", until: () => !A.looksLikeLogin() && isLoggedIn() });
      await ctx.event("submitting", { note: "signed in" });
      if (!/job-listings|\/job\//.test(location.pathname)) { location.assign(task.job.url); return { state: "navigating" }; }
    }
    if (A.looksLikeCaptcha()) {
      await ctx.event("needs_human", { hitl: { kind: "captcha", hint: "Complete the verification in the page, then press Continue." }, note: "captcha" });
      await ctx.askHuman({ kind: "blocked", question: "Naukri is asking for a verification", hint: "Complete it in the page, then press Continue.", until: () => !A.looksLikeCaptcha() });
      await ctx.event("submitting", { note: "verification done" });
    }

    // Re-entry after we reloaded the page to verify a TopTier quick apply.
    if (ctx.flags && ctx.flags.naukriClicked) {
      await A.sleep(1500);
      const c = await A.waitFor(() => { const x = findApply(); return (x.apply || x.applied) ? x : null; }, { timeout: 15000 }).catch(() => findApply());
      if (c.applied && !c.apply) { ctx.log("Naukri shows Applied after reload"); return { state: "submitted", note: "Naukri shows Applied" }; }
      await ctx.event("needs_human", { hitl: { kind: "approve", hint: "Confirm this was submitted" }, note: "apply clicked but Naukri does not show Applied", screenshot: true });
      await ctx.askHuman({ kind: "approve", question: "Was this application submitted on Naukri?", hint: "Approve to record it, or Skip.", until: () => !!findApply().applied });
      return { state: "submitted", note: "submission confirmed by user" };
    }

    let ctl;
    try {
      ctl = await A.waitFor(() => { const c = findApply(); return (c.apply || c.external || c.applied) ? c : null; }, { timeout: 20000 });
    } catch {
      if (/this job (has )?expired|no longer (accepting|available)|job expired/i.test(A.pageText())) return { state: "skipped", note: "job expired" };
      await ctx.event("needs_human", { hitl: { kind: "blocked", hint: "Could not find the Apply button. Apply by hand or skip." }, note: "apply button not found" });
      await ctx.askHuman({ kind: "approve", question: "I could not find the Apply button on this page.", hint: "If you applied by hand, press Approve to record it; otherwise Skip." });
      return { state: "submitted", note: "user confirmed manual submission" };
    }
    if (ctl.applied && !ctl.apply) return { state: "skipped", note: "already applied on Naukri" };
    if (ctl.external && !ctl.apply) return externalFlow(ctx, task, ctl.external);

    await ctx.event("submitting", { note: "clicking " + stateLabel(ctl.apply) });
    ctx.panel.avoid(ctl.apply);
    await ctx.setFlag("naukriClicked", true);
    await A.click(ctl.apply);
    await A.sleep(2500);

    // TopTier quick apply: the job view is replaced by "Similar opportunities"; verify with one reload.
    if (!drawer() && topTierPostApply()) {
      ctx.log("TopTier post-apply view seen; reloading to verify");
      await ctx.event("submitting", { note: "verifying on reload" });
      location.reload();
      return { state: "navigating" };
    }

    // Login layer may pop up after clicking Apply when logged out.
    if (A.looksLikeLogin()) {
      await ctx.event("needs_human", { hitl: { kind: "login", hint: "Sign in to Naukri in this tab; AutoJopps never types passwords." }, note: "login required" });
      await ctx.askHuman({ kind: "login", question: "Please sign in to Naukri", hint: "Sign in in this tab, then press Continue.", until: () => !A.looksLikeLogin() });
      await ctx.event("submitting", { note: "signed in; re-checking" });
      location.reload();
      return { state: "navigating" };
    }

    // Chatbot questions loop
    const seenQuestions = {};
    for (let i = 0; i < 15; i++) {
      const d = drawer();
      if (successSeen(d)) break;
      if (!d) {
        await A.sleep(1200);
        if (successSeen(drawer())) break;
        if (i >= 5) break; // no drawer, no success text: decide below
        continue;
      }
      try {
        const did = await answerDrawer(ctx, d, seenQuestions);
        if (!did) {
          await A.sleep(1500);
          if (successSeen(d)) break;
          if (i >= 3) {
            await ctx.event("needs_human", { hitl: { kind: "question", question: lastBotQuestion(d) || "Please complete the chatbot step", hint: "Answer in the Naukri drawer, then press Continue." }, note: "unrecognised chatbot step" });
            await ctx.askHuman({ kind: "approve", question: "Please complete this step in Naukri's drawer", hint: "Then press Approve to continue.", until: () => successSeen(drawer()) });
          }
        }
      } catch (e) {
        if (e && e.stuck) {
          await ctx.event("needs_human", { hitl: { kind: "question", question: lastBotQuestion(d), hint: "The same question keeps coming back; please answer it in the page." }, note: "chatbot loop" });
          await ctx.askHuman({ kind: "approve", question: "Please answer this question in Naukri's drawer", hint: "Then press Approve.", until: () => successSeen(drawer()) });
        } else throw e;
      }
    }

    await A.sleep(800);
    if (successSeen(drawer())) {
      ctx.log("Naukri confirms the application");
      return { state: "submitted", note: "Naukri confirmed (applied)" };
    }
    // Unsure: ask the human to confirm (contract rule 4).
    await ctx.event("needs_human", { hitl: { kind: "approve", hint: "Confirm this was submitted" }, note: "could not confirm success", screenshot: true });
    await ctx.askHuman({ kind: "approve", question: "Was this application submitted?", hint: "Confirm this was submitted (Approve) or Skip.", until: () => successSeen(drawer()) });
    return { state: "submitted", note: "submission confirmed by user" };
  }

  A.adapters.naukri = { discover, apply };
})();
