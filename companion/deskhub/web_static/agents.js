// The Agents page: Orca agent sessions from every paired Mac, and pairing them.
// Loaded after app.js and pad.js; uses their state (S, send, render, icon, esc...).
"use strict";

PAGE_ICONS.agents = "smart_toy";
const AG_LABEL = { needs: "needs you", working: "working", error: "error", interrupted: "interrupted", done: "done", idle: "idle" };
const AG_ICON = { claude: "auto_awesome", codex: "terminal", opencode: "code", pi: "psychology" };
let agFilter = localStorage.getItem("deskhub.agents.filter") || "";   // "", "needs", "working", "done"
let agPairing = false;          // a pairing request is on its way
let agNeedsSeen = -1;

// How this browser lays the page out. Order and hidden rows are kept for each kind of row.
const AG_VIEW = { rows: "agent", split: true, compact: false, days: 0, order: {}, hidden: {} };
let agView = { ...AG_VIEW };
try { agView = { ...AG_VIEW, ...JSON.parse(localStorage.getItem("deskhub.agents.view") || "{}") }; } catch { /* keep the defaults */ }
function agSetView(change) {
  agView = { ...agView, ...change };
  localStorage.setItem("deskhub.agents.view", JSON.stringify(agView));
  agDialogUpdate();
  holdUntil = 0;
  render(true);
}
const AG_ROW = {
  agent: (s) => s.group || "",
  project: (s) => s.project || "",
  status: (s) => s.status,
  mac: (s) => s.host,
};
function agRowName(key) {
  if (agView.rows === "status") return AG_LABEL[key] || key;
  return key || (agView.rows === "agent" ? "Everything else" : "Other");
}
// Every row as [key, sessions], in the chosen order; rows never placed by hand come after.
function agRows(list) {
  const rows = agSplit(list, AG_ROW[agView.rows] || AG_ROW.agent);
  if (agView.rows === "agent") rows.sort(([x], [y]) => (y === "") - (x === ""));
  const order = agView.order[agView.rows] || [];
  const at = (k) => { const i = order.indexOf(k); return i < 0 ? order.length : i; };
  return rows.sort(([x], [y]) => at(x) - at(y));
}
const agHidden = () => agView.hidden[agView.rows] || [];

function agAge(ts) {
  if (!ts) return "";
  const s = Math.max(0, now() - ts);
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}

function agCard(s, many, project) {
  const ic = AG_ICON[String(s.agent).toLowerCase()] || "smart_toy";
  return `<div class="ag-card st-${esc(s.status)}">
    <div class="ag-top">${icon(ic)}<span class="ag-st">${esc(AG_LABEL[s.status] || s.status)}</span>
      ${many ? `<span class="ag-host ellipsis">${esc(s.host)}</span>` : ""}<span class="grow"></span><span class="ag-age">${agAge(s.updated)}</span></div>
    <div class="ag-ticket">${esc(s.ticket)}</div>
    <div class="ag-title">${esc(s.title)}</div>
    ${project && s.project ? `<div class="ag-where ellipsis">${esc(s.project)}</div>` : ""}
    <div class="ag-preview">${esc(s.preview || "—")}</div></div>`;
}

