/* AutoJopps options page. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const send = (type, payload = {}) => new Promise((resolve) => chrome.runtime.sendMessage(Object.assign({ type }, payload), (r) => resolve(r || { ok: false })));

  async function load() {
    const r = await send("ui:getState");
    if (!r.ok) return;
    const st = r.state;
    $("apiBase").value = st.apiBase || "http://localhost:8000";
    $("foregroundTabs").checked = st.foregroundTabs !== false;
    $("pairState").textContent = st.paired ? `Paired as ${(st.user && st.user.email) || "user"} · ${st.apiBase}` : "Not paired. Open the extension popup to pair.";
    $("unpairBtn").disabled = !st.paired;
    $("settingsLink").href = ((st.appUrl || st.apiBase || "").replace(/\/$/, "")) + "/app/settings";
  }

  $("saveBtn").addEventListener("click", async () => {
    await send("ui:setOptions", { apiBase: $("apiBase").value.trim() || "http://localhost:8000", foregroundTabs: $("foregroundTabs").checked });
    $("saved").textContent = "Saved";
    setTimeout(() => { $("saved").textContent = ""; }, 1500);
    load();
  });
  $("foregroundTabs").addEventListener("change", () => send("ui:setOptions", { foregroundTabs: $("foregroundTabs").checked }));
  $("unpairBtn").addEventListener("click", async () => {
    if (!confirm("Unpair this browser from AutoJopps?")) return;
    await send("ui:unpair");
    load();
  });
  $("settingsLink").addEventListener("click", (e) => { e.preventDefault(); chrome.tabs.create({ url: e.currentTarget.href }); });
  load();
})();
