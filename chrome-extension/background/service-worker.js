/*
 * AutoJopps background service worker (Manifest V3).
 *
 * Responsibilities
 *  - pairing with the backend and holding the device token (content scripts never see it)
 *  - the work loop: one alarm tick per minute -> heartbeat -> maybe GET /api/ext/next -> run one task
 *  - task execution: a task is bound to ONE tab; the content script in that tab does the DOM work and
 *    talks to us through runtime messages (events, assist calls, screenshots, resume download)
 *  - badge / notifications when a human is needed
 *
 * All state lives in chrome.storage.local because the worker can be shut down at any time.
 * See CONTRACT.md for the API this file implements.
 */

const DEFAULT_API_BASE = "http://localhost:8000";
const ALARM = "aj-tick";
const TICK_MINUTES = 1;
const LOG_MAX = 60;
const READY_TIMEOUT_MS = 90 * 1000;          // page must report "ready" within this after a navigation
const PROGRESS_TIMEOUT_MS = 4 * 60 * 1000;   // no progress from the content script -> retry the page
const HUMAN_TIMEOUT_MS = 2 * 60 * 60 * 1000; // waiting on a human: generous
const DISCOVER_TIMEOUT_MS = 75 * 1000;       // per search page
const MAX_ATTEMPTS = 3;                      // contract rule 5
const EXT_VERSION = chrome.runtime.getManifest().version;

/* ------------------------------------------------------------------ storage helpers */

const DEFAULT_STATE = {
  token: null,
  apiBase: DEFAULT_API_BASE,
  appUrl: null,
  user: null,
  running: false,        // user pressed Start
  paused: false,         // user pressed Pause (or panel Pause)
  pauseReason: "",
  serverEnabled: true,   // agent_enabled from heartbeat / me
  lastSeen: null,
  nextAllowedAt: 0,      // pacing: do not fetch /next before this time
  paceSeconds: 90,
  me: null,              // cached GET /api/ext/me
  appliedToday: { date: "", count: 0 },
  foregroundTabs: true,  // open apply tabs in the foreground
  loggedIn: {},          // portal -> bool, reported by content scripts (best effort)
  task: null,            // the task currently bound to a tab (see newTaskRecord)
  log: []
};

async function getState() {
  const stored = await chrome.storage.local.get("state");
  return Object.assign({}, DEFAULT_STATE, stored.state || {});
}

async function setState(patch) {
  const cur = await getState();
  const next = Object.assign(cur, patch);
  await chrome.storage.local.set({ state: next });
  return next;
}

async function addLog(line, level = "info") {
  const st = await getState();
  const entry = { at: Date.now(), level, line: String(line).slice(0, 300) };
  const log = (st.log || []).concat([entry]).slice(-LOG_MAX);
  await setState({ log });
  if (level === "error") console.error("[AJ]", line); else console.log("[AJ]", line);
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ API client */

class ApiError extends Error {
  constructor(status, body) {
    super(`API ${status}: ${typeof body === "string" ? body.slice(0, 200) : JSON.stringify(body).slice(0, 200)}`);
    this.status = status;
    this.body = body;
  }
}

/** Authenticated JSON call with small retry/backoff for transient failures. */
async function api(path, { method = "GET", body, retries = 2, auth = true, timeoutMs = 20000 } = {}) {
  const st = await getState();
  const url = st.apiBase.replace(/\/$/, "") + path;
  const headers = { "Content-Type": "application/json" };
  if (auth) {
    if (!st.token) throw new ApiError(401, "not paired");
    headers.Authorization = "Bearer " + st.token;
  }
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal });
      clearTimeout(timer);
      const text = await res.text();
      let data;
      try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
      if (res.ok) return data;
      if (res.status === 401 || res.status === 403) {
        await addLog("Device token rejected by server; please pair again.", "error");
        await setState({ token: null, running: false, task: null });
        throw new ApiError(res.status, data);
      }
      if (res.status >= 500 && attempt < retries) {
        lastErr = new ApiError(res.status, data);
      } else {
        throw new ApiError(res.status, data);
      }
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof ApiError && e.status < 500) throw e;
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 1500 * Math.pow(2, attempt)));
  }
  throw lastErr || new Error("request failed");
}

/* ------------------------------------------------------------------ badge & notifications */

