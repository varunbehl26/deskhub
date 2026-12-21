// Desk Hub in the browser: the board's pages, fed by the companion through deskhub/web.py.
"use strict";

// ---- state ---------------------------------------------------------------
const S = {};                 // latest message by type
const IMG = {};               // data URLs for cover art and game images
const statsHist = [];         // last 60 stats samples, for the chart
let cfg = { fahrenheit: true, clock_24h: false, city: "", latitude: 40.7128, longitude: -74.006 };
let weather = null;
let linkOnline = false;       // the companion is connected to the web hub
let sockOpen = false;         // this page is connected to the web hub
let page = localStorage.getItem("deskhub.page") || "pad";
let statsView = "pc";         // or "net" (the Internet view on the Stats page)
let holdUntil = 0;            // don't redraw under a finger (sliders)
let wakeUntil = 0;            // a tap on the dark screen keeps it awake a while
let ws = null;

const PAGE_ICONS = {
  home: "home", stats: "speed", ai: "auto_awesome", calendar: "event", weather: "wb_sunny",
  media: "music_note", printer: "print", shortcuts: "apps", timer: "timer", games: "sports_esports",
  network: "wifi", internet: "wifi", github: "code", volume: "volume_up",
};
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (name, cls = "") => `<span class="mi ${cls}">${esc(name)}</span>`;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const now = () => Date.now() / 1000;

// ---- token -----------------------------------------------------------------
function token() {
  const q = new URLSearchParams(location.search);
  if (q.get("token")) {
    localStorage.setItem("deskhub.token", q.get("token"));
    history.replaceState(null, "", location.pathname);
  }
  return localStorage.getItem("deskhub.token") || "";
}

