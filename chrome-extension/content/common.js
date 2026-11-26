/*
 * AutoJopps content-script toolkit. Loaded before every portal adapter.
 * Exposes a single global `AJ` with DOM helpers, messaging to the background and the in-page panel.
 * Works on React / Next pages (native value setters + synthetic events) and plain HTML forms.
 * No external dependencies, no eval, no inline scripts (CSP-clean).
 */
(function () {
  "use strict";
  if (globalThis.AJ) return; // already loaded in this frame

  /* ------------------------------------------------------------------ timing */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Sleep ms +- pct (default 30 %) to look less mechanical. */
  const jitter = (ms, pct = 0.3) => sleep(Math.max(0, Math.round(ms * (1 - pct + Math.random() * 2 * pct))));

  class TimeoutError extends Error { constructor(m) { super(m || "timeout"); this.name = "TimeoutError"; } }
  class HumanSkip extends Error { constructor(m) { super(m || "skipped by user"); this.name = "HumanSkip"; } }
  class HumanPause extends Error { constructor(m) { super(m || "paused by user"); this.name = "HumanPause"; } }

  /** Poll `pred` until it returns a truthy value. Resolves that value, rejects with TimeoutError. */
  async function waitFor(pred, { timeout = 15000, interval = 300, label = "" } = {}) {
    const t0 = Date.now();
    for (;;) {
      let v;
      try { v = await pred(); } catch { v = null; }
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new TimeoutError("waitFor timeout" + (label ? ": " + label : ""));
      await sleep(interval);
    }
  }

  /** Wait for the first of several named predicates. Resolves {name, value}. */
  async function waitForAny(conds, { timeout = 15000, interval = 300 } = {}) {
    return waitFor(async () => {
      for (const c of conds) {
        let v;
        try { v = await c.pred(); } catch { v = null; }
        if (v) return { name: c.name, value: v };
      }
      return null;
    }, { timeout, interval, label: conds.map((c) => c.name).join("|") });
  }

  /* ------------------------------------------------------------------ DOM queries */

  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();

  function visible(el) {
    if (!el || !(el instanceof Element)) return false;
    if (el.closest("[hidden],[aria-hidden='true']")) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    return true;
  }

  /** querySelectorAll that also descends into open shadow roots. */
  function qa(selector, root = document) {
    const out = [];
    const walk = (node) => {
      let list = [];
      try { list = node.querySelectorAll(selector); } catch { list = []; }
      for (const el of list) out.push(el);
      let all = [];
      try { all = node.querySelectorAll("*"); } catch { all = []; }
      for (const el of all) if (el.shadowRoot && !el.classList.contains("aj-host")) walk(el.shadowRoot);
    };
    walk(root);
    return out;
  }
  const q = (selector, root = document) => qa(selector, root)[0] || null;
  const qv = (selector, root = document) => qa(selector, root).filter(visible);

  const text = (el) => norm(el ? (el.innerText != null && visible(el) ? el.innerText : el.textContent) : "");
  /** Text of the page body, cheap enough to call in polls. */
  const pageText = () => norm(document.body ? document.body.innerText : "");
  const extractText = (selector, root = document) => text(q(selector, root));

  function toRegex(m) {
    if (m instanceof RegExp) return m;
    return new RegExp("^\\s*" + String(m).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$", "i");
  }

  /** First visible element matching `selector` whose own text matches `match` (RegExp or exact string). */
  function byText(selector, match, root = document) {
    return allByText(selector, match, root)[0] || null;
  }
  function allByText(selector, match, root = document) {
    const re = toRegex(match);
    const out = [];
    for (const el of qa(selector, root)) {
      if (!visible(el)) continue;
      const t = text(el) || norm(el.getAttribute("aria-label")) || norm(el.value);
      if (re.test(t)) out.push(el);
    }
    // Prefer the innermost matches (a button over the div that wraps it).
    return out.filter((el) => !out.some((o) => o !== el && el.contains(o)));
  }

  const CLICKABLE = "button, a, input[type=button], input[type=submit], [role=button], [role=link], [role=menuitem], [role=tab], [role=option], label, li, span, div";
  /** A visible clickable control whose text matches (buttons/links first, then anything). */
  function clickableByText(match, root = document) {
    return byText("button, a, input[type=button], input[type=submit], [role=button], [role=link]", match, root)
      || byText(CLICKABLE, match, root);
  }

  /* ------------------------------------------------------------------ labels & fields */

  /** Best-effort human label for a control. */
  function labelFor(el) {
    if (!el) return "";
    const tryText = (s) => norm(s);
    if (el.id) {
      const lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lab && text(lab)) return text(lab);
    }
    const aria = el.getAttribute("aria-label");
    if (aria) return tryText(aria);
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const t = lb.split(/\s+/).map((id) => text(document.getElementById(id))).filter(Boolean).join(" ");
      if (t) return t;
    }
    const wrap = el.closest("label");
    if (wrap) {
      const clone = wrap.cloneNode(true);
      clone.querySelectorAll("input,select,textarea").forEach((n) => n.remove());
      const t = norm(clone.textContent);
      if (t) return t;
    }
    // Field groups: fieldset legend, or a preceding label/heading inside the nearest container.
    const group = el.closest("fieldset");
    if (group) { const lg = group.querySelector("legend"); if (lg && text(lg)) return text(lg); }
    let node = el;
    for (let depth = 0; depth < 4 && node && node.parentElement; depth++) {
      node = node.parentElement;
      const cand = node.querySelector("label, legend, h1, h2, h3, h4, h5, h6, [class*='label' i], [class*='question' i], [class*='title' i]");
      if (cand && !cand.contains(el) && text(cand)) return text(cand);
      const prev = node.previousElementSibling;
      if (prev && text(prev) && text(prev).length < 200) return text(prev);
    }
    return tryText(el.getAttribute("placeholder")) || tryText(el.getAttribute("name")) || "";
  }

  /**
   * Find a form control by label text, placeholder, name, id or aria-label.
   * `spec` may be a string (matched against all of them) or {label, placeholder, name, id, aria, type}.
   */
  function findField(spec, root = document) {
    const s = typeof spec === "string" ? { any: spec } : spec || {};
    const controls = qa("input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea, [contenteditable='true'], [role=combobox], [role=textbox]", root)
      .filter((el) => visible(el) || el.type === "file");
    const match = (val, m) => {
      if (!m || val == null) return false;
      const re = m instanceof RegExp ? m : new RegExp(String(m).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      return re.test(String(val));
    };
    const score = (el) => {
      let sc = 0;
      if (s.type && (el.getAttribute("type") || el.tagName.toLowerCase()) !== s.type) return -1;
      if (s.id && el.id === s.id) sc += 10;
      if (s.name && el.getAttribute("name") === s.name) sc += 8;
      const lab = labelFor(el);
      if (s.label && match(lab, s.label)) sc += 6;
      if (s.placeholder && match(el.getAttribute("placeholder"), s.placeholder)) sc += 5;
      if (s.aria && match(el.getAttribute("aria-label"), s.aria)) sc += 5;
      if (s.any) {
        if (match(el.id, s.any) || match(el.getAttribute("name"), s.any)) sc += 4;
        if (match(lab, s.any) || match(el.getAttribute("placeholder"), s.any) || match(el.getAttribute("aria-label"), s.any)) sc += 4;
      }
      return sc;
    };
    let best = null, bestScore = 0;
    for (const el of controls) {
      const sc = score(el);
      if (sc > bestScore) { best = el; bestScore = sc; }
    }
    return best;
  }

  /* ------------------------------------------------------------------ setting values */

  function nativeSetter(el) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const d = Object.getOwnPropertyDescriptor(proto, "value");
    return d && d.set ? d.set : null;
  }

  function fire(el, type, init = {}) {
    const Ctor = type === "input" || type === "beforeinput" ? InputEvent : type.startsWith("key") ? KeyboardEvent : Event;
    el.dispatchEvent(new Ctor(type, Object.assign({ bubbles: true, cancelable: true, composed: true }, init)));
  }

  /** Set a value so React/Vue/Angular notice it. Handles inputs, textareas, selects and contenteditable. */
  function setNativeValue(el, value) {
    const v = value == null ? "" : String(value);
    if (el.isContentEditable || el.getAttribute("contenteditable") === "true") {
      el.focus();
      el.textContent = v;
      fire(el, "input", { inputType: "insertText", data: v });
      return;
    }
    const setter = nativeSetter(el);
    if (setter) setter.call(el, v); else el.value = v;
    fire(el, "input", { inputType: "insertText", data: v });
    fire(el, "change");
  }

  /** Focus, type (set) a value and blur, with the events frameworks expect. */
  async function typeInto(el, value) {
    scrollTo(el);
    try { el.focus(); } catch { /* ignore */ }
    fire(el, "focus");
    // Clear first so controlled inputs re-render from empty.
    if (!el.isContentEditable) { const setter = nativeSetter(el); if (setter) setter.call(el, ""); fire(el, "input"); }
    setNativeValue(el, value);
    fire(el, "keyup", { key: "Tab" });
    fire(el, "blur");
    await sleep(60);
  }

  /** Match option by exact value / text, then case-insensitive, then "contains". */
  function matchOption(options, value) {
    const want = norm(value).toLowerCase();
    if (!want) return null;
    const list = Array.from(options).map((o) => ({ o, v: norm(o.value).toLowerCase(), t: norm(o.textContent || o.label).toLowerCase() }));
    return (list.find((x) => x.v === want || x.t === want)
      || list.find((x) => x.t.startsWith(want) || x.v.startsWith(want))
      || list.find((x) => x.t.includes(want) || want.includes(x.t) && x.t.length > 1)
      || null);
  }

  /** Choose an option on a <select>; returns the chosen option text or null. */
  function selectOption(sel, value) {
    const m = matchOption(sel.options, value);
    if (!m) return null;
    const setter = nativeSetter(sel);
    if (setter) setter.call(sel, m.o.value); else sel.value = m.o.value;
    m.o.selected = true;
    fire(sel, "input");
    fire(sel, "change");
    return norm(m.o.textContent);
  }

  /** Check/uncheck a checkbox or radio through a real click (React listens to click). */
  function setChecked(el, on = true) {
    if (!!el.checked === !!on) return;
    scrollTo(el);
    el.click();
    if (!!el.checked !== !!on) { el.checked = !!on; fire(el, "input"); fire(el, "change"); }
  }

  /** Pick a radio within a group (same name or same container) whose label matches value. */
  function chooseRadio(group, value) {
    const radios = Array.isArray(group) ? group : qa("input[type=radio]", group);
    const want = norm(value).toLowerCase();
    const scored = radios.map((r) => ({ r, l: labelFor(r).toLowerCase(), v: norm(r.value).toLowerCase() }));
    const hit = scored.find((x) => x.l === want || x.v === want) || scored.find((x) => x.l.includes(want) || want.includes(x.l) && x.l);
    if (!hit) return false;
    setChecked(hit.r, true);
    return true;
  }

  function scrollTo(el) {
    try { el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); } catch { /* ignore */ }
  }

  /** Human-like click: scroll into view, pointer events, then .click(). */
  async function click(el) {
    if (!el) throw new Error("click: no element");
    scrollTo(el);
    await sleep(80);
    const r = el.getBoundingClientRect();
    const init = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    for (const t of ["pointerover", "mouseover", "pointerdown", "mousedown"]) el.dispatchEvent(new (t.startsWith("pointer") ? PointerEvent : MouseEvent)(t, Object.assign({ bubbles: true, cancelable: true, composed: true }, init)));
    try { el.focus(); } catch { /* ignore */ }
    for (const t of ["pointerup", "mouseup"]) el.dispatchEvent(new (t.startsWith("pointer") ? PointerEvent : MouseEvent)(t, Object.assign({ bubbles: true, cancelable: true, composed: true }, init)));
    el.click();
    await sleep(120);
  }

  /** Attach a file (from base64) to an <input type=file>. */
  function attachFile(input, { b64, filename, type }) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], filename || "resume.pdf", { type: type || "application/octet-stream" });
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    fire(input, "input");
    fire(input, "change");
    return file;
  }

  /* ------------------------------------------------------------------ form introspection (for /assist/map-fields) */

  function controlType(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === "select") return "select";
    if (tag === "textarea" || el.isContentEditable) return "textarea";
    const t = (el.getAttribute("type") || "text").toLowerCase();
    if (["email", "tel", "number", "radio", "checkbox", "file", "date"].includes(t)) return t;
    if (t === "url" || t === "search" || t === "password") return "text";
    return "text";
  }

  /**
   * Collect fillable fields in `root` as the contract's field objects. Radio groups collapse into one
   * field with options. Returns [{key, label, type, options, required, placeholder, name, autocomplete, el, els}].
   */
  function collectFields(root = document) {
    const controls = qa("input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]), select, textarea, [contenteditable='true'][role=textbox], [contenteditable='true']", root)
      .filter((el) => (visible(el) || el.type === "file") && !el.disabled && !el.closest(".aj-host") && !el.readOnly);
    const fields = [];
    const radioGroups = new Map();
    let i = 0;
    for (const el of controls) {
      const type = controlType(el);
      if (type === "password") continue; // never
      if (type === "radio") {
        const key = el.name || labelFor(el.closest("fieldset") || el.parentElement);
        if (!radioGroups.has(key)) {
          const f = { key: "f" + (i++), label: "", type: "radio", options: [], required: el.required, name: el.name || "", els: [] };
          radioGroups.set(key, f);
          fields.push(f);
        }
        const g = radioGroups.get(key);
        g.els.push(el);
        g.options.push(labelFor(el) || el.value);
        continue;
      }
      const f = {
        key: "f" + (i++), label: labelFor(el), type,
        required: !!el.required || el.getAttribute("aria-required") === "true",
        placeholder: el.getAttribute("placeholder") || "", name: el.getAttribute("name") || "",
        autocomplete: el.getAttribute("autocomplete") || "", el
      };
      if (type === "select") f.options = Array.from(el.options).map((o) => norm(o.textContent)).filter((t) => t && !/^(select|choose|--)/i.test(t));
      fields.push(f);
    }
    for (const g of radioGroups.values()) {
      const fs = g.els[0].closest("fieldset");
      const lg = fs && fs.querySelector("legend");
      g.label = (lg && text(lg)) || labelFor(g.els[0].parentElement && g.els[0].parentElement.parentElement) || g.name;
    }
    return fields;
  }

  /** Serialise fields for the map-fields call (drops element references). */
  const fieldsForServer = (fields) => fields.map((f) => ({
    key: f.key, label: f.label, type: f.type, options: f.options, required: f.required,
    placeholder: f.placeholder, name: f.name, autocomplete: f.autocomplete
  }));

  /** Apply a value to a collected field. Returns true when something was set. */
  async function fillField(f, value) {
    if (value == null || value === "") return false;
    if (f.type === "radio") return chooseRadio(f.els, value) || chooseRadio(f.els, /^(yes|true)$/i.test(String(value)) ? "yes" : String(value));
    if (f.type === "checkbox") { setChecked(f.el, /^(yes|true|1|on)$/i.test(String(value))); return true; }
    if (f.type === "select") return !!selectOption(f.el, value);
    if (f.type === "file") return false; // handled by attachFile
    if (f.el.getAttribute("role") === "combobox" && f.el.tagName.toLowerCase() !== "select") {
      await typeInto(f.el, value);
      await sleep(500);
      const opt = byText("[role=option], li", new RegExp(String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
      if (opt) await click(opt);
      return true;
    }
    await typeInto(f.el, value);
    return true;
  }

  /* ------------------------------------------------------------------ messaging with the background */

  function send(type, payload = {}) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(Object.assign({ type }, payload), (r) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(r || { ok: false, error: "no reply" });
        });
      } catch (e) { resolve({ ok: false, error: e.message }); }
    });
  }

  const log = (line, level = "info") => { send("cs:log", { line, level }); if (AJ.panel) AJ.panel.log(line); };

  /** POST an application event via the background. `extra.screenshot=true` asks for a capture. */
  async function event(state, extra = {}) {
    const r = await send("cs:event", { event: Object.assign({ state }, extra) });
    return r && r.reply;
  }

  /** Proxied assist calls: "answer" | "map-fields" | "tailor" | "answers". Returns the data or null. */
  async function assist(path, body) {
    const r = await send("cs:assist", { path, body });
    if (!r || !r.ok) { log("assist/" + path + " failed: " + (r && r.error), "warn"); return null; }
    return r.data;
  }

  async function fetchResume(url) {
    const r = await send("cs:resume", { url });
    if (!r || !r.ok) throw new Error("resume download failed: " + (r && r.error));
    return r.file;
  }

  /* ------------------------------------------------------------------ the in-page panel (shadow DOM) */

  const PANEL_CSS = `
  :host { all: initial; }
  .wrap { position: fixed; right: 16px; bottom: 16px; width: 330px; max-width: calc(100vw - 32px); z-index: 2147483646;
          font: 13px/1.4 -apple-system, "Segoe UI", Roboto, Inter, Arial, sans-serif; color: #1b2430; }
  .wrap.left { right: auto; left: 16px; }
  .card { background: #fff; border: 1px solid #d6dee8; border-radius: 12px; box-shadow: 0 10px 30px rgba(16,24,40,.18); overflow: hidden; }
  .hd { display: flex; align-items: center; gap: 8px; padding: 9px 12px; background: #0E7A66; color: #fff; cursor: move; user-select: none; }
  .logo { width: 22px; height: 22px; border-radius: 50%; background: #fff; color: #0E7A66; font-weight: 800; font-size: 11px; display: grid; place-items: center; }
  .hd b { flex: 1; font-size: 13px; }
  .hd button { background: transparent; border: 0; color: #fff; cursor: pointer; font-size: 15px; padding: 0 4px; }
  .body { padding: 10px 12px; }
  .job { font-weight: 600; margin-bottom: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .status { color: #425466; min-height: 18px; }
  .status.human { color: #b4420f; font-weight: 600; }
  .ask { margin-top: 8px; padding: 9px 10px; background: #fff7ed; border: 1px solid #fed7aa; border-radius: 8px; }
  .ask .q { font-weight: 600; margin-bottom: 6px; }
  .ask .hint { color: #6b7a8c; font-size: 12px; margin-bottom: 6px; }
  .ask textarea, .ask input { width: 100%; box-sizing: border-box; border: 1px solid #c7d0da; border-radius: 6px; padding: 6px 8px; font: inherit; }
  .ask textarea { min-height: 54px; resize: vertical; }
  .opt { display: block; margin: 3px 0; cursor: pointer; }
  .btns { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
  .btn { border: 1px solid #c7d0da; background: #fff; border-radius: 7px; padding: 6px 10px; cursor: pointer; font: inherit; font-weight: 600; }
  .btn.primary { background: #0E7A66; border-color: #0E7A66; color: #fff; }
  .btn.warn { color: #b4420f; }
  .log { margin-top: 8px; max-height: 84px; overflow: auto; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11px; color: #6b7a8c; border-top: 1px dashed #e3e8ef; padding-top: 6px; }
  .log div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .min .body { display: none; }
  .hidden { display: none; }
  `;

  class Panel {
    constructor() {
      this.host = document.createElement("div");
      this.host.className = "aj-host";
      this.host.setAttribute("data-autojopps", "panel");
      const root = this.host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = PANEL_CSS;
      root.appendChild(style);
      this.wrap = document.createElement("div");
      this.wrap.className = "wrap";
      this.wrap.innerHTML = `
        <div class="card">
          <div class="hd"><div class="logo">AJ</div><b>AutoJopps</b><button class="min" title="Minimise">–</button><button class="side" title="Move to other side">⇄</button></div>
          <div class="body">
            <div class="job"></div>
            <div class="status">Starting…</div>
            <div class="ask hidden"></div>
            <div class="btns"><button class="btn warn pause">Pause</button></div>
            <div class="log"></div>
          </div>
        </div>`;
      root.appendChild(this.wrap);
      this.$ = (s) => this.wrap.querySelector(s);
      this.$(".min").addEventListener("click", () => this.wrap.classList.toggle("min"));
      this.$(".side").addEventListener("click", () => this.wrap.classList.toggle("left"));
      this.$(".pause").addEventListener("click", () => this._pause());
      this._drag();
      this.lines = [];
      this.pending = null;
      (document.body || document.documentElement).appendChild(this.host);
    }

    _drag() {
      const hd = this.$(".hd");
      let start = null;
      hd.addEventListener("pointerdown", (e) => {
        if (e.target.tagName === "BUTTON") return;
        const r = this.wrap.getBoundingClientRect();
        start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };
        hd.setPointerCapture(e.pointerId);
      });
      hd.addEventListener("pointermove", (e) => {
        if (!start) return;
        const left = Math.max(0, Math.min(innerWidth - 60, start.left + e.clientX - start.x));
        const top = Math.max(0, Math.min(innerHeight - 40, start.top + e.clientY - start.y));
        Object.assign(this.wrap.style, { left: left + "px", top: top + "px", right: "auto", bottom: "auto" });
      });
      hd.addEventListener("pointerup", () => { start = null; });
    }

    setJob(title, company) { this.$(".job").textContent = [title, company].filter(Boolean).join(" · "); }
    setStatus(s, human = false) { const el = this.$(".status"); el.textContent = s; el.classList.toggle("human", !!human); }
    log(line) {
      this.lines.push(new Date().toTimeString().slice(0, 5) + " " + line);
      this.lines = this.lines.slice(-30);
      const box = this.$(".log");
      box.innerHTML = "";
      for (const l of this.lines.slice(-6)) { const d = document.createElement("div"); d.textContent = l; box.appendChild(d); }
      box.scrollTop = box.scrollHeight;
    }
    show() { this.host.style.display = ""; }
    hide() { this.host.style.display = "none"; }
    remove() { this.host.remove(); }

    /** Move the panel away if it covers `el` (e.g. the portal's own submit button). */
    avoid(el) {
      if (!el) return;
      try {
        const a = el.getBoundingClientRect(), b = this.wrap.getBoundingClientRect();
        const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        if (overlap) {
          this.wrap.classList.toggle("left");
          const c = this.wrap.getBoundingClientRect();
          if (a.left < c.right && a.right > c.left && a.top < c.bottom && a.bottom > c.top) this.wrap.classList.add("min");
        }
      } catch { /* ignore */ }
    }

    _pause() {
      if (this.pending) this.pending.reject(new HumanPause());
      this.setStatus("Paused. The agent will not open more jobs.");
      send("cs:pause");
    }

    /**
     * Ask the human. Resolves {value, source:"human"} on Continue, {source:"page", value} when `until()`
     * becomes truthy (user completed the step in the page), rejects HumanSkip on Skip / HumanPause on Pause.
     * `kind`: login|otp|captcha|question|approve|external|blocked. `options` renders radios; otherwise a
     * text box unless `kind` is login/approve/external (no input needed).
     */
    ask({ kind, question, options, hint, until, pollMs = 1000, placeholder }) {
      this.show();
      this.wrap.classList.remove("min");
      if (this.pending) this.pending.reject(new HumanSkip("superseded"));
      const box = this.$(".ask");
      box.classList.remove("hidden");
      box.innerHTML = "";
      const qEl = document.createElement("div"); qEl.className = "q"; qEl.textContent = question || "Your input is needed"; box.appendChild(qEl);
      if (hint) { const h = document.createElement("div"); h.className = "hint"; h.textContent = hint; box.appendChild(h); }
      let getValue = () => "";
      const needsInput = !["login", "approve", "external", "blocked"].includes(kind);
      if (options && options.length) {
        const name = "aj-opt-" + Date.now();
        for (const o of options) {
          const lab = document.createElement("label"); lab.className = "opt";
          const r = document.createElement("input"); r.type = "radio"; r.name = name; r.value = o;
          lab.appendChild(r); lab.appendChild(document.createTextNode(" " + o)); box.appendChild(lab);
        }
        const other = document.createElement("input"); other.placeholder = "Or type another answer"; box.appendChild(other);
        getValue = () => { const c = box.querySelector("input[type=radio]:checked"); return norm(other.value) || (c ? c.value : ""); };
      } else if (needsInput) {
        const ta = document.createElement(kind === "otp" || kind === "captcha" ? "input" : "textarea");
        ta.placeholder = placeholder || (kind === "otp" ? "Type the OTP here, or enter it in the page" : kind === "captcha" ? "Type the word here, or enter it in the page" : "Type your answer");
        box.appendChild(ta);
        getValue = () => norm(ta.value);
        setTimeout(() => { try { ta.focus(); } catch { /* ignore */ } }, 50);
      }
      const btns = document.createElement("div"); btns.className = "btns";
      const cont = document.createElement("button"); cont.className = "btn primary"; cont.textContent = kind === "approve" ? "Approve & submit" : "Continue";
      const skip = document.createElement("button"); skip.className = "btn"; skip.textContent = "Skip this job";
      const pause = document.createElement("button"); pause.className = "btn warn"; pause.textContent = "Pause";
      btns.append(cont, skip, pause); box.appendChild(btns);
      this.setStatus(({ login: "Please sign in (I never type passwords)", otp: "OTP needed", captcha: "Human check needed", question: "A question needs your answer",
        approve: "Waiting for your approval", external: "External site: your call", blocked: "Page blocked" })[kind] || "Your help is needed", true);

      return new Promise((resolve, reject) => {
        let timer = null;
        const done = (fn, v) => { clearInterval(timer); this.pending = null; box.classList.add("hidden"); box.innerHTML = ""; this.setStatus("Working…"); fn(v); };
        this.pending = { reject: (e) => done(reject, e) };
        cont.addEventListener("click", () => {
          const value = getValue();
          if (needsInput && !value && kind !== "question") { qEl.style.color = "#b4420f"; return; }
          done(resolve, { value, source: "human" });
        });
        skip.addEventListener("click", () => done(reject, new HumanSkip()));
        pause.addEventListener("click", () => { done(reject, new HumanPause()); send("cs:pause"); });
        if (typeof until === "function") {
          timer = setInterval(async () => {
            let v = null;
            try { v = await until(); } catch { v = null; }
            if (v) done(resolve, { value: v, source: "page" });
          }, pollMs);
        }
      });
    }
  }

  /* ------------------------------------------------------------------ misc helpers */

  const hostIs = (...hosts) => hosts.some((h) => location.host === h || location.host.endsWith("." + h));
  const absUrl = (href) => { try { return new URL(href, location.href).href; } catch { return href || ""; } };
  const normalizeQ = (s) => norm(s).toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();

  /** Look up a remembered answer locally (task.answers) by normalised question similarity. */
  function localAnswer(answers, question) {
    const nq = normalizeQ(question);
    if (!nq || !Array.isArray(answers)) return null;
    let best = null, score = 0;
    for (const a of answers) {
      if (!a || !a.question) continue;
      const A = new Set(nq.split(" ")), B = new Set(normalizeQ(a.question).split(" "));
      const inter = [...A].filter((w) => B.has(w)).length;
      const s = inter / Math.max(1, new Set([...A, ...B]).size);
      if (s > score) { score = s; best = a; }
    }
    return score >= 0.8 ? best.answer : null;
  }

  /** Does the page look like a login screen? (password field visible, or login-ish heading/URL). */
  function looksLikeLogin() {
    if (qv("input[type=password]").length) return true;
    if (/\/(login|signin|sign-in|nlogin|account\/login)/i.test(location.pathname)) return true;
    return false;
  }
  function looksLikeCaptcha() {
    if (q("iframe[src*='recaptcha'], iframe[src*='hcaptcha'], iframe[src*='captcha'], .g-recaptcha, [data-sitekey], #px-captcha, iframe[src*='challenges.cloudflare']")) return true;
    return /verify you are human|are you a robot|unusual traffic|security check/i.test(pageText().slice(0, 4000));
  }
  function looksLikeOtp() {
    return !!(findField({ label: /\botp\b|one.time (pass)?code|verification code/i }) || /enter (the )?otp|one-time password|verification code/i.test(pageText().slice(0, 3000)));
  }

  /** Resolve a screening question: memory -> assist/answer -> human; remembers human answers. */
  async function resolveQuestion(ctx, { question, options, field_type, required = true }) {
    const local = localAnswer(ctx.task.answers, question);
    if (local) return { answer: local, source: "memory" };
    const r = await assist("answer", { question, options: options && options.length ? options : undefined, field_type });
    if (r && r.answer && r.confident) return { answer: r.answer, source: r.source || "assist" };
    if (!required && !(r && r.answer)) return { answer: "", source: "none" };
    const hint = r && r.answer ? `Suggested: ${r.answer}` : undefined;
    await event("needs_human", { hitl: { kind: "question", question, options, hint }, note: "question needs human" });
    const h = await ctx.panel.ask({ kind: "question", question, options, hint });
    const answer = h.value || (r && r.answer) || "";
    if (answer) await assist("answers", { question, answer });
    await event("submitting", { note: "question answered by user" });
    return { answer, source: "human" };
  }

  globalThis.AJ = {
    sleep, jitter, waitFor, waitForAny, TimeoutError, HumanSkip, HumanPause,
    norm, visible, q, qa, qv, text, pageText, extractText, byText, allByText, clickableByText,
    labelFor, findField, setNativeValue, typeInto, selectOption, setChecked, chooseRadio, click, scrollTo, attachFile, fire,
    collectFields, fieldsForServer, fillField, controlType,
    send, log, event, assist, fetchResume,
    Panel, panel: null,
    hostIs, absUrl, normalizeQ, localAnswer, looksLikeLogin, looksLikeCaptcha, looksLikeOtp, resolveQuestion,
    adapters: {}
  };
})();