async function refreshBadge() {
  const st = await getState();
  let text = "";
  let color = "#0E7A66";
  if (!st.token) {
    text = "";
  } else if (st.task && st.task.humanWait) {
    text = "!";
    color = "#D9480F";
  } else if (st.running && !st.paused) {
    const n = st.appliedToday && st.appliedToday.date === todayKey() ? st.appliedToday.count : 0;
    text = String(n);
  } else if (st.paused) {
    text = "||";
    color = "#6B7280";
  }
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
  } catch { /* action may be unavailable in some contexts */ }
}

async function notifyHuman(task, hitl) {
  const job = (task && task.task && task.task.job) || {};
  const kindText = {
    login: "Please sign in to the portal",
    otp: "An OTP is needed",
    captcha: "A human check needs you",
    question: "A question needs your answer",
    approve: "Ready to submit — please approve",
    external: "External career site — your call",
    blocked: "The page is blocked"
  }[hitl && hitl.kind] || "Your help is needed";
  try {
    await chrome.notifications.create("aj-" + Date.now(), {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: "AutoJopps: " + kindText,
      message: [job.title, job.company].filter(Boolean).join(" at ") || "Open the job tab to continue",
      priority: 2
    });
  } catch (e) {
    console.warn("notification failed", e);
  }
}

chrome.notifications.onClicked.addListener(async () => {
  const st = await getState();
  if (st.task && st.task.tabId) {
    try {
      const tab = await chrome.tabs.get(st.task.tabId);
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch { /* tab gone */ }
  }
});

/* ------------------------------------------------------------------ lifecycle */

chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarm();
  await refreshBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarm();
  // A task bound to a tab from a previous browser session cannot be resumed meaningfully.
  const st = await getState();
  if (st.task) {
    await addLog("Browser restarted; dropping the in-flight task.", "warn");
    await finishTask("failed", { note: "browser restarted during the task" });
  }
  await refreshBadge();
});

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM);
  if (!existing) await chrome.alarms.create(ALARM, { periodInMinutes: TICK_MINUTES, delayInMinutes: 0.1 });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) tick().catch((e) => addLog("tick error: " + e.message, "error"));
});

/* ------------------------------------------------------------------ the loop */

let tickRunning = false;

/** One tick: heartbeat, watchdog the current task, and fetch the next task when allowed. */
async function tick() {
  if (tickRunning) return;
  tickRunning = true;
  try {
    await ensureAlarm();
    const st = await getState();
    if (!st.token) return;

    await heartbeat();
    await watchdog();

    const fresh = await getState();
    const canFetch = fresh.running && !fresh.paused && fresh.serverEnabled && !fresh.task && Date.now() >= (fresh.nextAllowedAt || 0);
    if (canFetch) await fetchNext();
  } finally {
    tickRunning = false;
    await refreshBadge();
  }
}

function effectiveStatus(st) {
  if (st.task && st.task.humanWait) return "needs_human";
  if (st.running && !st.paused && st.serverEnabled) return "running";
  if (st.running && (st.paused || !st.serverEnabled)) return "paused";
  return "idle";
}

async function heartbeat() {
  const st = await getState();
  let urlHost = "";
  if (st.task && st.task.tabId) {
    try { urlHost = new URL((await chrome.tabs.get(st.task.tabId)).url || "").host; } catch { /* ignore */ }
  }
  try {
    const r = await api("/api/ext/heartbeat", {
      method: "POST", retries: 0,
      body: { status: effectiveStatus(st), url_host: urlHost, portals_logged_in: st.loggedIn || {} }
    });
    const patch = { lastSeen: Date.now() };
    if (r && typeof r.agent_enabled === "boolean") {
      patch.serverEnabled = r.agent_enabled;
      if (!r.agent_enabled && st.serverEnabled) await addLog("Agent disabled from the dashboard" + (r.pause_reason ? ": " + r.pause_reason : ""), "warn");
      if (r.agent_enabled && !st.serverEnabled) await addLog("Agent re-enabled from the dashboard");
    }
    if (r && r.pause_reason) patch.pauseReason = r.pause_reason;
    await setState(patch);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) await addLog("heartbeat failed: " + e.message, "warn");
  }
}

/** Fetch GET /api/ext/me and cache it (used by popup and for pace). */
async function refreshMe() {
  const me = await api("/api/ext/me");
  const pace = me && me.settings && Number(me.settings.pace_seconds);
  const patch = { me, serverEnabled: me.agent_enabled !== false };
  if (pace && pace > 0) patch.paceSeconds = pace;
  if (typeof me.used_today === "number") patch.appliedToday = { date: todayKey(), count: me.used_today };
  await setState(patch);
  return me;
}

