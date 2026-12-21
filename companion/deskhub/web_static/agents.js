// The Agents page: Orca agent sessions from every paired Mac, and pairing them.
// Loaded after app.js and pad.js; uses their state (S, send, render, icon, esc...).
"use strict";

PAGE_ICONS.agents = "smart_toy";
const AG_LABEL = { needs: "needs you", working: "working", error: "error", interrupted: "interrupted", done: "done", idle: "idle" };
const AG_ICON = { claude: "auto_awesome", codex: "terminal", opencode: "code", pi: "psychology" };
let agFilter = localStorage.getItem("deskhub.agents.filter") || "";   // "", "needs", "working", "done"
let agPairing = false;          // a pairing request is on its way
let agShowMacs = false;
let agNeedsSeen = -1;

function agAge(ts) {
  if (!ts) return "";
  const s = Math.max(0, now() - ts);
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}

function agCard(s, many) {
  const ic = AG_ICON[String(s.agent).toLowerCase()] || "smart_toy";
  return `<div class="ag-card st-${esc(s.status)}">
    <div class="ag-top">${icon(ic)}<span class="ag-st">${esc(AG_LABEL[s.status] || s.status)}</span>
      ${many ? `<span class="ag-host ellipsis">${esc(s.host)}</span>` : ""}<span class="grow"></span><span class="ag-age">${agAge(s.updated)}</span></div>
    <div class="ag-ticket ellipsis">${esc(s.ticket)}</div>
    <div class="ag-title">${esc(s.title)}</div>
    <div class="ag-preview">${esc(s.preview || "—")}</div></div>`;
}

function agMacs(a) {
  const hosts = a?.hosts || [];
  const res = S.orca_result && now() - S.orca_result.at < 30 ? S.orca_result : null;
  return `<div class="card ag-macs">
    <h3>Paired Macs</h3>
    ${hosts.length ? hosts.map((h) => `<div class="row ag-mac">
        <span class="p-dot ${h.online ? "on" : ""}"></span><b class="grow ellipsis">${esc(h.name)}</b>
        <span class="small muted ellipsis">${h.online ? `${h.count} session${h.count === 1 ? "" : "s"}` : esc(h.error || "connecting…")}</span>
        ${h.source === "page" ? `<button class="btn" data-orca-remove="${esc(h.name)}">Remove</button>` : `<span class="chip">config.toml</span>`}</div>`).join("")
      : `<p class="muted">No Macs paired yet.</p>`}
    <form id="orca-pair" class="ag-form" autocomplete="off">
      <ol class="muted small">
        <li>On the Mac, open Orca and choose to pair a phone (or run <code>orca pair --mobile</code> in a terminal).</li>
        <li>Copy the <code>orca://pair?code=…</code> link, then paste it below. Copying on the Mac and pasting on the iPad works with Universal Clipboard.</li>
      </ol>
      <div class="row"><input name="name" placeholder="Name, like Studio Mac" maxlength="40">
        <input name="link" class="grow" placeholder="orca://pair?code=…" spellcheck="false" autocapitalize="off">
        <button class="btn primary" ${agPairing ? "disabled" : ""}>${agPairing ? "Pairing…" : "Pair"}</button></div>
      ${res ? `<div class="small ${res.ok ? "" : "warn"}">${esc(res.text)}</div>` : ""}
      <div class="dim small">Desk Hub connects to each Mac over your network, like Orca's phone app, and only reads the session list. Your phone stays paired.</div>
    </form></div>`;
}