// ---- connection --------------------------------------------------------------
function connect() {
  const t = token();
  if (!t) { $("#login").hidden = false; return; }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/view?token=${encodeURIComponent(t)}`);
  ws.binaryType = "arraybuffer";
  let opened = false;
  ws.onopen = () => { opened = true; sockOpen = true; renderStatus(); };
  ws.onmessage = (e) => (typeof e.data === "string" ? onMessage(JSON.parse(e.data)) : onFrame(e.data));
  ws.onclose = () => {
    sockOpen = false; linkOnline = false; renderStatus();
    if (!opened && !reconnectTried) {
      // A refused handshake is most likely a wrong token: ask again.
      reconnectTried = true;
      fetch(`/view?token=${encodeURIComponent(t)}`).then((r) => {
        if (r.status === 403) { localStorage.removeItem("deskhub.token"); $("#login").hidden = false; }
        else setTimeout(connect, 2000);
      }).catch(() => setTimeout(connect, 3000));
      return;
    }
    reconnectTried = false;
    setTimeout(connect, 2000);
  };
}
let reconnectTried = false;

function send(msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

$("#login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = $("#login-token").value.trim();
  if (!t) return;
  localStorage.setItem("deskhub.token", t);
  $("#login").hidden = true;
  connect();
});

// ---- incoming --------------------------------------------------------------
const ALIASES = { claude: "ai", internet: "net", shortcuts: "tiles" };

function onMessage(m) {
  const type = ALIASES[m.type] || m.type;
  if (type === "web_config") {
    const before = placeKey();
    cfg = { ...cfg, ...m };
    applyTheme();
    // The first config starts the weather; later ones only when the place or units changed.
    if (!configSeen || placeKey() !== before) loadWeather();
    configSeen = true;
    return schedule();
  }
  if (type === "link") { linkOnline = m.online; renderStatus(); return schedule(); }
  S[type] = m;
  if (type === "stats") {
    statsHist.push({ cpu: m.cpu ?? 0, gpu: m.gpu ?? null });
    if (statsHist.length > 60) statsHist.shift();
  }
  if (type === "media") mediaClock = { at: now(), pos: m.pos || 0 };
  if (type === "media_server") serverClock = { at: now(), pos: m.pos || 0 };
  if (type === "steam" && m.playing) steamClock = { at: now(), s: m.playing.session_s || 0 };
  if (type === "layout") applyLayout();
  if (type === "alert" || type === "break") renderOverlay();
  if (type === "pomodoro") timer.applyLengths(m);
  if (type === "pc_power" || type === "layout") checkSleep();
  if (type === "on_air" || type === "tile_state") renderNav();
  schedule(type);
}
let mediaClock = { at: 0, pos: 0 }, serverClock = { at: 0, pos: 0 }, steamClock = { at: 0, s: 0 };

function onFrame(buf) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(...new Uint8Array(buf, 0, 4));
  let id, w, h, off, key;
  if (magic === "ART1" || magic === "ARS1") {
    id = dv.getUint32(4, true); w = dv.getUint16(8, true); h = dv.getUint16(10, true); off = 12;
    key = `${magic}`;
  } else if (magic === "STM1") {
    id = dv.getUint32(4, true); w = dv.getUint16(8, true); h = dv.getUint16(10, true);
    const kind = dv.getUint16(12, true); off = 16;
    key = `STM1:${id}:${kind}`;
  } else return;
  if (buf.byteLength < off + w * h * 2) return;
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(w, h);
  const px = img.data;
  for (let i = 0, p = off; i < w * h; i++, p += 2) {
    const v = dv.getUint16(p, true);
    px[i * 4] = ((v >> 11) & 31) * 255 / 31;
    px[i * 4 + 1] = ((v >> 5) & 63) * 255 / 63;
    px[i * 4 + 2] = (v & 31) * 255 / 31;
    px[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  IMG[key] = { id, url: c.toDataURL("image/jpeg", 0.9) };
  schedule();
}

// ---- rendering loop ------------------------------------------------------------
let pending = false;
function schedule() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => { pending = false; render(); });
}

function pages() {
  const p = S.layout?.pages?.length ? S.layout.pages : ["home", "stats", "ai", "calendar", "weather", "media", "volume", "timer", "shortcuts"];
  const list = p.map((x) => (x === "internet" ? "network" : x)).filter((x) => x !== "pad" && x !== "agents");
  return [...(cfg.pad === false ? [] : ["pad"]), ...(cfg.agents === false ? [] : ["agents"]), ...list];
}

function applyLayout() {
  const nav = S.layout?.nav || "left";
  $("#app").className = `nav-${nav}`;
  if (!pages().includes(page)) page = pages()[0];
  renderNav();
}

function renderNav() {
  const lit = S.on_air?.on;
  const timerTab = timer.running || timer.paused ? `<span class="badge">${fmtMMSS(timer.left())}</span>` : "";
  $("#nav").innerHTML = pages().map((p) => `
    <button class="nav-btn ${p === page ? "active" : ""}" data-page="${p}" aria-label="${p}">
      ${icon(PAGE_ICONS[p] || "circle")}${p === "timer" ? timerTab : ""}
    </button>`).join("") +
    `<div class="nav-spacer"></div>` +
    (lit ? `<div class="nav-status on-air" title="${esc(S.on_air.app || "On air")}">${icon(S.on_air.mic === false ? "videocam" : "mic")}</div>` : "") +
    `<div class="nav-status" title="${linkOnline ? "PC connected" : "PC offline"}">${icon(linkOnline ? "link" : "link_off")}</div>`;
}
$("#nav").addEventListener("click", (e) => {
  const b = e.target.closest(".nav-btn");
  if (!b) return;
  go(b.dataset.page);
});

function go(p) {
  if (p === "internet") p = "network";
  if (p === "network" && !pages().includes("network")) { statsView = "net"; p = "stats"; }
  page = p;
  localStorage.setItem("deskhub.page", p);
  renderNav();
  $("#page").scrollTop = 0;
  render(true);
}

function renderStatus() {
  const el = $("#top-status");
  if (!sockOpen) { el.textContent = "Reconnecting to the PC…"; el.className = "off"; }
  else if (!linkOnline) { el.textContent = "Companion offline"; el.className = "off"; }
  else { el.textContent = ""; el.className = ""; }
  renderNav();
}

function render(force) {
  if (!force && Date.now() < holdUntil) return;
  const showTop = page !== "pad" && (page !== "home" || S.home?.header !== false);
  $("#topbar").hidden = !showTop;
  const fn = PAGES[page] || PAGES.home;
  const el = $("#page");
  el.className = ["pad", "home", "shortcuts", "timer"].includes(page) ? "fit" : page === "ai" ? "fill" : "";
  const html = fn();
  if (html !== el._last) { el.innerHTML = html; el._last = html; }
  afterRender[page]?.();
}
const afterRender = {};

// ---- time --------------------------------------------------------------------
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LONGDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtTime(d, secs = false) {
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, "0");
  const s = secs ? ":" + String(d.getSeconds()).padStart(2, "0") : "";
  if (cfg.clock_24h) return `${String(h).padStart(2, "0")}:${m}${s}`;
  const ap = h < 12 ? "AM" : "PM";
  h = h % 12 || 12;
  return `${h}:${m}${s} ${ap}`;
}
const fmtTimeShort = (d) => (cfg.clock_24h ? fmtTime(d) : fmtTime(d).replace(" AM", "a").replace(" PM", "p"));
const fmtDate = (d) => `${LONGDAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}`;
function fmtMMSS(s) {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`;
}
function fmtIn(ts) {
  const s = ts - now();
  if (s <= 0) return "now";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
function fmtTokens(n) {
  n = n || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(n);
}
function fmtBytes(n) {
  n = n || 0;
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
}
const fmtRate = (kbs) => (kbs >= 1000 ? `${(kbs / 1000).toFixed(1)} MB/s` : `${Math.round(kbs || 0)} KB/s`);

function tick() {
  const d = new Date();
  $("#top-time").textContent = fmtTime(d);
  $("#top-date").textContent = fmtDate(d);
  $("#dim-clock").textContent = fmtTime(d);
  $("#dim-date").textContent = fmtDate(d);
  timer.tick();
  checkSleep();
  if (["pad", "agents", "home", "media", "timer", "games", "ai"].includes(page)) schedule();
  if (timer.running) renderNav();
}

// ---- shared widgets ----------------------------------------------------------------
function gauge(pct, label, sub, color) {
  const p = clamp(pct || 0, 0, 100);
  const r = 42, c = 2 * Math.PI * r, arc = c * 0.75;
  return `<div class="gauge">
    <svg viewBox="0 0 100 100">
      <circle cx="50" cy="50" r="${r}" fill="none" stroke="var(--panel-2)" stroke-width="9" stroke-linecap="round" stroke-dasharray="${arc} ${c}"/>
      <circle cx="50" cy="50" r="${r}" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round" stroke-dasharray="${arc * p / 100} ${c}"/>
    </svg>
    <div class="val"><div><b>${Math.round(p)}%</b><span>${esc(label)}</span>${sub ? `<br><span class="dim">${esc(sub)}</span>` : ""}</div></div>
  </div>`;
}

function bar(pct, color = "var(--accent)") {
  return `<div class="bar"><i style="width:${clamp(pct || 0, 0, 100)}%;background:${color}"></i></div>`;
}

function lineChart(series, { max = 100, h = 160 } = {}) {
  const W = 600, H = h;
  const paths = series.map(({ data, color }) => {
    if (data.length < 2) return "";
    const pts = data.map((v, i) => v == null || v < 0 ? null : [(i / 59) * W, H - (clamp(v, 0, max) / max) * (H - 8) - 4]);
    let d = "", pen = false;
    const off = 60 - data.length;
    pts.forEach((p, i) => {
      if (!p) { pen = false; return; }
      const x = ((i + off) / 59) * W;
      d += `${pen ? "L" : "M"}${x.toFixed(1)},${p[1].toFixed(1)}`;
      pen = true;
    });
    return `<path d="${d}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
  }).join("");
  const grid = [0.25, 0.5, 0.75].map((f) => `<line x1="0" x2="${W}" y1="${H * f}" y2="${H * f}" stroke="var(--line)" stroke-width="1" vector-effect="non-scaling-stroke"/>`).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="height:${h}px">${grid}${paths}</svg>`;
}

// Bars that fill the space they're given, with day labels (and values) under them.
function dayBars(values, labels, fmt = null) {
  const max = Math.max(1, ...values), n = values.length;
  return `<div class="day-bars">${values.map((v, i) => `<div class="db${i === n - 1 ? " today" : ""}">
      ${fmt ? `<span class="db-v">${fmt(v)}</span>` : ""}<i style="height:${Math.max(2, (v / max) * 100)}%"></i><span class="db-l">${esc(labels[i] || "")}</span></div>`).join("")}</div>`;
}
const weekLabels = (n) => [...Array(n)].map((_, i) => (i === n - 1 ? "Today" : DAYS[(new Date().getDay() - (n - 1 - i) + 70) % 7]));

function barChart(values, labels, color = "var(--accent)", h = 140) {
  const max = Math.max(1, ...values);
  const n = values.length, W = 600, gap = 10, bw = (W - gap * (n - 1)) / n;
  const bars = values.map((v, i) => {
    const bh = Math.max(2, (v / max) * (h - 24));
    return `<rect x="${i * (bw + gap)}" y="${h - 20 - bh}" width="${bw}" height="${bh}" rx="5" fill="${color}" opacity="${i === n - 1 ? 1 : 0.55}"/>
      <text x="${i * (bw + gap) + bw / 2}" y="${h - 4}" fill="var(--muted)" font-size="13" text-anchor="middle">${esc(labels[i] || "")}</text>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${h}" style="width:100%;height:${h}px">${bars}</svg>`;
}

function empty(ic, title, sub = "") {
  return `<div class="empty"><div>${icon(ic)}<div style="margin-top:8px;font-weight:600">${esc(title)}</div>${sub ? `<div class="small">${esc(sub)}</div>` : ""}</div></div>`;
}

// ---- weather (fetched by the page itself, like the board) -----------------------------
const WMO = {
  0: ["Clear", "wb_sunny", "nights_stay"], 1: ["Mostly clear", "wb_sunny", "nights_stay"], 2: ["Partly cloudy", "wb_cloudy", "nights_stay"],
  3: ["Overcast", "cloud"], 45: ["Fog", "foggy"], 48: ["Fog", "foggy"], 51: ["Drizzle", "water_drop"], 53: ["Drizzle", "water_drop"],
  55: ["Drizzle", "water_drop"], 56: ["Freezing drizzle", "ac_unit"], 57: ["Freezing drizzle", "ac_unit"], 61: ["Light rain", "water_drop"],
  63: ["Rain", "water_drop"], 65: ["Heavy rain", "water_drop"], 66: ["Freezing rain", "ac_unit"], 67: ["Freezing rain", "ac_unit"],
  71: ["Light snow", "ac_unit"], 73: ["Snow", "ac_unit"], 75: ["Heavy snow", "ac_unit"], 77: ["Snow grains", "ac_unit"],
  80: ["Showers", "umbrella"], 81: ["Showers", "umbrella"], 82: ["Heavy showers", "umbrella"], 85: ["Snow showers", "ac_unit"],
  86: ["Snow showers", "ac_unit"], 95: ["Thunderstorm", "thunderstorm"], 96: ["Thunderstorm", "thunderstorm"], 99: ["Thunderstorm", "thunderstorm"],
};
const wxText = (c) => (WMO[c] || ["—"])[0];
const wxIcon = (c, day = 1) => { const w = WMO[c] || ["", "help_outline"]; return !day && w[2] ? w[2] : w[1]; };

let weatherTimer = null;
let weatherKey = "";        // which place and units the shown weather is for
let weatherFailed = false;
let configSeen = false;
const placeKey = () => `${cfg.latitude},${cfg.longitude},${cfg.fahrenheit ? "F" : "C"}`;
async function loadWeather() {
  clearTimeout(weatherTimer);
  weatherTimer = setTimeout(loadWeather, 15 * 60 * 1000);
  const key = placeKey(), f = cfg.fahrenheit;
  if (key !== weatherKey) weather = null;     // don't show the old place while the new one loads
  const url = "https://api.open-meteo.com/v1/forecast?latitude=" + cfg.latitude + "&longitude=" + cfg.longitude +
    "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,is_day,wind_speed_10m" +
    "&hourly=temperature_2m,weather_code,precipitation_probability,is_day" +
    "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset" +
    "&timezone=auto&forecast_days=7" + (f ? "&temperature_unit=fahrenheit&wind_speed_unit=mph" : "");
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(r.status);
    const data = await r.json();
    if (key !== placeKey()) return;           // the settings changed while this was on its way
    weather = data;
    weather.fetched = now();
    weatherKey = key;
    weatherFailed = false;
    schedule();
  } catch (e) {
    if (key !== placeKey()) return;
    weatherFailed = !weather;
    clearTimeout(weatherTimer);
    weatherTimer = setTimeout(loadWeather, 60 * 1000);
    schedule();
  }
}
const deg = (v) => (v == null ? "—" : `${Math.round(v)}°`);

function nextHours(n) {
  const h = weather?.hourly;
  if (!h) return [];
  const start = h.time.findIndex((t) => new Date(t).getTime() > Date.now() - 3600e3);
  const out = [];
  for (let i = Math.max(0, start); i < h.time.length && out.length < n; i++) {
    out.push({ t: new Date(h.time[i]), temp: h.temperature_2m[i], code: h.weather_code[i], pop: h.precipitation_probability?.[i], day: h.is_day?.[i] });
  }
  return out;
}

// ---- pages ---------------------------------------------------------------------
const PAGES = {};

// Home: the 5 x 3 grid from [home] grid.
const DEFAULT_GRID = [
  { widget: "claude", x: 0, y: 0, w: 3, h: 1 }, { widget: "events", x: 0, y: 1, w: 3, h: 2 },
  { widget: "weather", x: 3, y: 0, w: 2, h: 1 }, { widget: "media", x: 3, y: 1, w: 2, h: 1 }, { widget: "stats", x: 3, y: 2, w: 2, h: 1 },
];
const WIDGET_PAGE = { claude: "ai", ai: "ai", events: "calendar", weather: "weather", media: "media", stats: "stats",
  printer: "printer", game: "games", net: "network", internet: "network", github: "github", clock: "timer" };

PAGES.home = () => {
  const grid = S.home?.grid?.length ? S.home.grid : DEFAULT_GRID;
  return `<div class="home">${grid.map((g) => {
    const fn = WIDGETS[g.widget] || (() => "");
    const wide = g.w >= 3 ? "wide" : "";
    return `<div class="card ${wide}" data-go="${WIDGET_PAGE[g.widget] || ""}" style="grid-column:${g.x + 1}/span ${g.w};grid-row:${g.y + 1}/span ${g.h}">${fn(g)}</div>`;
  }).join("")}</div>`;
};
$("#page").addEventListener("click", (e) => {
  const card = e.target.closest("[data-go]");
  if (card && card.dataset.go && !e.target.closest("button")) go(card.dataset.go);
});

// Each widget fills its card: sizes follow the card (CSS container units, see .home .card),
// and a roomy card gets extra detail (a chart, the next hours) instead of empty space.
const WIDGETS = {};
const wEmpty = (ic, text) => `<div class="w-empty">${icon(ic)}<span>${esc(text)}</span></div>`;
const wHead = (ic, text, extra = "") => `<div class="w-title">${icon(ic)}<span class="ellipsis">${esc(text)}</span>${extra}</div>`;
const usageColor = (p) => (p > 85 ? "var(--bad)" : p > 60 ? "var(--warn)" : "var(--accent)");

WIDGETS.clock = () => { const d = new Date(); return `<div class="w-clock"><div class="t">${fmtTime(d)}</div><div class="d">${fmtDate(d)}</div></div>`; };

function sparkBars(values, color = "var(--accent)") {
  const max = Math.max(1, ...values), n = values.length || 1, W = 100, gap = 2, bw = (W - gap * (n - 1)) / n;
  return `<svg class="w-spark" viewBox="0 0 ${W} 40" preserveAspectRatio="none">${values.map((v, i) => {
    const h = Math.max(1.5, (v / max) * 38);
    return `<rect x="${i * (bw + gap)}" y="${40 - h}" width="${bw}" height="${h}" rx="1.2" fill="${color}" opacity="${i === n - 1 ? 1 : 0.5}"/>`;
  }).join("")}</svg>`;
}

function sparkLine(data, color, max = 100) {
  const pts = data.map((v, i) => (v == null || v < 0 ? null : [(i + 60 - data.length) / 59 * 100, 40 - (clamp(v, 0, max) / max) * 38 - 1]));
  let d = "", pen = false;
  for (const p of pts) { if (!p) { pen = false; continue; } d += `${pen ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`; pen = true; }
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>`;
}

WIDGETS.claude = WIDGETS.ai = () => {
  const a = S.ai;
  const name = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" }[a?.provider] || "Claude Code";
  const head = wHead("auto_awesome", name);
  if (!a) return head + wEmpty("hourglass_empty", "Waiting for usage…");
  const lim = a.limits || {};
  const used = (w) => (lim.remaining ? 100 - (w?.pct || 0) : w?.pct || 0);
  const rows = [];
  if (lim.five_hour) rows.push(["5-hour", used(lim.five_hour), lim.five_hour.reset]);
  if (lim.seven_day) rows.push(["Weekly", used(lim.seven_day), lim.seven_day.reset]);
  const limits = rows.map(([n, p, r]) => `<div class="w-limit">
      <div class="w-row"><span class="w-label">${n}</span><b class="w-num">${Math.round(p)}%</b><span class="w-sub">${r ? "resets in " + fmtIn(r) : ""}</span></div>
      <div class="w-bar"><i style="width:${clamp(p, 0, 100)}%;background:${usageColor(p)}"></i></div></div>`).join("");
  const signin = !rows.length && lim.signin ? `<div class="w-sub">Sign in to ${esc(name)} again to see limits.</div>` : "";
  const days = a.days || [];
  return head + `<div class="w-body">${limits}${signin}
    ${days.length ? `<div class="w-extra">${dayBars(days, weekLabels(days.length).map((l) => (l === "Today" ? "Tdy" : l.slice(0, 2))))}</div>` : ""}
    <div class="w-foot"><span><b>${fmtTokens(a.today?.tokens)}</b> tokens today</span><span><b>${a.today?.messages || 0}</b> messages</span>
      ${a.block?.active ? `<span>block ends in <b>${fmtIn(a.block.reset)}</b></span>` : ""}</div></div>`;
};

WIDGETS.events = (g) => {
  const ev = upcoming().slice(0, g.h >= 3 ? 12 : g.h >= 2 ? 9 : 4);
  const head = wHead("event", "Up next");
  if (!S.events) return head + wEmpty("hourglass_empty", "Waiting for your calendar…");
  if (!ev.length) return head + wEmpty("event_available", "Nothing coming up");
  let lastDay = "";
  const t = now();
  return head + `<div class="w-events">${ev.map((e) => {
    const d = new Date(e.start * 1000), day = dayLabel(new Date(Math.max(e.start, t) * 1000));
    const sep = day !== lastDay ? `<div class="w-day">${day}</div>` : "";
    lastDay = day;
    const live = !e.all_day && e.start <= t && e.end > t;
    return `${sep}<div class="w-ev ${live ? "live" : ""}"><span class="dot" style="background:${esc(e.color)}"></span>
      <span class="when">${e.all_day ? "All day" : live ? "Now" : fmtTimeShort(d)}</span>
      <span class="ellipsis grow">${esc(e.title)}</span>${e.loc ? `<span class="loc ellipsis">${esc(e.loc)}</span>` : ""}</div>`;
  }).join("")}</div>`;
};

WIDGETS.weather = () => {
  const c = weather?.current;
  const head = wHead("wb_sunny", cfg.city || "Weather");
  if (!c) return head + wEmpty("cloud_sync", weatherFailed ? "Can't reach the weather service" : "Loading the weather…");
  const d = weather.daily;
  const hours = nextHours(7).slice(1);
  return head + `<div class="w-body">
    <div class="w-wx"><span class="mi w-wx-icon">${wxIcon(c.weather_code, c.is_day)}</span>
      <div class="grow"><div class="w-temp">${deg(c.temperature_2m)}</div><div class="w-sub">${wxText(c.weather_code)} · feels ${deg(c.apparent_temperature)}</div></div>
      <div class="w-hilo"><span>H <b>${deg(d?.temperature_2m_max?.[0])}</b></span><span>L <b>${deg(d?.temperature_2m_min?.[0])}</b></span></div></div>
    <div class="w-extra w-hours">${hours.map((h) => `<div><span>${fmtTimeShort(h.t).replace(":00", "")}</span>${icon(wxIcon(h.code, h.day))}<b>${deg(h.temp)}</b></div>`).join("")}</div>
  </div>`;
};

function mediaNow() {
  const m = S.media, srv = S.media_server;
  if (m?.active) return { m, art: IMG.ART1, pos: livePos(m, mediaClock), kind: "pc" };
  if (srv?.configured && srv.active) return { m: srv, art: IMG.ARS1, pos: livePos(srv, serverClock), kind: "server" };
  return null;
}
const livePos = (m, clk) => Math.min(m.dur || 0, (clk.pos || 0) + (m.playing ? now() - clk.at : 0));

WIDGETS.media = () => {
  const cur = mediaNow();
  if (!cur) return wHead("music_note", "Now playing") + wEmpty("music_off", "Nothing playing");
  const { m, art, pos, kind } = cur;
  const controls = m.controls !== false;
  return `<div class="w-media"><div class="art" style="${art ? `background-image:url(${art.url})` : ""}">${art ? "" : icon("music_note")}</div>
    <div class="w-media-info"><span class="w-sub ellipsis">${esc(m.source || m.name || "")}</span>
      <b class="w-song ellipsis">${esc(m.title)}</b><span class="w-artist ellipsis">${esc(m.artist)}</span>
      ${m.dur ? `<div class="w-bar thin"><i style="width:${clamp((pos / m.dur) * 100, 0, 100)}%"></i></div>
        <div class="w-times"><span>${fmtMMSS(pos)}</span><span>${fmtMMSS(m.dur)}</span></div>` : ""}
      ${controls ? `<div class="w-controls"><button class="btn round" data-media="prev" data-kind="${kind}">${icon("skip_previous")}</button>
        <button class="btn round primary" data-media="toggle" data-kind="${kind}">${icon(m.playing ? "pause" : "play_arrow")}</button>
        <button class="btn round" data-media="next" data-kind="${kind}">${icon("skip_next")}</button></div>` : ""}
    </div></div>`;
};

WIDGETS.stats = () => {
  const s = S.stats;
  const head = wHead("speed", s?.cpu_name || "PC");
  if (!s) return head + wEmpty("hourglass_empty", "Waiting for the PC…");
  const ram = s.ram_total ? (s.ram_used / s.ram_total) * 100 : 0;
  const rows = [["CPU", s.cpu, "var(--cpu)"]];
  if (s.gpu != null) rows.push(["GPU", s.gpu, "var(--gpu)"]);
  rows.push(["RAM", ram, "var(--ram)"]);
  const hasGpu = statsHist.some((x) => x.gpu != null);
  return head + `<div class="w-body">${rows.map(([n, v, c]) => `<div class="w-stat"><span class="w-label">${n}</span>
      <div class="w-bar"><i style="width:${clamp(v, 0, 100)}%;background:${c}"></i></div><b class="w-num">${Math.round(v)}%</b></div>`).join("")}
    <div class="w-extra"><svg class="w-spark" viewBox="0 0 100 40" preserveAspectRatio="none">
      ${sparkLine(statsHist.map((x) => x.cpu), "var(--cpu)")}${hasGpu ? sparkLine(statsHist.map((x) => x.gpu), "var(--gpu)") : ""}</svg></div>
    <div class="w-foot"><span>${icon("arrow_downward")} ${fmtRate(s.net_down)}</span><span>${icon("arrow_upward")} ${fmtRate(s.net_up)}</span><span>Disk ${Math.round(s.disk || 0)}%</span></div></div>`;
};

WIDGETS.net = WIDGETS.internet = () => {
  const n = S.net;
  const head = wHead("wifi", "Internet");
  if (!n) return head + wEmpty("hourglass_empty", "Waiting…");
  const hist = n.hist || [];
  return head + `<div class="w-body"><div class="w-row"><span class="mi w-state" style="color:${n.online ? "var(--good)" : "var(--bad)"}">${n.online ? "check_circle" : "error"}</span>
      <b class="w-num">${n.online ? "Online" : "Offline"}</b><span class="w-sub">${n.latency_ms != null ? Math.round(n.latency_ms) + " ms" : ""}${n.loss_pct ? ` · ${n.loss_pct}% loss` : ""}</span></div>
    <div class="w-extra"><svg class="w-spark" viewBox="0 0 100 40" preserveAspectRatio="none">${sparkLine(hist, "var(--accent)", Math.max(50, ...hist))}</svg></div>
    <div class="w-foot"><span>${fmtBytes(n.today_bytes)} today</span>${n.speed ? `<span>${n.speed.down_mbps} Mbps down</span>` : ""}</div></div>`;
};

WIDGETS.printer = () => {
  const p = S.printer?.printers?.[0];
  const head = wHead("print", p?.name || "3D printer");
  if (!p) return head + wEmpty("print_disabled", "No printer");
  return head + `<div class="w-body"><div class="w-row"><b class="w-label">${esc(prettyState(p.state))}</b><b class="w-num">${p.pct || 0}%</b>
      <span class="w-sub">${p.remaining_min ? fmtMins(p.remaining_min) + " left" : ""}</span></div>
    <div class="w-bar"><i style="width:${clamp(p.pct || 0, 0, 100)}%;background:${p.error ? "var(--bad)" : "var(--accent)"}"></i></div>
    <div class="w-foot"><span class="ellipsis">${esc(p.file)}</span>${p.nozzle != null ? `<span>${Math.round(p.nozzle)}° nozzle</span>` : ""}${p.bed != null ? `<span>${Math.round(p.bed)}° bed</span>` : ""}</div></div>`;
};

WIDGETS.game = () => {
  const st = S.steam;
  const p = st?.playing;
  const g = p || st?.recent?.[0];
  const head = wHead("sports_esports", p ? "Playing" : "Recent game");
  if (!g) return head + wEmpty("sports_esports", "No games yet");
  const img = IMG[`STM1:${g.appid}:0`] || IMG[`STM1:${g.appid}:1`];
  return head + `<div class="w-game">${img ? `<img src="${img.url}" alt="">` : ""}
    <div class="grow"><b class="w-song ellipsis">${esc(g.name)}</b><div class="w-sub">${p ? "This session " + fmtMMSS(steamClock.s + now() - steamClock.at) : fmtMins(g.total_min) + " played"}</div></div></div>`;
};

WIDGETS.github = (g) => {
  const gh = S.github;
  const head = wHead("code", "GitHub");
  if (!gh) return head + wEmpty("hourglass_empty", "Waiting…");
  const weeks = g.w >= 4 ? 53 : g.w >= 3 ? 30 : 18;
  return head + `<div class="w-body">${contribGrid(gh, weeks)}<div class="w-foot"><span><b>${gh.today}</b> today</span><span><b>${gh.streak}</b> day streak</span><span><b>${gh.total}</b> this year</span></div></div>`;
};

// Stats
PAGES.stats = () => {
  const tabs = pages().includes("network") ? "" : `<div class="seg" style="margin-bottom:14px">
    <button class="${statsView === "pc" ? "on" : ""}" data-view="pc">PC</button><button class="${statsView === "net" ? "on" : ""}" data-view="net">Internet</button></div>`;
  if (statsView === "net" && !pages().includes("network")) return tabs + PAGES.network();
  const s = S.stats;
  if (!s) return tabs + empty("speed", "Waiting for the PC", "Stats appear when the companion is running.");
  const ram = s.ram_total ? (s.ram_used / s.ram_total) * 100 : 0;
  const vram = s.vram_total ? (s.vram_used / s.vram_total) * 100 : null;
  return tabs + `<div class="cards" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">
      <div class="card">${gauge(s.cpu, "CPU", "", "var(--cpu)")}<div class="small muted ellipsis" style="text-align:center;margin-top:6px">${esc(s.cpu_name)}</div></div>
      ${s.gpu != null ? `<div class="card">${gauge(s.gpu, "GPU", s.gpu_temp != null ? s.gpu_temp + "°C" : "", "var(--gpu)")}<div class="small muted ellipsis" style="text-align:center;margin-top:6px">${esc(s.gpu_name)}</div></div>` : ""}
      <div class="card">${gauge(ram, "RAM", `${s.ram_used?.toFixed(1)} / ${s.ram_total} GB`, "var(--ram)")}</div>
      ${vram != null ? `<div class="card">${gauge(vram, "VRAM", `${s.vram_used?.toFixed(1)} / ${s.vram_total} GB`, "var(--vram)")}</div>` : ""}
    </div>
    <div class="cards" style="margin-top:var(--gap);grid-template-columns:2fr 1fr">
      <div class="card"><h3>Last minute</h3>${lineChart([{ data: statsHist.map((x) => x.cpu), color: "var(--cpu)" }, { data: statsHist.map((x) => x.gpu), color: "var(--gpu)" }])}
        <div class="row small muted"><span style="color:var(--cpu)">● CPU</span>${s.gpu != null ? `<span style="color:var(--gpu)">● GPU</span>` : ""}</div></div>
      <div class="card col"><h3>Network & disk</h3>
        <div class="row">${icon("arrow_downward")}<span class="grow">Down</span><b class="num">${fmtRate(s.net_down)}</b></div>
        <div class="row">${icon("arrow_upward")}<span class="grow">Up</span><b class="num">${fmtRate(s.net_up)}</b></div>
        <div class="row">${icon("storage")}<span class="grow">Disk</span><b class="num">${Math.round(s.disk || 0)}%</b></div>${bar(s.disk, "var(--vram)")}
      </div></div>`;
};
afterRender.stats = () => {
  document.querySelectorAll("[data-view]").forEach((b) => (b.onclick = () => { statsView = b.dataset.view; render(true); }));
};

PAGES.network = () => {
  const n = S.net;
  if (!n) return empty("wifi", "Waiting for the PC");
  const sp = n.speed;
  const uptime = n.up_since ? fmtDuration(now() - n.up_since) : "—";
  return `<div class="cards">
    <div class="card"><div class="row"><span class="mi" style="font-size:40px;color:${n.online ? "var(--good)" : "var(--bad)"}">${n.online ? "check_circle" : "error"}</span>
      <div><div class="big">${n.online ? "Online" : "Offline"}</div><div class="muted small">${n.ip ? esc(n.ip) + " · " : ""}up ${uptime}</div></div></div></div>
    <div class="card kv"><div><b>${n.latency_ms != null ? Math.round(n.latency_ms) : "—"}</b><span>ms latency</span></div>
      <div><b>${n.jitter_ms != null ? Math.round(n.jitter_ms) : "—"}</b><span>ms jitter</span></div><div><b>${n.loss_pct ?? 0}%</b><span>loss</span></div></div>
  </div>
  <div class="card" style="margin-top:var(--gap)"><h3>Latency, last 2 minutes</h3>${lineChart([{ data: n.hist || [], color: "var(--accent)" }], { max: Math.max(50, ...(n.hist || [0])) })}</div>
  <div class="cards" style="margin-top:var(--gap)">
    <div class="card kv"><div><b>${fmtBytes(n.today_bytes)}</b><span>used today</span></div><div><b>${fmtBytes(n.month_bytes)}</b><span>this month</span></div>
      <div><b>${n.last_drop ? fmtAgo(n.last_drop.at) : "—"}</b><span>last drop${n.last_drop ? " (" + fmtDuration(n.last_drop.dur_s) + ")" : ""}</span></div></div>
    <div class="card"><div class="row"><h3 class="grow" style="margin:0">Speed test</h3>
      <button class="btn ${n.testing ? "" : "primary"}" id="speedtest" ${n.testing ? "disabled" : ""}>${icon(n.testing ? "hourglass_top" : "network_check")} ${n.testing ? "Testing…" : "Run"}</button></div>
      ${sp ? `<div class="kv" style="margin-top:10px"><div><b>${sp.down_mbps}</b><span>Mbps down</span></div><div><b>${sp.up_mbps}</b><span>Mbps up</span></div><div><b>${sp.ping_ms}</b><span>ms ping</span></div></div>
      <div class="small muted" style="margin-top:6px">${fmtAgo(sp.at)}</div>` : `<div class="muted small" style="margin-top:10px">No test yet</div>`}</div>
  </div>`;
};
afterRender.network = () => { const b = $("#speedtest"); if (b) b.onclick = () => send({ type: "speedtest" }); };
afterRender.stats = ((prev) => () => { prev(); afterRender.network(); })(afterRender.stats);
const fmtDuration = (s) => { s = Math.max(0, s); const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m ${Math.floor(s % 60)}s`; };
const fmtAgo = (ts) => (ts ? fmtDuration(now() - ts) + " ago" : "");
const fmtMins = (m) => { m = m || 0; const h = Math.floor(m / 60); return h ? `${h}h ${m % 60}m` : `${m}m`; };

// AI usage
PAGES.ai = () => {
  const a = S.ai;
  if (!a) return empty("auto_awesome", "Waiting for usage", "The companion reads Claude Code, Codex or Antigravity on the PC.");
  const name = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" }[a.provider] || a.provider;
  const lim = a.limits || {};
  const used = (w) => (lim.remaining ? 100 - (w?.pct || 0) : w?.pct || 0);
  const limitCard = (label, w) => {
    if (!w) return "";
    const p = used(w);
    return `<div class="card"><h3>${label}</h3><div class="row"><span class="big">${Math.round(p)}%</span><span class="muted">used</span></div>
      ${bar(p, p > 85 ? "var(--bad)" : p > 60 ? "var(--warn)" : "var(--accent)")}
      <div class="small muted" style="margin-top:8px">${w.reset ? `Resets in ${fmtIn(w.reset)} · ${fmtTimeShort(new Date(w.reset * 1000))}` : ""}</div></div>`;
  };
  const pools = [...(lim.pools_5h || []), ...(lim.pools_7d || [])];
  const days = a.days || [];
  const labels = days.map((_, i) => DAYS[(new Date().getDay() - (days.length - 1 - i) + 70) % 7]);
  const models = a.models || [];
  const mtotal = models.reduce((t, m) => t + m.tokens, 0) || 1;
  const blk = a.block?.active ? `<div class="card"><h3>Current 5-hour block</h3><div class="big">${fmtTokens(a.block.tokens)}</div>
      <div class="small muted">${a.block.messages} messages · ends in ${fmtIn(a.block.reset)}</div></div>` : "";
  return `<div class="fill-page"><h2>${esc(name)}</h2>
    ${lim.signin ? `<div class="card" style="margin-bottom:var(--gap)">${icon("login")} Sign in to ${esc(name)} again to see your limits.</div>` : ""}
    <div class="cards">${limitCard("5-hour limit", lim.five_hour)}${limitCard("Weekly limit", lim.seven_day)}
      ${pools.map((p) => `<div class="card"><h3>${esc(p.name || p.label || "Pool")}</h3><div class="big">${Math.round(p.pct)}%</div>${bar(p.pct)}</div>`).join("")}
      ${blk}
      <div class="card kv"><div><b>${fmtTokens(a.today?.tokens)}</b><span>tokens today</span></div><div><b>${a.today?.messages || 0}</b><span>messages</span></div>
        <div><b>${fmtTokens(a.last_hour)}</b><span>last hour</span></div></div></div>
    <div class="cards grow-row" style="grid-template-columns:2fr 1fr">
      <div class="card col"><h3>Last 7 days</h3>${dayBars(days, labels, fmtTokens)}</div>
      <div class="card col"><h3>Models today</h3>${models.length ? `<div class="col" style="flex:1;justify-content:space-evenly">${models.map((m) => `<div class="col" style="gap:6px"><div class="row"><span class="grow ellipsis">${esc(m.name)}</span><b class="num">${fmtTokens(m.tokens)}</b></div>${bar((m.tokens / mtotal) * 100)}</div>`).join("")}</div>` : `<div class="muted">None yet</div>`}</div>
    </div></div>`;
};

// Calendar
function upcoming() {
  const ev = S.events?.events || [];
  const t = now();
  return ev.filter((e) => (e.end || e.start) > t).sort((a, b) => a.start - b.start);
}
function dayLabel(d) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const x = new Date(d); x.setHours(0, 0, 0, 0);
  const diff = Math.round((x - today) / 86400e3);
  return diff <= 0 ? "Today" : diff === 1 ? "Tomorrow" : `${LONGDAYS[x.getDay()]}, ${MONTHS[x.getMonth()]} ${x.getDate()}`;
}
PAGES.calendar = () => {
  const ev = upcoming();
  if (!S.events) return empty("event", "Waiting for your calendar");
  if (!ev.length) return empty("event_available", "Nothing on your calendar", `The next ${S.events.days || 7} days are clear.`);
  const groups = {};
  ev.forEach((e) => { const k = dayLabel(new Date(Math.max(e.start, now()) * 1000)); (groups[k] = groups[k] || []).push(e); });
  const t = now();
  return Object.entries(groups).map(([day, list]) => `<div class="day"><h3>${esc(day)}</h3>${list.map((e) => `
    <div class="event ${!e.all_day && e.start <= t && e.end > t ? "now" : ""}"><span class="stripe" style="background:${esc(e.color)}"></span>
      <span class="when">${e.all_day ? "All day" : `${fmtTimeShort(new Date(e.start * 1000))}<br><span class="dim">${fmtTimeShort(new Date(e.end * 1000))}</span>`}</span>
      <div class="grow"><b>${esc(e.title)}</b><div class="small muted ellipsis">${esc([e.loc, e.cal].filter(Boolean).join(" · "))}</div></div>
    </div>`).join("")}</div>`).join("");
};

// Weather
PAGES.weather = () => {
  if (!weather) return empty("cloud_sync", "Loading the weather…", cfg.located ? "" : "Set latitude and longitude under [web] in config.toml.");
  const c = weather.current, d = weather.daily;
  const lo = Math.min(...d.temperature_2m_min), hi = Math.max(...d.temperature_2m_max), span = hi - lo || 1;
  const sunrise = d.sunrise?.[0] ? fmtTimeShort(new Date(d.sunrise[0])) : "";
  const sunset = d.sunset?.[0] ? fmtTimeShort(new Date(d.sunset[0])) : "";
  return `<div class="card"><div class="wx-now"><span class="mi">${wxIcon(c.weather_code, c.is_day)}</span>
      <div><div class="temp">${deg(c.temperature_2m)}</div><div class="muted">${wxText(c.weather_code)}${cfg.city ? " · " + esc(cfg.city) : ""}</div></div>
      <div class="grow"></div>
      <div class="col small" style="text-align:right"><span>Feels like <b>${deg(c.apparent_temperature)}</b></span><span>Humidity <b>${Math.round(c.relative_humidity_2m)}%</b></span>
        <span>Wind <b>${Math.round(c.wind_speed_10m)} ${cfg.fahrenheit ? "mph" : "km/h"}</b></span><span class="muted">${icon("wb_twilight")} ${sunrise} – ${sunset}</span></div></div></div>
    <div class="card" style="margin-top:var(--gap)"><h3>Next 24 hours</h3><div class="hours">${nextHours(24).map((h, i) => `
      <div class="hour"><div class="muted">${i === 0 ? "Now" : fmtTimeShort(h.t).replace(":00", "")}</div>${icon(wxIcon(h.code, h.day))}<div><b>${deg(h.temp)}</b></div>
      <div class="small" style="color:var(--accent)">${h.pop ? h.pop + "%" : "&nbsp;"}</div></div>`).join("")}</div></div>
    <div class="card" style="margin-top:var(--gap)"><h3>This week</h3><div class="days">${d.time.slice(0, 7).map((t, i) => {
      const day = new Date(t + "T12:00");
      const a = ((d.temperature_2m_min[i] - lo) / span) * 100, b = ((d.temperature_2m_max[i] - lo) / span) * 100;
      return `<div class="dayrow"><b>${i === 0 ? "Today" : DAYS[day.getDay()]}</b>${icon(wxIcon(d.weather_code[i]))}
        <span class="small" style="color:var(--accent)" title="${esc(wxText(d.weather_code[i]))}">${d.precipitation_probability_max?.[i] ? d.precipitation_probability_max[i] + "%" : ""}</span>
        <div class="bar" style="position:relative"><i style="position:absolute;left:${a}%;width:${Math.max(4, b - a)}%;background:linear-gradient(90deg,var(--accent),var(--warn))"></i></div>
        <span class="muted num" style="text-align:right">${deg(d.temperature_2m_min[i])}</span><b class="num">${deg(d.temperature_2m_max[i])}</b></div>`;
    }).join("")}</div></div>
    <div class="small dim" style="margin-top:10px">Weather from Open-Meteo</div>`;
};

// Media
PAGES.media = () => {
  const cur = mediaNow();
  const srv = S.media_server;
  const srvCard = srv?.configured && !(cur?.kind === "server") ? `<div class="card" style="margin-top:var(--gap)"><div class="row">${icon("dns")}
      <div class="grow"><b>${esc(srv.name)}</b> <span class="chip">${srv.online ? "Online" : "Offline"}</span><div class="small muted">${esc(srv.version)} · ${esc(srv.library)}</div></div>
      <span class="muted small">${srv.streams || 0} streaming${srv.transcoding ? `, ${srv.transcoding} transcoding` : ""}</span></div></div>` : "";
  if (!cur) return empty("music_off", "Nothing playing", "Play something on the PC: Spotify, YouTube, VLC…") + srvCard;
  const { m, art, pos, kind } = cur;
  const controls = m.controls !== false;
  const pct = m.dur ? (pos / m.dur) * 100 : 0;
  return `<div class="media">
      <div class="art ${kind === "server" ? "poster" : ""}" style="${art ? `background-image:url(${art.url})` : ""}">${art ? "" : icon("music_note")}</div>
      <div><span class="chip">${esc(m.source || m.name || "")}</span>
        <h1>${esc(m.title)}</h1><div class="muted" style="font-size:20px">${esc(m.artist)}</div><div class="dim">${esc(m.album)}</div>
        ${m.dur ? `<div style="margin-top:22px"><input type="range" id="seek" min="0" max="${m.dur}" value="${Math.round(pos)}" ${m.can_seek ? "" : "disabled"} style="--p:${pct}%">
          <div class="row small muted num"><span>${fmtMMSS(pos)}</span><span class="grow"></span><span>${fmtMMSS(m.dur)}</span></div></div>` : ""}
        ${controls ? `<div class="controls"><button class="btn round" data-media="prev" data-kind="${kind}">${icon("skip_previous")}</button>
          <button class="btn round lg primary" data-media="toggle" data-kind="${kind}">${icon(m.playing ? "pause" : "play_arrow")}</button>
          <button class="btn round" data-media="next" data-kind="${kind}">${icon("skip_next")}</button>
          ${pages().includes("volume") ? `<button class="btn round" data-goto="volume">${icon("volume_up")}</button>` : ""}</div>` : ""}
      </div></div>${srvCard}`;
};
afterRender.media = () => {
  const s = $("#seek");
  if (s) {
    s.oninput = () => { holdUntil = Date.now() + 1500; s.style.setProperty("--p", (s.value / s.max) * 100 + "%"); };
    s.onchange = () => {
      const cur = mediaNow();
      send({ type: cur?.kind === "server" ? "media_server" : "media", cmd: "seek", value: +s.value });
      (cur?.kind === "server" ? serverClock : mediaClock).pos = +s.value;
      (cur?.kind === "server" ? serverClock : mediaClock).at = now();
      holdUntil = 0;
    };
  }
  const g = document.querySelector("[data-goto]");
  if (g) g.onclick = () => go(g.dataset.goto);
};
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-media]");
  if (!b) return;
  const kind = b.dataset.kind || mediaNow()?.kind;
  send({ type: kind === "server" ? "media_server" : "media", cmd: b.dataset.media, value: 0 });
  if (b.dataset.media === "toggle") {
    const m = kind === "server" ? S.media_server : S.media;
    if (m) { const clk = kind === "server" ? serverClock : mediaClock; clk.pos = livePos(m, clk); clk.at = now(); m.playing = !m.playing; schedule(); }
  }
});