function jitteredPaceMs(paceSeconds) {
  const f = 0.7 + Math.random() * 0.6; // ±30 %
  return Math.round(paceSeconds * f * 1000);
}

async function fetchNext() {
  let next;
  try {
    next = await api("/api/ext/next");
  } catch (e) {
    await addLog("GET /next failed: " + e.message, "warn");
    await setState({ nextAllowedAt: Date.now() + 60 * 1000 });
    return;
  }
  if (!next || !next.kind) return;
  if (next.kind === "idle") {
    const retry = Math.max(60, Number(next.retry_in) || 600);
    await addLog(`Idle (${next.reason || "nothing to do"}); next check in ${retry}s`);
    await setState({ nextAllowedAt: Date.now() + retry * 1000 });
    return;
  }
  if (next.kind === "discover") return startDiscover(next);
  if (next.kind === "apply") return startApply(next);
  await addLog("Unknown task kind from server: " + next.kind, "warn");
}

/* ------------------------------------------------------------------ task records */

function newTaskRecord(kind, task, tabId) {
  return {
    kind,                 // "discover" | "apply"
    task,                 // the server payload
    tabId,
    startedAt: Date.now(),
    lastProgressAt: Date.now(),
    attempts: 0,
    humanWait: false,
    hitl: null,
    visits: {},           // url path -> count (loop detection)
    // discover-only
    searchIdx: 0,
    jobs: [],
    awaitingReady: true
  };
}

async function touchTask(patch = {}) {
  const st = await getState();
  if (!st.task) return null;
  const task = Object.assign(st.task, { lastProgressAt: Date.now() }, patch);
  await setState({ task });
  return task;
}

/* ------------------------------------------------------------------ discover */

async function startDiscover(payload) {
  const searches = Array.isArray(payload.searches) ? payload.searches.filter((s) => s && s.url) : [];
  if (!searches.length) {
    await addLog("Discover task without searches; ignoring");
    await setState({ nextAllowedAt: Date.now() + 60 * 1000 });
    return;
  }
  await addLog(`Discover on ${payload.portal}: ${searches.length} search page(s)`);
  const tab = await chrome.tabs.create({ url: searches[0].url, active: false });
  const rec = newTaskRecord("discover", payload, tab.id);
  await setState({ task: rec });
}

/** Called when the content script finished extracting one search page. */
async function onDiscovered(rec, jobs) {
  const seen = new Set(rec.jobs.map((j) => j.external_id));
  for (const j of jobs || []) {
    if (!j || !j.external_id || seen.has(j.external_id)) continue;
    seen.add(j.external_id);
    rec.jobs.push(j);
  }
  rec.searchIdx += 1;
  rec.lastProgressAt = Date.now();
  rec.awaitingReady = true;
  const max = Number(rec.task.max_jobs) || 40;
  const searches = rec.task.searches;
  if (rec.searchIdx < searches.length && rec.jobs.length < max) {
    await setState({ task: rec });
    try {
      await chrome.tabs.update(rec.tabId, { url: searches[rec.searchIdx].url });
    } catch (e) {
      await addLog("discover tab vanished: " + e.message, "warn");
      await finishDiscover(rec);
    }
    return;
  }
  await finishDiscover(rec);
}

async function finishDiscover(rec) {
  const max = Number(rec.task.max_jobs) || 40;
  const jobs = rec.jobs.slice(0, max);
  try {
    if (jobs.length) {
      const r = await api("/api/ext/jobs", { method: "POST", body: { portal: rec.task.portal, jobs } });
      await addLog(`Discovered ${jobs.length} job(s) on ${rec.task.portal}: ${r && r.new != null ? r.new + " new" : "sent"}`);
    } else {
      await addLog(`No jobs extracted on ${rec.task.portal}`, "warn");
    }
  } catch (e) {
    await addLog("POST /jobs failed: " + e.message, "error");
  }
  // Clear the task before closing the tab so onRemoved does not mistake this for a user action.
  await setState({ task: null, nextAllowedAt: Date.now() + 5000 });
  if (rec.tabId >= 0) { try { await chrome.tabs.remove(rec.tabId); } catch { /* already closed */ } }
  scheduleSoonTick(8000);
}

/* ------------------------------------------------------------------ apply */