// Pairing lives in a dialog outside #page, so redraws never clear a link being typed.
function agDialog() {
  let d = $("#ag-dialog");
  if (d) return d;
  d = document.createElement("dialog");
  d.id = "ag-dialog";
  d.setAttribute("aria-label", "Agents page settings");
  d.innerHTML = `<div class="row"><h3 class="grow">Layout</h3>
      <button class="ag-icon" data-ag-close aria-label="Close">${icon("close")}</button></div>
    <form id="ag-view">
      <label class="row"><span class="grow">Rows</span><select name="rows">
        <option value="agent">One per agent</option><option value="project">One per project</option>
        <option value="status">One per status</option><option value="mac">One per Mac</option></select></label>
      <label class="row"><span class="grow">Hide sessions older than</span><select name="days">
        <option value="0">Never</option><option value="1">1 day</option><option value="3">3 days</option><option value="7">7 days</option></select></label>
      <label class="row"><span class="grow">Split rows by project</span><input type="checkbox" name="split"></label>
      <label class="row"><span class="grow">Compact cards</span><input type="checkbox" name="compact"></label>
    </form>
    <div id="ag-rows"></div>
    <div class="row"><span class="dim small grow">Saved in this browser. Sessions that need you always show.</span><button class="btn" data-ag-reset>Reset</button></div>
    <h3 class="ag-h">Paired Macs</h3>
    <div id="ag-hosts"></div>
    <form id="orca-pair" class="ag-form" autocomplete="off">
      <ol class="muted small">
        <li>On the Mac, open Orca and choose to pair a phone (or run <code>orca pair --mobile</code> in a terminal).</li>
        <li>Copy the <code>orca://pair?code=…</code> link, then paste it below. Copying on the Mac and pasting on the iPad works with Universal Clipboard.</li>
      </ol>
      <input name="name" placeholder="Name, like Studio Mac" aria-label="Name for this Mac" maxlength="40">
      <div class="row"><input name="link" class="grow" placeholder="orca://pair?code=…" aria-label="Pairing link" spellcheck="false" autocapitalize="off">
        <button class="btn primary">Pair</button></div>
      <div id="ag-result" class="small" role="status"></div>
      <div class="dim small">Desk Hub connects to each Mac over your network, like Orca's phone app, and only reads the session list. Your phone stays paired.</div>
    </form>`;
  document.body.append(d);
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); });      // a tap outside
  $("#ag-view").onchange = (e) => {
    const { name, type, checked, value } = e.target;
    if (name === "rows") agScrolled.clear();
    agSetView({ [name]: type === "checkbox" ? checked : name === "days" ? +value : value });
  };
  $("#orca-pair").onsubmit = (e) => {
    e.preventDefault();
    const f = e.target, link = f.link.value.trim();
    if (!link) return f.link.focus();
    agPairing = true;
    send({ type: "orca_pair", name: f.name.value.trim(), link });
    agDialogUpdate();
  };
  return d;
}

function agDialogUpdate() {
  if (!$("#ag-dialog")) return;
  const f = $("#ag-view");
  f.rows.value = agView.rows;
  f.days.value = agView.days;
  f.split.checked = agView.split && agView.rows !== "project";
  f.split.disabled = agView.rows === "project";
  f.compact.checked = agView.compact;
  const rows = agRows(S.agents?.sessions || []), off = agHidden();
  const rowsHtml = rows.map(([k, l], i) => {
    const n = esc(agRowName(k)), hide = off.includes(k);
    return `<div class="row ag-row ${hide ? "off" : ""}"><span class="grow ellipsis">${n}</span><span class="small muted">${l.length}</span>
      <button class="ag-icon" data-ag-move="-1" data-i="${i}" aria-label="Move ${n} up" ${i ? "" : "disabled"}>${icon("arrow_upward")}</button>
      <button class="ag-icon" data-ag-move="1" data-i="${i}" aria-label="Move ${n} down" ${i < rows.length - 1 ? "" : "disabled"}>${icon("arrow_downward")}</button>
      <button class="ag-icon" data-ag-hide data-i="${i}" aria-label="${hide ? "Show" : "Hide"} ${n}">${icon(hide ? "visibility_off" : "visibility")}</button></div>`;
  }).join("");
  const rl = $("#ag-rows");
  if (rl._last !== rowsHtml) { rl.innerHTML = rowsHtml; rl._last = rowsHtml; }
  const hosts = S.agents?.hosts || [];
  const html = hosts.map((h) => `<div class="row ag-mac">
      <span class="p-dot ${h.online ? "on" : ""}"></span><b class="grow ellipsis">${esc(h.name)}</b>
      <span class="small muted ellipsis">${h.online ? `${h.count} session${h.count === 1 ? "" : "s"}` : esc(h.error || "connecting…")}</span>
      ${h.source === "page" ? `<button class="btn" data-orca-remove="${esc(h.name)}">Remove</button>` : `<span class="chip">config.toml</span>`}</div>`).join("")
    || `<p class="muted">No Macs paired yet.</p>`;
  const el = $("#ag-hosts");
  if (el._last !== html) { el.innerHTML = html; el._last = html; }
  const btn = $("#orca-pair .btn"), res = $("#ag-result");
  btn.disabled = agPairing;
  btn.textContent = agPairing ? "Pairing…" : "Pair";
  const r = !agPairing && S.orca_result && now() - S.orca_result.at < 30 ? S.orca_result : null;
  res.textContent = r ? r.text : "";
  res.classList.toggle("warn", !!r && !r.ok);
}