// Volume
PAGES.volume = () => {
  const v = S.volume;
  if (!v) return empty("volume_up", "Waiting for the PC");
  if (!v.found) return empty("volume_off", "No sound output found on the PC");
  const strip = (id, name, vol, mute, cls = "") => `<div class="strip ${cls}">
      <button class="btn ${mute ? "danger" : ""}" data-mute="${id}" data-m="${mute ? 1 : 0}">${icon(mute ? "volume_off" : "volume_up")}</button>
      <div><div class="small ellipsis">${esc(name)}</div><input type="range" min="0" max="100" value="${vol}" data-vol="${id}" style="--p:${vol}%"></div>
      <span></span><b class="num" data-pct="${id}">${vol}%</b></div>`;
  return `${v.devices?.length > 1 ? `<h3>Output</h3><div class="devices">${v.devices.map((d) => `<button class="btn ${d.on ? "on" : ""}" data-dev="${d.id}">${icon(/head/i.test(d.name) ? "headphones" : "speaker")} ${esc(d.name)}</button>`).join("")}</div>` : ""}
    ${strip(0, "PC volume", v.vol, v.mute, "master")}
    <h3 style="margin-top:16px">Apps</h3>
    ${(v.apps || []).length ? v.apps.map((a) => strip(a.id, a.name, a.vol, a.mute)).join("") : `<div class="muted">No apps are using sound</div>`}`;
};
afterRender.volume = () => {
  let last = 0;
  document.querySelectorAll("[data-vol]").forEach((r) => {
    const id = +r.dataset.vol;
    r.oninput = () => {
      holdUntil = Date.now() + 1500;
      r.style.setProperty("--p", r.value + "%");
      const p = document.querySelector(`[data-pct="${id}"]`); if (p) p.textContent = r.value + "%";
      if (Date.now() - last > 120) { last = Date.now(); send({ type: "volume", cmd: "set", id, value: +r.value }); }
    };
    r.onchange = () => { send({ type: "volume", cmd: "set", id, value: +r.value }); holdUntil = Date.now() + 1200; };
  });
  document.querySelectorAll("[data-mute]").forEach((b) => (b.onclick = () => {
    const id = +b.dataset.mute, mute = b.dataset.m !== "1";
    send({ type: "volume", cmd: "mute", id, value: mute ? 1 : 0 });
    const v = S.volume;
    if (id === 0) v.mute = mute; else { const a = v.apps.find((x) => x.id === id); if (a) a.mute = mute; }
    holdUntil = 0; render(true); holdUntil = Date.now() + 1200;
  }));
  document.querySelectorAll("[data-dev]").forEach((b) => (b.onclick = () => {
    send({ type: "volume", cmd: "device", id: +b.dataset.dev, value: 0 });
    S.volume.devices.forEach((d) => (d.on = String(d.id) === b.dataset.dev));
    render(true);
  }));
};