async function startApply(payload) {
  const job = payload.job || {};
  if (!job.url) {
    await addLog("Apply task without job url; reporting failed");
    await postEvent(payload.application_id, { state: "failed", note: "job url missing", log: ["no url in task"] });
    return;
  }
  const st = await getState();
  await addLog(`Applying: ${job.title || "?"} at ${job.company || "?"} (${payload.portal})`);
  const tab = await chrome.tabs.create({ url: job.url, active: !!st.foregroundTabs });
  const rec = newTaskRecord("apply", payload, tab.id);
  await setState({ task: rec });
  await postEvent(payload.application_id, { state: "preparing", note: "opened job page" });
}

/** POST an application event; returns the server reply or null. */
async function postEvent(applicationId, ev) {
  if (!applicationId) return null;
  const body = {};
  for (const k of ["state", "note", "log", "external_ref", "screenshot_b64", "hitl"]) if (ev[k] !== undefined && ev[k] !== null) body[k] = ev[k];
  try {
    const r = await api(`/api/ext/apps/${applicationId}/event`, { method: "POST", body });
    if (r && r.cap && typeof r.cap.remaining_today === "number" && r.cap.remaining_today <= 0 && ev.state === "submitted") {
      await addLog("Daily cap reached; the loop will idle until the server hands out more work.");
    }
    return r;
  } catch (e) {
    await addLog(`event ${ev.state} failed: ${e.message}`, "error");
    return null;
  }
}

/** Terminal handling for the current apply task. */
async function finishTask(state, extra = {}) {
  const st = await getState();
  const rec = st.task;
  if (!rec) return;
  if (rec.kind === "discover") {
    await setState({ task: null, nextAllowedAt: Date.now() + 5000 });
    try { await chrome.tabs.remove(rec.tabId); } catch { /* ignore */ }
    return;
  }
  const appId = rec.task.application_id;
  const ev = Object.assign({ state }, extra);
  if (state === "failed" && !ev.log) ev.log = [];
  const r = await postEvent(appId, ev);
  if (state === "submitted") {
    const cur = st.appliedToday && st.appliedToday.date === todayKey() ? st.appliedToday.count : 0;
    await setState({ appliedToday: { date: todayKey(), count: cur + 1 } });
  }
  const job = rec.task.job || {};
  await addLog(`${state}: ${job.title || ""}${job.company ? " at " + job.company : ""}${extra.note ? " — " + extra.note : ""}`,
    state === "failed" ? "error" : "info");

  // Close the tab for clean outcomes; leave it open on failure so the user can look.
  if (extra.closeTab !== false && state !== "failed") {
    setTimeout(async () => {
      for (const id of [rec.tabId, rec.openerTab]) {
        if (id == null) continue;
        try { await chrome.tabs.remove(id); } catch { /* ignore */ }
      }
    }, 2500);
  }
  const pace = jitteredPaceMs(st.paceSeconds || 90);
  await setState({ task: null, nextAllowedAt: Date.now() + pace });
  await refreshBadge();
  if (r && r.cap && typeof r.cap.remaining_today === "number" && r.cap.remaining_today <= 0) {
    await setState({ nextAllowedAt: Date.now() + 10 * 60 * 1000 });
  }
}

/** Retry the current page (reload) or fail the task after MAX_ATTEMPTS. */
async function retryOrFail(reason) {
  const st = await getState();
  const rec = st.task;
  if (!rec) return;
  rec.attempts += 1;
  if (rec.attempts >= MAX_ATTEMPTS) {
    await finishTask("failed", { note: reason, log: [`gave up after ${rec.attempts} attempts: ${reason}`], closeTab: false });
    return;
  }
  await addLog(`${reason}; retrying (${rec.attempts}/${MAX_ATTEMPTS})`, "warn");
  rec.lastProgressAt = Date.now();
  rec.awaitingReady = true;
  await setState({ task: rec });
  try {
    if (rec.kind === "discover") {
      await chrome.tabs.update(rec.tabId, { url: rec.task.searches[rec.searchIdx].url });
    } else {
      await chrome.tabs.reload(rec.tabId);
    }
  } catch (e) {
    await finishTask("failed", { note: "tab lost: " + e.message, log: [reason] });
  }
}

