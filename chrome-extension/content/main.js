/*
 * Content-script entry point. Picks the adapter for this host, asks the background whether this tab is
 * bound to a task, and runs it. The page may navigate several times during one application; every page
 * load repeats this handshake, so adapters are written to be re-entrant: they look at the current page and
 * decide what to do next.
 */
(function () {
  "use strict";
  if (!globalThis.AJ || globalThis.AJ.__mainLoaded) return;
  AJ.__mainLoaded = true;
  if (window.top !== window.self) return; // only the top frame drives the flow

  const host = location.host;
  function pickAdapter() {
    const a = AJ.adapters;
    if (host === "www.naukri.com" && a.naukri) return a.naukri;
    if ((host === "in.indeed.com" || host === "smartapply.indeed.com") && a.indeed) return a.indeed;
    if (host === "www.timesjobs.com" && a.timesjobs) return a.timesjobs;
    if (host === "www.iimjobs.com" && a.iimjobs) return a.iimjobs;
    if (/greenhouse\.io$|lever\.co$|workable\.com$/.test(host) && a.careers) return a.careers;
    if (host === "localhost:8000" && a.jobhub) return a.jobhub;
    return a.careers || null;
  }

  let running = false;
  let detached = false;

  function ctxFor(task, flags) {
    if (!AJ.panel) AJ.panel = new AJ.Panel();
    const ctx = {
      task, host, url: location.href,
      flags: flags || {},
      setFlag: (key, value) => { ctx.flags[key] = value; return AJ.send("cs:flag", { key, value }); },
      panel: AJ.panel,
      log: AJ.log, event: AJ.event, assist: AJ.assist, fetchResume: AJ.fetchResume,
      askHuman: (opts) => AJ.panel.ask(opts),
      navigating: () => AJ.send("cs:navigating"),
      resolveQuestion: (qq) => AJ.resolveQuestion(ctx, qq),
      loginState: (portal, loggedIn) => AJ.send("cs:loginState", { portal, loggedIn })
    };
    return ctx;
  }

  async function runApply(payload) {
    const adapter = pickAdapter();
    const task = payload.task;
    const ctx = ctxFor(task, payload.flags);
    const job = task.job || {};
    ctx.panel.setJob(job.title, job.company);
    ctx.panel.setStatus("Working…");
    if (!adapter) {
      await AJ.send("cs:done", { outcome: { state: "failed", note: "no adapter for " + host, retry: false } });
      return;
    }
    try {
      const out = await adapter.apply(ctx, task);
      if (!out || out.state === "navigating" || out.state === "waiting") {
        // Page is moving on (or the adapter is waiting for a page-driven change); next page load continues.
        await ctx.navigating();
        return;
      }
      ctx.panel.setStatus(out.state === "submitted" ? "Submitted ✓" : out.state === "skipped" ? "Skipped" : "Failed");
      await AJ.send("cs:done", { outcome: out });
    } catch (e) {
      if (e instanceof AJ.HumanSkip) {
        ctx.panel.setStatus("Skipped");
        await AJ.send("cs:done", { outcome: { state: "skipped", note: "skipped by user" } });
      } else if (e instanceof AJ.HumanPause) {
        if (!detached) ctx.panel.setStatus("Paused");
        // cs:pause already told the background to finish the task (or the task moved to another tab).
      } else {
        const note = (e && e.message) || String(e);
        AJ.log("adapter error: " + note, "error");
        ctx.panel.setStatus("Error: " + note);
        await AJ.send("cs:done", { outcome: { state: "failed", note, log: [note, location.href] } });
      }
    }
  }

  async function runDiscover(payload) {
    const adapter = pickAdapter();
    let jobs = [];
    try {
      if (adapter && adapter.discover) {
        jobs = await adapter.discover({ search: payload.search, max_jobs: payload.max_jobs, portal: payload.portal, log: AJ.log, host });
      } else {
        AJ.log("no discover adapter for " + host, "warn");
      }
    } catch (e) {
      AJ.log("discover error: " + ((e && e.message) || e), "error");
    }
    await AJ.send("cs:discovered", { jobs: (jobs || []).slice(0, payload.max_jobs || 40), taskId: payload.taskId });
  }

  // One page load runs a task payload at most once: "ready" and the background's fallback "run" may both arrive.
  const startedKeys = new Set();
  async function start(payload) {
    if (!payload || payload.mode === "none" || running || detached) return;
    const key = payload.mode + ":" + payload.taskId + ":" + (payload.mode === "discover" ? (payload.search && payload.search.url) : payload.attempts);
    if (startedKeys.has(key)) return;
    startedKeys.add(key);
    running = true;
    try {
      if (payload.mode === "apply") await runApply(payload);
      else if (payload.mode === "discover") await runDiscover(payload);
    } finally {
      running = false;
    }
  }

  // Background may push "run" after a navigation (fallback to our own "ready").
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "run") { start(msg.payload); sendResponse({ ok: true, running }); }
    else if (msg && msg.type === "detached") {
      // The task moved to another tab; stop here without reporting anything.
      detached = true;
      if (AJ.panel) { if (AJ.panel.pending) AJ.panel.pending.reject(new AJ.HumanPause("detached")); AJ.panel.setStatus("Continuing in the other tab"); setTimeout(() => AJ.panel.hide(), 4000); }
      sendResponse({ ok: true });
    }
    else if (msg && msg.type === "ping") sendResponse({ ok: true, running });
    return false;
  });

  async function handshake() {
    // Give SPA pages a moment to render before deciding what the page is.
    await AJ.sleep(300);
    const r = await AJ.send("cs:ready", { url: location.href });
    if (r && r.ok && r.payload) start(r.payload);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", handshake, { once: true });
  else handshake();
})();