// Shortcuts
PAGES.shortcuts = () => {
  const t = S.tiles?.tiles || [];
  if (!t.length) return empty("apps", "No shortcuts yet", "Add [[tiles]] in config.toml or with deskhub-shortcuts.");
  const lit = new Set(S.tile_state?.on || []);
  const rows = Math.ceil(t.length / 4);
  return `<div class="tiles" style="grid-template-rows:repeat(${rows},minmax(110px,1fr))">${t.map((x, i) => `
    <button class="tile ${lit.has(i) ? "lit" : ""}" data-tile="${i}" style="background:${esc(x.color)};color:${textOn(x.color)}">${icon(x.icon)}<span>${esc(x.label)}</span></button>`).join("")}</div>`;
};
afterRender.shortcuts = () => {
  document.querySelectorAll("[data-tile]").forEach((b) => (b.onclick = () => {
    send({ type: "shortcut", id: +b.dataset.tile });
    if (navigator.vibrate) navigator.vibrate(10);
  }));
};
function textOn(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return "#fff";
  const n = parseInt(m[1], 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 160 ? "#111" : "#fff";
}

// Timer and Pomodoro (runs in the page, like on the board)
const timer = {
  mode: localStorage.getItem("deskhub.timerMode") || "timer",
  running: false, paused: false, endAt: 0, pausedLeft: 0, total: 300,
  lengths: { focus: 25, break: 5, long_break: 15, every: 4 },
  phase: "focus", done: 0, upAt: 0,
  applyLengths(m) { this.lengths = { ...this.lengths, ...m }; },
  left() { return this.running ? Math.max(0, this.endAt - now()) : this.paused ? this.pausedLeft : this.total; },
  start(secs) {
    this.total = secs; this.endAt = now() + secs; this.running = true; this.paused = false;
    unlockAudio();
    if (this.mode === "pomodoro" && this.phase === "focus") send({ type: "focus", on: true, left: Math.round(secs) });
    renderNav();
  },
  pause() {
    if (this.running) { this.pausedLeft = this.left(); this.running = false; this.paused = true; if (this.mode === "pomodoro" && this.phase === "focus") send({ type: "focus", on: false, left: 0 }); }
    else if (this.paused) this.start(this.pausedLeft), (this.total = Math.max(this.total, this.pausedLeft));
    renderNav();
  },
  reset() {
    if (this.running && this.mode === "pomodoro" && this.phase === "focus") send({ type: "focus", on: false, left: 0 });
    this.running = false; this.paused = false;
    if (this.mode === "pomodoro") { this.phase = "focus"; this.total = this.lengths.focus * 60; }
    renderNav();
  },
  tick() {
    if (!this.running || this.left() > 0) return;
    this.running = false;
    beep();
    if (this.mode === "pomodoro") {
      const wasFocus = this.phase === "focus";
      if (wasFocus) { this.done++; send({ type: "focus", on: false, left: 0 }); }
      this.phase = wasFocus ? (this.done % this.lengths.every === 0 ? "long_break" : "break") : "focus";
      this.total = this.lengths[this.phase] * 60;
      showTimesUp(wasFocus ? "Time for a break" : "Back to focus", wasFocus ? `${this.lengths[this.phase]} minute ${this.phase === "long_break" ? "long " : ""}break` : `${this.lengths.focus} minute focus session`, true);
    } else showTimesUp("Time's up", fmtMMSS(this.total) + " timer", false);
    renderNav(); schedule();
  },
};
const PRESETS = [1, 3, 5, 10, 15, 20, 25, 30, 45];
PAGES.timer = () => {
  const left = timer.left(), total = timer.total || 1;
  const r = 46, c = 2 * Math.PI * r, frac = timer.running || timer.paused ? left / total : 1;
  const pomo = timer.mode === "pomodoro";
  const label = pomo ? { focus: "Focus", break: "Break", long_break: "Long break" }[timer.phase] + ` · ${timer.done % timer.lengths.every}/${timer.lengths.every}` : "Timer";
  const active = timer.running || timer.paused;
  return `<div class="timer">
    <div class="seg"><button class="${!pomo ? "on" : ""}" data-mode="timer">Timer</button><button class="${pomo ? "on" : ""}" data-mode="pomodoro">Pomodoro</button></div>
    <div class="ring"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="${r}" fill="none" stroke="var(--panel-2)" stroke-width="5"/>
      <circle cx="50" cy="50" r="${r}" fill="none" stroke="${pomo && timer.phase !== "focus" ? "var(--good)" : "var(--accent)"}" stroke-width="5" stroke-linecap="round" stroke-dasharray="${c * frac} ${c}"/></svg>
      <div class="t"><b>${fmtMMSS(left)}</b><span class="muted">${esc(label)}</span></div></div>
    ${!pomo && !active ? `<div class="presets">${PRESETS.map((m) => `<button class="btn" data-preset="${m}">${m} min</button>`).join("")}</div>` : ""}
    <div class="row">${active ? `<button class="btn round lg primary" data-t="pause">${icon(timer.running ? "pause" : "play_arrow")}</button>
      <button class="btn round" data-t="reset">${icon("replay")}</button>` : pomo ? `<button class="btn primary" data-t="go">${icon("play_arrow")} Start ${timer.phase === "focus" ? "focus" : "break"}</button>` : ""}</div>
  </div>`;
};
afterRender.timer = () => {
  document.querySelectorAll("[data-mode]").forEach((b) => (b.onclick = () => {
    timer.reset(); timer.mode = b.dataset.mode; localStorage.setItem("deskhub.timerMode", timer.mode);
    timer.total = timer.mode === "pomodoro" ? timer.lengths.focus * 60 : 300; render(true);
  }));
  document.querySelectorAll("[data-preset]").forEach((b) => (b.onclick = () => { timer.start(+b.dataset.preset * 60); render(true); }));
  document.querySelectorAll("[data-t]").forEach((b) => (b.onclick = () => {
    const a = b.dataset.t;
    if (a === "pause") timer.pause(); else if (a === "reset") timer.reset(); else timer.start(timer.lengths[timer.phase] * 60);
    render(true);
  }));
};
if (timer.mode === "pomodoro") timer.total = timer.lengths.focus * 60;

let audioCtx = null;
function unlockAudio() {
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch (e) { /* no sound */ }
}
function beep() {
  if (!audioCtx) return;
  const t0 = audioCtx.currentTime;
  [0, 0.35, 0.7].forEach((d) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 880; o.connect(g); g.connect(audioCtx.destination);
    g.gain.setValueAtTime(0.0001, t0 + d); g.gain.exponentialRampToValueAtTime(0.4, t0 + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + 0.25);
    o.start(t0 + d); o.stop(t0 + d + 0.3);
  });
}
let timesUp = null;
function showTimesUp(title, sub, next) { timesUp = { title, sub, next }; wakeUntil = Date.now() + 120e3; renderOverlay(); }