/** Per-tick watchdog: timeouts, lost tabs. */
async function watchdog() {
  const st = await getState();
  const rec = st.task;
  if (!rec) return;
  let tab = null;
  try { tab = await chrome.tabs.get(rec.tabId); } catch { tab = null; }
  if (!tab) {
    if (rec.kind === "discover") {
      await addLog("Discover tab was closed; sending what we have");
      await finishDiscover(rec);
    } else {
      await finishTask("skipped", { note: "tab closed by user", closeTab: false });
    }
    return;
  }
  const idle = Date.now() - (rec.lastProgressAt || rec.startedAt);
  if (rec.humanWait) {
    if (idle > HUMAN_TIMEOUT_MS) await finishTask("skipped", { note: "no human response for 2 hours", closeTab: false });
    return;
  }
  if (rec.kind === "discover") {
    if (idle > DISCOVER_TIMEOUT_MS) {
      await addLog("Search page timed out; moving on", "warn");
      await onDiscovered(rec, []);
    }
    return;
  }
  const limit = rec.awaitingReady ? READY_TIMEOUT_MS : PROGRESS_TIMEOUT_MS;
  if (idle > limit) await retryOrFail(rec.awaitingReady ? "page did not load / content script not ready" : "no progress from the page");
}

/* ------------------------------------------------------------------ tab events */

/** Hosts our content scripts run on (from the manifest), e.g. "www.naukri.com", "localhost:8000". */
const SUPPORTED_HOSTS = (() => {
  const out = new Set();
  for (const cs of chrome.runtime.getManifest().content_scripts || []) {
    for (const m of cs.matches || []) { try { out.add(new URL(m.replace("*", "x")).host); } catch { /* ignore */ } }
  }
  return out;
})();
const isSupportedUrl = (url) => { try { return SUPPORTED_HOSTS.has(new URL(url).host); } catch { return false; } };

/** Portal-specific URL fix-ups that are simpler to do here than in the page. */
async function urlFixups(rec, tabId, url) {
  if (rec.task && rec.task.portal === "jobhub") {
    // After login the test portal redirects (GET) to its POST-only /apply route; go straight to the form.
    const m = /^(https?:\/\/[^/]+)\/portal\/job\/([^/?#]+)\/apply\/?$/.exec(url);
    if (m) { try { await chrome.tabs.update(tabId, { url: `${m[1]}/portal/job/${m[2]}/form` }); } catch { /* ignore */ } return true; }
  }
  return false;
}

/** The task tab went to a host we have no content script on (secure.indeed.com login, a company site...). */
async function onUnsupportedHost(rec, tabId, url) {
  if (rec.kind !== "apply" || rec.unsupportedNotified === url) return;
  let host = url;
  try { host = new URL(url).host; } catch { /* ignore */ }
  const loginish = /login|signin|auth|account|secure\./i.test(url);
  const hitl = loginish
    ? { kind: "login", hint: `Sign in on ${host} in the open tab; AutoJopps continues when the portal page is back.` }
    : { kind: "external", hint: `The application continues on ${host}, which AutoJopps cannot fill. Complete it there; the job is marked for your confirmation.` };
  rec.humanWait = true;
  rec.hitl = hitl;
  rec.unsupportedNotified = url;
  rec.awaitingReady = false;
  rec.lastProgressAt = Date.now();
  await setState({ task: rec });
  await addLog(`Task tab moved to ${host}; waiting for a human`, "warn");
  await postEvent(rec.task.application_id, { state: "needs_human", note: "page left the portal: " + host, hitl });
  await notifyHuman(rec, hitl);
  await refreshBadge();
}

// A task follows its tab across navigations (Indeed -> smartapply.indeed.com, JobHub login -> otp -> form ...).
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== "complete") return;
  const st = await getState();
  const rec = st.task;
  if (!rec) return;
  const url = tab.url || "";

  // A child tab (opened by the task tab) landed on a supported host: follow it there.
  if (rec.tabId !== tabId) {
    if (rec.kind === "apply" && Array.isArray(rec.childTabs) && rec.childTabs.includes(tabId) && isSupportedUrl(url)) {
      const old = rec.tabId;
      rec.openerTab = old;
      rec.tabId = tabId;
      rec.childTabs = rec.childTabs.filter((id) => id !== tabId);
      rec.awaitingReady = true;
      rec.lastProgressAt = Date.now();
      rec.humanWait = false;
      await setState({ task: rec });
      await addLog("Portal opened the application in a new tab; following it");
      chrome.tabs.sendMessage(old, { type: "detached" }).catch(() => {});
      setTimeout(() => chrome.tabs.sendMessage(tabId, { type: "run", payload: runPayload(rec) }).catch(() => {}), 1200);
    }
    return;
  }

  if (await urlFixups(rec, tabId, url)) return;
  if (!isSupportedUrl(url)) { await onUnsupportedHost(rec, tabId, url); return; }

  // Loop detection: the same path visited too many times means we are stuck.
  if (rec.kind === "apply") {
    let path = url;
    try { const u = new URL(url); path = u.host + u.pathname; } catch { /* ignore */ }
    rec.visits[path] = (rec.visits[path] || 0) + 1;
    if (rec.visits[path] > 6) {
      await setState({ task: rec });
      await finishTask("failed", { note: "stuck in a navigation loop at " + path, log: Object.entries(rec.visits).map(([k, v]) => `${k} x${v}`), closeTab: false });
      return;
    }
    if (rec.unsupportedNotified) { rec.unsupportedNotified = null; rec.humanWait = false; rec.hitl = null; }
    rec.awaitingReady = true;
    rec.lastProgressAt = Date.now();
    await setState({ task: rec });
  }
  // Fallback resume: the content script normally sends "ready" itself; if it has already started,
  // it ignores this duplicate.
  setTimeout(() => {
    chrome.tabs.sendMessage(tabId, { type: "run", payload: runPayload(rec) }).catch(() => { /* no content script on this host */ });
  }, 1200);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const st = await getState();
  const rec = st.task;
  if (!rec) return;
  if (rec.tabId !== tabId) {
    if (Array.isArray(rec.childTabs) && rec.childTabs.includes(tabId)) {
      rec.childTabs = rec.childTabs.filter((id) => id !== tabId);
      await setState({ task: rec });
    }
    return;
  }
  if (rec.kind === "discover") {
    await addLog("Discover tab closed by user; sending what we have");
    rec.tabId = -1;
    await finishDiscover(rec);
  } else {
    await finishTask("skipped", { note: "tab closed by user", closeTab: false });
  }
});