const AG_RANK = { needs: 0, error: 1, working: 2, interrupted: 3, done: 4, idle: 5 };

// Split into [key, sessions] pairs, the most urgent first, then the most recent.
function agSplit(list, key) {
  const m = new Map();
  list.forEach((s) => { const k = key(s); if (!m.has(k)) m.set(k, []); m.get(k).push(s); });
  const top = (l) => Math.min(...l.map((s) => AG_RANK[s.status] ?? 9));
  const last = (l) => Math.max(...l.map((s) => s.updated || 0));
  return [...m].sort(([, x], [, y]) => top(x) - top(y) || last(y) - last(x));
}

// One swimlane: a row that scrolls sideways, its cards split by project.
function agLane(group, list, many, label) {
  const split = agView.split && agView.rows !== "project";
  const projects = split ? agSplit(list, (s) => s.project || "Other") : [["", list]];
  return `<section class="ag-lane"><div class="ag-lane-h"><h3>${esc(label)}</h3><span class="chip">${list.length}</span>
      ${projects.length > 1 ? `<div class="ag-jumps">${projects.map(([p, l], i) => `<button data-ag-jump="${i}">${esc(p)} <b>${l.length}</b></button>`).join("")}</div>` : ""}</div>
    <div class="ag-scroll" data-lane="${esc(group)}">${projects.map(([p, l]) => `<div class="ag-proj">
      ${split ? `<div class="ag-proj-h">${esc(p)}</div>` : ""}
      <div class="ag-cards">${l.map((s) => agCard(s, many && agView.rows !== "mac", !split && agView.rows !== "project")).join("")}</div></div>`).join("")}</div></section>`;
}

PAGES.agents = () => {
  const a = S.agents;
  if (!a) return empty("smart_toy", "Waiting for the companion");
  const hosts = a.hosts || [], list = a.sessions || [], c = a.counts || {};
  if (!hosts.length) return `<div class="empty">${icon("smart_toy")}<div>No Macs paired yet</div><button class="btn primary" data-ag-settings>Pair a Mac</button></div>`;
  const many = hosts.length > 1;
  const off = agHidden(), rowOf = AG_ROW[agView.rows] || AG_ROW.agent, oldest = agView.days ? now() - agView.days * 86400 : 0;
  // A session that needs you shows even when its row is hidden or it is old.
  const kept = list.filter((s) => s.status === "needs" || !(off.includes(rowOf(s)) || (s.updated && s.updated < oldest)));
  const shown = kept.filter((s) => !agFilter || s.status === agFilter || (agFilter === "done" && s.status === "idle"));
  const lanes = agRows(shown), out = list.length - kept.length;
  const stat = (k, n, label) => `<button class="ag-stat ${k} ${agFilter === k ? "on" : ""}" data-ag-filter="${k}"><b>${n || 0}</b><span>${label}</span></button>`;
  const offline = hosts.filter((h) => !h.online).length;
  const body = !list.length ? `<div class="muted ag-none">No agent sessions on ${many ? "your Macs" : esc(hosts[0].name)} right now.</div>`
    : !lanes.length ? `<div class="muted ag-none">Nothing here right now.</div>`
    : lanes.map(([g, l]) => agLane(g, l, many, agRowName(g))).join("");
  return `<div class="agents ${agView.compact ? "compact" : ""}">
    <div class="ag-stats">${stat("working", c.working, "Working")}${stat("needs", c.needs, "Needs you")}${stat("done", (c.done || 0) + (c.idle || 0), "Done")}
      <button class="ag-icon" data-ag-settings aria-label="Paired Macs${offline ? `, ${offline} offline` : ""}">${icon("settings")}${offline ? `<i></i>` : ""}</button></div>
    ${body}
    ${out ? `<button class="ag-out" data-ag-settings>${out} hidden by your layout</button>` : ""}</div>`;
};