// Games
PAGES.games = () => {
  const st = S.steam;
  if (!st) return empty("sports_esports", "Waiting for the PC");
  if (!st.found) return empty("sports_esports", "No games found", "Install Steam or add [[games]] in config.toml.");
  const p = st.playing;
  const hero = p ? `<div class="card game-hero">${IMG[`STM1:${p.appid}:0`] ? `<img src="${IMG[`STM1:${p.appid}:0`].url}">` : ""}
      <div><span class="chip">Playing now</span><h1 style="margin:8px 0">${esc(p.name)}</h1>
      <div class="muted">This session ${fmtMMSS(steamClock.s + now() - steamClock.at)} · ${fmtMins(p.total_min)} total</div></div></div>` : "";
  const friends = st.friends?.length ? `<div class="card" style="margin-top:var(--gap)"><h3>Friends playing</h3>${st.friends.map((f) => `<div class="row small"><b>${esc(f.name)}</b><span class="muted">${esc(f.game)}</span></div>`).join("")}</div>` : "";
  return `${hero}<h3 style="margin-top:${p ? 18 : 0}px">Recent</h3><div class="covers">${(st.recent || []).map((g) => {
    const img = IMG[`STM1:${g.appid}:2`] || IMG[`STM1:${g.appid}:1`];
    return `<button class="cover" data-launch="${g.appid}"><div class="img" style="${img ? `background-image:url(${img.url})` : ""}">${img ? "" : icon("sports_esports")}</div>
      <div class="cap"><b class="ellipsis" style="display:block">${esc(g.name)}</b><span class="muted">${fmtMins(g.total_min)}</span></div></button>`;
  }).join("")}</div>${friends}`;
};
afterRender.games = () => {
  document.querySelectorAll("[data-launch]").forEach((b) => (b.onclick = () => {
    if (confirm(`Launch ${b.querySelector("b").textContent} on the PC?`)) send({ type: "steam_launch", appid: +b.dataset.launch });
  }));
};