// Some portals open the application in a new tab (Indeed Apply, company sites). Remember such child tabs;
// we switch to one only once it lands on a host we have an adapter for (see onUpdated).
chrome.tabs.onCreated.addListener(async (tab) => {
  const st = await getState();
  const rec = st.task;
  if (!rec || rec.kind !== "apply" || tab.openerTabId !== rec.tabId) return;
  rec.childTabs = (rec.childTabs || []).concat([tab.id]);
  await setState({ task: rec });
});

/** What the content script needs to start work on its current page. */
function runPayload(rec) {
  if (!rec) return { mode: "none" };
  if (rec.kind === "discover") {
    const search = rec.task.searches[rec.searchIdx] || null;
    return { mode: "discover", portal: rec.task.portal, search, max_jobs: rec.task.max_jobs || 40, taskId: rec.startedAt };
  }
  return { mode: "apply", portal: rec.task.portal, task: rec.task, attempts: rec.attempts, taskId: rec.startedAt, flags: rec.flags || {} };
}

/* ------------------------------------------------------------------ screenshots */

/** Capture the task tab. Activates it briefly if needed (captureVisibleTab only sees the active tab). */
async function captureTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    let restore = null;
    if (!tab.active) {
      const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      restore = active && active.id !== tabId ? active.id : null;
      await chrome.tabs.update(tabId, { active: true });
      await new Promise((r) => setTimeout(r, 350));
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 60 });
    if (restore) { try { await chrome.tabs.update(restore, { active: true }); } catch { /* ignore */ } }
    return dataUrl ? dataUrl.split(",")[1] : null;
  } catch (e) {
    console.warn("captureVisibleTab failed", e);
    return null;
  }
}

/* ------------------------------------------------------------------ resume download (proxied; token stays here) */

async function fetchResume(url) {
  const st = await getState();
  if (!url) throw new Error("no resume url");
  const abs = /^https?:/i.test(url) ? url : st.apiBase.replace(/\/$/, "") + url;
  const headers = {};
  if (abs.startsWith(st.apiBase.replace(/\/$/, "")) && st.token) headers.Authorization = "Bearer " + st.token;
  const res = await fetch(abs, { headers });
  if (!res.ok) throw new Error("resume download failed: " + res.status);
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  const cd = res.headers.get("content-disposition") || "";
  const m = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(cd);
  return { b64: btoa(bin), type: res.headers.get("content-type") || "application/octet-stream", filename: m ? decodeURIComponent(m[1]) : null };
}

/* ------------------------------------------------------------------ messages */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then((r) => sendResponse(r === undefined ? { ok: true } : r))
    .catch((e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
  return true; // async
});

