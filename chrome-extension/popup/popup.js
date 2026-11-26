/* AutoJopps popup: pairing, start/pause, counters, last log lines. Talks only to the service worker. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const send = (type, payload = {}) => new Promise((resolve) => chrome.runtime.sendMessage(Object.assign({ type }, payload), (r) => resolve(r || { ok: false, error: chrome.runtime.lastError && chrome.runtime.lastError.message })));

  let state = null;

  function fmtTime(ts) {
    const d = new Date(ts);
    return d.toTimeString().slice(0, 5);
  }

  function render(st) {
    state = st;
    $("version").textContent = "v" + (st.version || "");
    $("pair").classList.toggle("hidden", st.paired);
    $("main").classList.toggle("hidden", !st.paired);
    $("apiBase").value = st.apiBase || "http://localhost:8000";
    if (!st.paired) return;

    const status = st.status;
    $("statusText").textContent = { running: "Running", paused: "Paused", needs_human: "Needs you", idle: "Idle" }[status] || status;
    $("dot").className = "dot " + (status === "running" ? "running" : status === "paused" ? "paused" : status === "needs_human" ? "human" : "");
    $("user").textContent = st.user ? (st.user.email || st.user.name || "") : "";
    $("startBtn").disabled = st.running && !st.paused;
    $("startBtn").textContent = st.paused ? "Resume" : "Start";
    $("pauseBtn").disabled = !st.running || st.paused;
    $("stopBtn").disabled = !st.running;

    const note = !st.serverEnabled ? "The agent is switched off in the dashboard" + (st.pauseReason ? ": " + st.pauseReason : ".")
      : st.pauseReason && st.paused ? st.pauseReason : "";
    $("serverNote").textContent = note;
    $("serverNote").classList.toggle("hidden", !note);

    const me = st.me || {};
    const plan = me.plan || {};
    $("today").textContent = Math.max(st.appliedToday || 0, me.used_today || 0);
    $("month").textContent = me.used_month != null ? me.used_month : "–";
    $("capDay").textContent = plan.daily_cap != null ? plan.daily_cap : "–";
    $("capMonth").textContent = plan.monthly_cap != null ? plan.monthly_cap : "–";

    const t = st.task;
    $("task").classList.toggle("hidden", !t);
    if (t) {
      const job = t.job || {};
      $("taskTitle").textContent = t.kind === "discover" ? "Discovering jobs…" : [job.title, job.company].filter(Boolean).join(" at ") || "Applying…";
      $("taskHuman").classList.toggle("hidden", !t.humanWait);
    }

    const log = $("log");
    log.innerHTML = "";
    for (const e of (st.log || []).slice(-5).reverse()) {
      const li = document.createElement("li");
      li.className = e.level || "info";
      li.textContent = `${fmtTime(e.at)} ${e.line}`;
      li.title = e.line;
      log.appendChild(li);
    }

    const base = (st.appUrl || st.apiBase || "").replace(/\/$/, "");
    $("dashLink").href = base + "/app";
    $("appsLink").href = base + "/app/applications";
    $("settingsLink").href = base + "/app/settings";
  }

  async function refresh() {
    const r = await send("ui:getState");
    if (r && r.ok) render(r.state);
  }

  $("pairBtn").addEventListener("click", async () => {
    const code = $("code").value.trim();
    $("pairErr").textContent = "";
    if (code.length < 4) { $("pairErr").textContent = "Enter the 6-character code from the dashboard."; return; }
    $("pairBtn").disabled = true;
    const r = await send("ui:pair", { code, apiBase: $("apiBase").value.trim() || "http://localhost:8000" });
    $("pairBtn").disabled = false;
    if (!r.ok) { $("pairErr").textContent = r.error || "Pairing failed"; return; }
    await refresh();
  });
  $("code").addEventListener("keydown", (e) => { if (e.key === "Enter") $("pairBtn").click(); });

  $("startBtn").addEventListener("click", async () => { await send("ui:start"); await refresh(); });
  $("pauseBtn").addEventListener("click", async () => { await send("ui:pause"); await refresh(); });
  $("stopBtn").addEventListener("click", async () => { await send("ui:stop"); await refresh(); });
  $("optionsLink").addEventListener("click", (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  for (const id of ["dashLink", "appsLink", "settingsLink"]) {
    $(id).addEventListener("click", (e) => { e.preventDefault(); chrome.tabs.create({ url: e.currentTarget.href }); });
  }
  $("goTab").addEventListener("click", async (e) => {
    e.preventDefault();
    if (state && state.task && state.task.tabId) {
      try { const tab = await chrome.tabs.get(state.task.tabId); await chrome.tabs.update(tab.id, { active: true }); await chrome.windows.update(tab.windowId, { focused: true }); } catch { /* gone */ }
    }
  });

  refresh();
  // Refresh counters from the server when the popup opens (cheap) and re-render on storage changes.
  send("ui:refreshMe").then(refresh);
  chrome.storage.onChanged.addListener((changes, area) => { if (area === "local" && changes.state) refresh(); });
})();