// GitHub
const GH_GREEN = ["#1d222c", "#0e4429", "#006d32", "#26a641", "#39d353"];
const GH_ACCENT = ["#1d222c", "#2a3566", "#3f53a6", "#5c78e0", "#8fa6ff"];
function contribGrid(gh, weeks = 53) {
  const pal = gh.accent ? GH_ACCENT : GH_GREEN;
  const lv = String(gh.levels || "");
  const cells = [];
  for (let i = 0; i < (gh.start_wday || 0); i++) cells.push(null);
  for (const ch of lv) cells.push(+ch);
  const allCols = Math.ceil(cells.length / 7);
  const startCol = Math.max(0, allCols - weeks);
  const shown = cells.slice(startCol * 7);
  const cols = Math.ceil(shown.length / 7);
  const months = (gh.months || []).filter(([c]) => c >= startCol).map(([c, n]) => `<span style="left:${((c - startCol) / cols) * 100}%">${esc(n)}</span>`).join("");
  return `<div class="gh-months">${months}</div><div class="contrib" style="grid-template-columns:repeat(${cols},1fr)">${shown.map((v) => `<i style="background:${v == null ? "transparent" : pal[v] || pal[0]}"></i>`).join("")}</div>`;
}
PAGES.github = () => {
  const gh = S.github;
  if (!gh) return empty("code", "Waiting for GitHub", "Run deskhub-setup github to add a token.");
  const kinds = Object.entries(gh.kinds || {}).filter(([, v]) => v);
  const maxRepo = Math.max(1, ...(gh.repos || []).map((r) => r.count));
  const wk = (gh.week_days || []), lwk = (gh.last_week_days || []);
  return `<div class="card"><div class="row" style="margin-bottom:10px"><h3 class="grow" style="margin:0">${esc(gh.login)} · ${gh.total} contributions this year</h3></div>${contribGrid(gh)}</div>
    <div class="cards" style="margin-top:var(--gap)">
      <div class="card kv"><div><b>${gh.today}</b><span>today</span></div><div><b>${gh.streak}</b><span>day streak</span></div>
        <div><b>${gh.longest}</b><span>longest streak</span></div><div><b>${gh.best}</b><span>best day${gh.best_date ? ", " + esc(gh.best_date) : ""}</span></div></div>
      <div class="card"><h3>This week ${gh.week} · last week ${gh.last_week}</h3>${barChart(DAYS.map((_, i) => wk[i] ?? 0), DAYS, "var(--good)", 110)}
        <div class="small muted">Last week: ${lwk.join(" · ") || "—"}</div></div>
      ${kinds.length ? `<div class="card col"><h3>By kind</h3>${kinds.map(([k, v]) => `<div class="row small"><span class="grow">${esc(k.replace(/_/g, " "))}</span><b class="num">${v}</b></div>`).join("")}</div>` : ""}
      ${gh.repos?.length ? `<div class="card col"><h3>Top repositories</h3>${gh.repos.map((r) => `<div class="row small"><span class="grow ellipsis">${esc(r.name)}</span><b class="num">${r.count}</b></div>${bar((r.count / maxRepo) * 100, "var(--good)")}`).join("")}</div>` : ""}
    </div>`;
};