async function handleMessage(msg, sender) {
  const type = msg && msg.type;
  const tabId = sender && sender.tab && sender.tab.id;

  /* ---- popup / options ---- */
  if (type === "ui:getState") {
    const st = await getState();
    return { ok: true, state: publicState(st) };
  }
  if (type === "ui:pair") return pair(msg.code, msg.apiBase);
  if (type === "ui:unpair") {
    const st = await getState();
    if (st.task) await finishTask("skipped", { note: "device unpaired" });
    await setState({ token: null, user: null, me: null, running: false, paused: false, task: null, appUrl: null });
    await refreshBadge();
    return { ok: true };
  }
  if (type === "ui:start") {
    await setState({ running: true, paused: false, pauseReason: "", nextAllowedAt: 0 });
    await addLog("Started by user");
    try { await refreshMe(); } catch (e) { await addLog("GET /me failed: " + e.message, "warn"); }
    await refreshBadge();
    scheduleSoonTick(500);
    return { ok: true };
  }
  if (type === "ui:pause") {
    await setState({ paused: true, pauseReason: "paused by user" });
    await addLog("Paused by user (the current job finishes first)");
    await refreshBadge();
    await heartbeat();
    return { ok: true };
  }
  if (type === "ui:stop") {
    const st = await getState();
    if (st.task) await finishTask("skipped", { note: "stopped by user" });
    await setState({ running: false, paused: false });
    await addLog("Stopped by user");
    await refreshBadge();
    await heartbeat();
    return { ok: true };
  }
  if (type === "ui:refreshMe") {
    const me = await refreshMe();
    return { ok: true, me };
  }
  if (type === "ui:setOptions") {
    const patch = {};
    if (msg.apiBase) patch.apiBase = String(msg.apiBase).replace(/\/$/, "");
    if (typeof msg.foregroundTabs === "boolean") patch.foregroundTabs = msg.foregroundTabs;
    await setState(patch);
    return { ok: true };
  }
  if (type === "ui:tick") { scheduleSoonTick(10); return { ok: true }; }

  /* ---- content scripts (must come from a tab) ---- */
  if (!tabId) return { ok: false, error: "not from a tab" };
  const st = await getState();
  const rec = st.task;
  const bound = rec && rec.tabId === tabId;

  if (type === "cs:ready") {
    if (!bound) return { ok: true, payload: { mode: "none" } };
    rec.awaitingReady = false;
    rec.humanWait = false; // a new page means the human (or the adapter) moved things on
    rec.hitl = null;
    rec.lastProgressAt = Date.now();
    await setState({ task: rec });
    await refreshBadge();
    return { ok: true, payload: runPayload(rec) };
  }
  if (!bound) return { ok: false, error: "tab not bound to a task" };

  if (type === "cs:log") {
    await addLog(msg.line, msg.level || "info");
    await touchTask();
    return { ok: true };
  }
  if (type === "cs:flag") {
    // Small per-task flags that must survive navigations (e.g. "user already approved the external site").
    rec.flags = Object.assign({}, rec.flags, { [String(msg.key)]: msg.value });
    await setState({ task: rec });
    return { ok: true };
  }
  if (type === "cs:loginState") {
    const loggedIn = Object.assign({}, st.loggedIn, { [msg.portal]: !!msg.loggedIn });
    await setState({ loggedIn });
    return { ok: true };
  }
  if (type === "cs:discovered") {
    if (rec.kind !== "discover") return { ok: false, error: "not a discover task" };
    if (msg.taskId && msg.taskId !== rec.startedAt) return { ok: false, error: "stale task" };
    await onDiscovered(rec, msg.jobs || []);
    return { ok: true };
  }
  if (type === "cs:event") {
    if (rec.kind !== "apply") return { ok: false, error: "not an apply task" };
    const ev = Object.assign({}, msg.event || {});
    if (ev.screenshot) {
      ev.screenshot_b64 = await captureTab(tabId);
      delete ev.screenshot;
    }
    const human = ev.state === "needs_human" || ev.state === "awaiting_approval";
    rec.humanWait = human;
    rec.hitl = human ? ev.hitl || null : null;
    rec.lastProgressAt = Date.now();
    await setState({ task: rec });
    const r = await postEvent(rec.task.application_id, ev);
    if (human) {
      await notifyHuman(rec, ev.hitl);
      if (st.foregroundTabs) { try { await chrome.tabs.update(tabId, { active: true }); } catch { /* ignore */ } }
    }
    await refreshBadge();
    return { ok: true, reply: r };
  }
  if (type === "cs:assist") {
    const allowed = { answer: "/api/ext/assist/answer", "map-fields": "/api/ext/assist/map-fields", tailor: "/api/ext/assist/tailor", answers: "/api/ext/answers" };
    const path = allowed[msg.path];
    if (!path) return { ok: false, error: "unknown assist path" };
    const body = Object.assign({ application_id: rec.task.application_id }, msg.body || {});
    if (msg.path === "answers") { delete body.application_id; }
    await touchTask();
    const data = await api(path, { method: "POST", body, retries: 1 });
    return { ok: true, data };
  }
  if (type === "cs:screenshot") {
    return { ok: true, b64: await captureTab(tabId) };
  }
  if (type === "cs:resume") {
    const url = msg.url || (rec.task.resume && rec.task.resume.download_url);
    const file = await fetchResume(url);
    if (!file.filename) file.filename = (rec.task.resume && rec.task.resume.filename) || "resume.pdf";
    return { ok: true, file };
  }
  if (type === "cs:done") {
    if (rec.kind !== "apply") return { ok: false, error: "not an apply task" };
    const o = msg.outcome || {};
    if (o.state === "submitted") {
      const extra = { note: o.note, external_ref: o.external_ref, log: o.log };
      if (o.screenshot !== false) extra.screenshot_b64 = await captureTab(tabId);
      await finishTask("submitted", extra);
    } else if (o.state === "skipped") {
      await finishTask("skipped", { note: o.note, log: o.log });
    } else if (o.state === "failed") {
      if ((rec.attempts || 0) + 1 < MAX_ATTEMPTS && o.retry !== false) await retryOrFail(o.note || "adapter error");
      else await finishTask("failed", { note: o.note, log: o.log || [], closeTab: false });
    } else {
      return { ok: false, error: "unknown outcome" };
    }
    return { ok: true };
  }
  if (type === "cs:navigating") {
    // The adapter triggered a navigation and expects to continue on the next page.
    rec.awaitingReady = true;
    rec.lastProgressAt = Date.now();
    rec.humanWait = false;
    await setState({ task: rec });
    return { ok: true };
  }
  if (type === "cs:pause") {
    await setState({ paused: true, pauseReason: "paused from the in-page panel" });
    await addLog("Paused from the in-page panel");
    await finishTask("skipped", { note: "paused by user from the panel", closeTab: false });
    return { ok: true };
  }
  return { ok: false, error: "unknown message " + type };
}