PAGES.agents = () => {
  const a = S.agents;
  if (!a) return empty("smart_toy", "Waiting for the companion");
  const list = a.sessions || [];
  const c = a.counts || {};
  const many = (a.hosts || []).length > 1;
  const shown = list.filter((s) => !agFilter || s.status === agFilter || (agFilter === "done" && s.status === "idle"));
  // Named groups first, most urgent first; everything without a group last.
  const groups = new Map();
  shown.forEach((s) => { const g = s.group || ""; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(s); });
  const rank = { needs: 0, error: 1, working: 2, interrupted: 3, done: 4, idle: 5 };
  const order = [...groups.keys()].sort((x, y) => (x === "") - (y === "") || Math.min(...groups.get(x).map((s) => rank[s.status] ?? 9)) - Math.min(...groups.get(y).map((s) => rank[s.status] ?? 9)) || x.localeCompare(y));
  const stat = (k, n, label) => `<button class="ag-stat ${k} ${agFilter === k ? "on" : ""}" data-ag-filter="${k}"><b>${n || 0}</b><span>${label}</span></button>`;
  const offline = (a.hosts || []).filter((h) => !h.online);
  const body = !(a.hosts || []).length ? "" : !list.length
    ? `<div class="muted ag-none">No agent sessions on ${many ? "your Macs" : esc(a.hosts[0].name)} right now.</div>`
    : order.map((g) => `<section class="ag-group"><h3><span>${esc(g || (order.length > 1 ? "Everything else" : "Sessions"))}</span><span class="chip">${groups.get(g).length}</span></h3>
        <div class="ag-cards">${groups.get(g).map((s) => agCard(s, many)).join("")}</div></section>`).join("");
  return `<div class="agents">
    <div class="ag-stats">${stat("working", c.working, "Working")}${stat("needs", c.needs, "Needs you")}${stat("done", (c.done || 0) + (c.idle || 0), "Done")}
      <button class="ag-stat macs ${agShowMacs || !(a.hosts || []).length ? "on" : ""}" data-ag-macs>${icon("computer")}<span>${(a.hosts || []).length} Mac${(a.hosts || []).length === 1 ? "" : "s"}${offline.length ? ` · ${offline.length} offline` : ""}</span></button></div>
    ${agShowMacs || !(a.hosts || []).length ? agMacs(a) : ""}
    ${body}</div>`;
};

afterRender.agents = () => {
  const f = $("#orca-pair");
  if (f && !f.onsubmit) f.onsubmit = (e) => {
    e.preventDefault();
    const link = f.link.value.trim();
    if (!link) return f.link.focus();
    agPairing = true;
    send({ type: "orca_pair", name: f.name.value.trim(), link });
    f.link.value = "";
    render(true);
  };
};

document.addEventListener("click", (e) => {
  const fb = e.target.closest("[data-ag-filter]");
  if (fb) { agFilter = agFilter === fb.dataset.agFilter ? "" : fb.dataset.agFilter; localStorage.setItem("deskhub.agents.filter", agFilter); return render(true); }
  if (e.target.closest("[data-ag-macs]")) { agShowMacs = !agShowMacs; return render(true); }
  const rm = e.target.closest("[data-orca-remove]");
  if (rm && confirm(`Stop showing ${rm.dataset.orcaRemove}'s sessions?`)) send({ type: "orca_remove", name: rm.dataset.orcaRemove });
  if (e.target.closest("[data-go-agents]")) go("agents");
});

// Pairing answers, and a chime when a session starts needing you.
const agOnMessage = onMessage;
onMessage = function (m) {
  if (m.type === "orca_result") { if (agPairing && m.ok) agShowMacs = true; agPairing = false; }
  agOnMessage(m);
  if (m.type === "agents") {
    const n = m.counts?.needs || 0;
    if (agNeedsSeen >= 0 && n > agNeedsSeen) beep();
    agNeedsSeen = n;
    if (page === "pad") schedule();
  }
};

// The Pad page's header shows how many sessions need you.
const agPadHead = PAGES.pad;
PAGES.pad = () => {
  const html = agPadHead();
  const n = S.agents?.counts?.needs || 0;
  if (!S.agents?.hosts?.length) return html;
  const badge = `<button class="p-needs ${n ? "on" : ""}" data-go-agents>${icon("smart_toy")}<span>${n ? `${n} need${n === 1 ? "s" : ""} you` : "agents ok"}</span></button>`;
  return html.replace('<span class="grow"></span>', `<span class="grow"></span>${badge}`);
};