// 3D printer
const prettyState = (s) => ({ RUNNING: "Printing", PRINTING: "Printing", FINISH: "Finished", FINISHED: "Finished", IDLE: "Idle", PAUSE: "Paused", PAUSED: "Paused", FAILED: "Failed", OFFLINE: "Offline", PREPARE: "Preparing" }[String(s).toUpperCase()] || s || "—");
PAGES.printer = () => {
  const ps = S.printer?.printers || [];
  if (!ps.length) return empty("print", "No printers", "Add one with deskhub-printers.");
  const t = (v, tg) => (v == null ? "—" : `${Math.round(v)}°${tg ? ` <span class="dim">/ ${Math.round(tg)}°</span>` : ""}`);
  return `<div class="cards">${ps.map((p) => `<div class="card col">
    <div class="row"><b class="grow">${esc(p.name)}</b><span class="chip">${esc(p.model)}</span></div>
    <div class="row"><span class="big">${p.pct || 0}%</span><span class="muted">${esc(prettyState(p.state))}</span><span class="grow"></span>
      <span class="muted">${p.remaining_min ? fmtMins(p.remaining_min) + " left" : ""}</span></div>
    ${bar(p.pct, p.error ? "var(--bad)" : "var(--accent)")}
    <div class="small muted ellipsis">${esc(p.file)}${p.layers ? ` · layer ${p.layer}/${p.layers}` : ""}${p.speed ? " · " + esc(p.speed) : ""}</div>
    ${p.error ? `<div style="color:var(--bad)">${icon("error")} ${esc(p.error)}</div>` : ""}
    <div class="kv"><div><b>${t(p.nozzle, p.nozzle_target)}</b><span>nozzle</span></div><div><b>${t(p.bed, p.bed_target)}</b><span>bed</span></div>
      ${p.chamber != null ? `<div><b>${t(p.chamber)}</b><span>chamber</span></div>` : ""}</div>
    ${p.ams?.length ? `<div class="ams">${p.ams.map((a) => `<i class="${a.active ? "active" : ""}" title="${esc(a.type)}" style="background:${esc(a.color || "#333")}"></i>`).join("")}</div>` : ""}
  </div>`).join("")}</div>`;
};

// ---- overlays: waiting alerts, break reminders, time's up ---------------------------
function renderOverlay() {
  const el = $("#overlay");
  const a = S.alert && !S.alert.clear ? S.alert : null;
  const b = S.break?.on ? S.break : null;
  let html = "";
  if (timesUp) {
    html = `<div class="modal"><span class="mi hero">alarm</span><h1>${esc(timesUp.title)}</h1><div class="muted">${esc(timesUp.sub)}</div>
      <div class="actions">${timesUp.next ? `<button class="btn primary" data-o="next">Start</button>` : ""}<button class="btn" data-o="ok">OK</button></div></div>`;
  } else if (a) {
    html = `<div class="modal"><span class="mi hero">${a.kind === "permission" ? "lock_open" : "chat"}</span>
      <h1>${esc(a.title)}</h1><div class="muted">${esc(a.detail)}</div>${a.project ? `<div class="chip" style="margin-top:10px">${esc(a.project)}</div>` : ""}
      <div class="actions"><button class="btn primary" data-o="focus">${icon("open_in_new")} Show on PC</button><button class="btn" data-o="dismiss">Dismiss</button></div></div>`;
    wakeUntil = Date.now() + 60e3;
  } else if (b) {
    html = `<div class="modal"><span class="mi hero" style="color:var(--good)">directions_walk</span><h1>Time for a break</h1>
      <div class="muted">${esc(b.text || `You've been at the PC for ${b.minutes} minutes.`)}</div>
      <div class="actions"><button class="btn primary" data-o="done">Done</button><button class="btn" data-o="snooze">Snooze ${b.snooze || 10} min</button></div></div>`;
  }
  el.hidden = !html;
  el.innerHTML = html;
  checkSleep();
}
$("#overlay").addEventListener("click", (e) => {
  const b = e.target.closest("[data-o]");
  if (!b) return;
  const o = b.dataset.o;
  if (o === "ok" || o === "next") {
    timesUp = null;
    if (o === "next") timer.start(timer.lengths[timer.phase] * 60);
  } else if (o === "focus" || o === "dismiss") {
    send({ type: "alert_action", id: S.alert.id, action: o });
    S.alert = { clear: true };
  } else if (o === "done" || o === "snooze") {
    send({ type: "break_action", action: o });
    S.break = { on: false };
  }
  renderOverlay(); schedule();
});

// ---- screen off: PC asleep, night hours ------------------------------------------
function checkSleep() {
  const L = S.layout || {};
  let mode = null;
  if (S.pc_power?.asleep && L.pc_sleep && L.pc_sleep !== "none") mode = L.pc_sleep;
  const ns = L.night_start ?? -1, ne = L.night_end ?? -1;
  if (ns >= 0 && ne >= 0) {
    const d = new Date(), m = d.getHours() * 60 + d.getMinutes();
    const inNight = ns < ne ? m >= ns && m < ne : m >= ns || m < ne;
    if (inNight) mode = L.night_style || "off";
  }
  const awake = Date.now() < wakeUntil || !$("#overlay").hidden;
  const el = $("#screen-off");
  el.hidden = !mode || awake;
  el.classList.toggle("clock", mode === "clock");
  $("#dim-clock").hidden = mode !== "clock";
  $("#dim-date").hidden = mode !== "clock";
}
$("#screen-off").addEventListener("click", () => { wakeUntil = Date.now() + 60e3; checkSleep(); });

// ---- start -------------------------------------------------------------------
document.addEventListener("touchstart", unlockAudio, { once: true, passive: true });
document.addEventListener("gesturestart", (e) => e.preventDefault());
renderNav();
tick();
setInterval(tick, 1000);
// The weather waits for the companion's settings (place, units); without them
// for a while (the PC is off), it falls back to the defaults.
setTimeout(() => { if (!configSeen) loadWeather(); }, 8000);
connect();
render(true);