function publicState(st) {
  return {
    paired: !!st.token,
    apiBase: st.apiBase,
    appUrl: st.appUrl,
    user: st.user,
    running: st.running,
    paused: st.paused,
    pauseReason: st.pauseReason,
    serverEnabled: st.serverEnabled,
    status: effectiveStatus(st),
    lastSeen: st.lastSeen,
    nextAllowedAt: st.nextAllowedAt,
    paceSeconds: st.paceSeconds,
    me: st.me,
    appliedToday: st.appliedToday && st.appliedToday.date === todayKey() ? st.appliedToday.count : 0,
    foregroundTabs: st.foregroundTabs,
    task: st.task ? { kind: st.task.kind, job: st.task.task && st.task.task.job, humanWait: st.task.humanWait, hitl: st.task.hitl, tabId: st.task.tabId } : null,
    log: (st.log || []).slice(-10),
    version: EXT_VERSION
  };
}

/* ------------------------------------------------------------------ pairing */

async function pair(code, apiBase) {
  const base = (apiBase || DEFAULT_API_BASE).replace(/\/$/, "");
  await setState({ apiBase: base });
  const body = { code: String(code || "").trim().toUpperCase(), extension_id: chrome.runtime.id, version: EXT_VERSION, name: "Chrome" };
  let r;
  try {
    r = await api("/api/ext/pair", { method: "POST", body, auth: false, retries: 0 });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (!r || !r.device_token) return { ok: false, error: "server did not return a device token" };
  await setState({ token: r.device_token, user: r.user || null, appUrl: r.app_url || base, running: false, paused: false, task: null });
  await addLog("Paired as " + ((r.user && r.user.email) || "user"));
  try { await refreshMe(); } catch (e) { await addLog("GET /me failed after pairing: " + e.message, "warn"); }
  await ensureAlarm();
  await refreshBadge();
  return { ok: true, user: r.user, appUrl: r.app_url || base };
}

/* ------------------------------------------------------------------ misc */

/** Run a tick soon (within this worker's lifetime); the alarm remains the safety net. */
function scheduleSoonTick(ms) {
  setTimeout(() => tick().catch((e) => addLog("tick error: " + e.message, "error")), ms);
}

// Kick the loop when the worker wakes up for any reason.
ensureAlarm().then(refreshBadge).catch(() => {});