// A redraw replaces the lanes, so put each one back where it was scrolled to.
const agScrolled = new Map();
afterRender.agents = () => {
  document.querySelectorAll("#page .ag-scroll").forEach((el) => {
    const x = agScrolled.get(el.dataset.lane) || 0;
    if (!el._ready) { el._ready = true; if (x) el.scrollLeft = x; }
  });
};
document.addEventListener("scroll", (e) => {
  const el = e.target;
  if (!el.classList?.contains("ag-scroll") || Math.abs((agScrolled.get(el.dataset.lane) || 0) - el.scrollLeft) < 1) return;
  agScrolled.set(el.dataset.lane, el.scrollLeft);
  holdUntil = Math.max(holdUntil, Date.now() + 600);      // don't redraw a lane while it moves
}, true);

document.addEventListener("click", (e) => {
  const fb = e.target.closest("[data-ag-filter]");
  if (fb) { agFilter = agFilter === fb.dataset.agFilter ? "" : fb.dataset.agFilter; localStorage.setItem("deskhub.agents.filter", agFilter); agScrolled.clear(); return render(true); }
  if (e.target.closest("[data-ag-settings]")) { const d = agDialog(); agDialogUpdate(); return d.showModal(); }
  if (e.target.closest("[data-ag-reset]")) { agScrolled.clear(); return agSetView({ ...AG_VIEW }); }
  const rowBtn = e.target.closest("[data-ag-move], [data-ag-hide]");
  if (rowBtn) {
    const keys = agRows(S.agents?.sessions || []).map(([k]) => k), i = +rowBtn.dataset.i, key = keys[i], kind = agView.rows;
    let focus = i;
    if (rowBtn.dataset.agMove) {
      focus = i + +rowBtn.dataset.agMove;
      [keys[i], keys[focus]] = [keys[focus], keys[i]];
      // Rows with no sessions right now keep their place in the list too.
      const gone = (agView.order[kind] || []).filter((k) => !keys.includes(k));
      agSetView({ order: { ...agView.order, [kind]: [...keys, ...gone] } });
    } else {
      const off = agHidden();
      agSetView({ hidden: { ...agView.hidden, [kind]: off.includes(key) ? off.filter((k) => k !== key) : [...off, key] } });
    }
    const row = $("#ag-rows").children[focus];         // the list was redrawn: stay on the same row
    const same = rowBtn.dataset.agMove ? `[data-ag-move="${rowBtn.dataset.agMove}"]:not(:disabled)` : "[data-ag-hide]";
    return (row?.querySelector(same) || row?.querySelector("button:not(:disabled)"))?.focus();
  }
  if (e.target.closest("[data-ag-close]")) return $("#ag-dialog").close();
  const jump = e.target.closest("[data-ag-jump]");
  if (jump) {
    const lane = jump.closest(".ag-lane").querySelector(".ag-scroll"), to = lane.children[jump.dataset.agJump];
    return lane.scrollTo({ left: to.offsetLeft - lane.firstElementChild.offsetLeft, behavior: "smooth" });
  }
  const rm = e.target.closest("[data-orca-remove]");
  if (rm && confirm(`Stop showing ${rm.dataset.orcaRemove}'s sessions?`)) send({ type: "orca_remove", name: rm.dataset.orcaRemove });
  if (e.target.closest("[data-go-agents]")) go("agents");
});

// Pairing answers, and a chime when a session starts needing you.
const agOnMessage = onMessage;
onMessage = function (m) {
  if (m.type === "orca_result") { if (agPairing && m.ok) $("#orca-pair")?.reset(); agPairing = false; }
  agOnMessage(m);
  if (m.type === "orca_result" || m.type === "agents") agDialogUpdate();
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
