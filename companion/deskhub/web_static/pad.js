// The Pad page and the dot-matrix themes ("ink" is dark, "paper" is light).
// Loaded after app.js and uses its state (S, cfg, weather, send, ...).
"use strict";

// ---- 5 x 7 dot font ------------------------------------------------------------
// Each glyph is 7 rows of 5 columns; "#" is a lit dot.
const DOT_FONT = (() => {
  const g = {
    "0": [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
    "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
    "2": [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
    "3": ["#####", "...#.", "..#..", "...#.", "....#", "#...#", ".###."],
    "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
    "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
    "6": ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."],
    "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
    "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
    "9": [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
    ":": [".", "#", "#", ".", "#", "#", "."],
    ".": [".", ".", ".", ".", ".", ".", "#"],
    "°": [".#.", "#.#", ".#.", "...", "...", "...", "..."],
    "-": ["....", "....", "....", "####", "....", "....", "...."],
    "%": ["##..#", "##.#.", "...#.", "..#..", ".#...", ".#.##", "#..##"],
    " ": ["..", "..", "..", "..", "..", "..", ".."],
    "A": [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
    "B": ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
    "C": [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
    "D": ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
    "E": ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
    "F": ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
    "G": [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".####"],
    "H": ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
    "I": ["###", ".#.", ".#.", ".#.", ".#.", ".#.", "###"],
    "J": ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
    "K": ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
    "L": ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
    "M": ["#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"],
    "N": ["#...#", "#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#"],
    "O": [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
    "P": ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
    "Q": [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
    "R": ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
    "S": [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
    "T": ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
    "U": ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
    "V": ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
    "W": ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "#.#.#", ".#.#."],
    "X": ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
    "Y": ["#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."],
    "Z": ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
    // pictures for tiles
    ">_": ["#......", ".#.....", "..#....", ".#.....", "#......", ".......", "...####"],
    "↗": ["..####", "....##", "...#.#", "..#..#", ".#....", "#.....", "......"],
    "▶": ["#....", "##...", "###..", "####.", "###..", "##...", "#...."],
    "❚❚": ["###.###", "###.###", "###.###", "###.###", "###.###", "###.###", "###.###"],
  };
  return g;
})();

// An SVG of text in dots. `dim` lists character indexes drawn faint (the clock's colon).
function dotText(text, { cls = "", dim = [], gap = 1 } = {}) {
  let x = 0, rects = "";
  const chars = DOT_FONT[text] ? [text] : [...String(text).toUpperCase()];
  chars.forEach((ch, i) => {
    const g = DOT_FONT[ch] || DOT_FONT[" "];
    const faint = dim.includes(i) ? ' class="faint"' : "";
    g.forEach((row, y) => [...row].forEach((c, cx) => {
      if (c === "#") rects += `<rect${faint} x="${x + cx + 0.07}" y="${y + 0.07}" width=".86" height=".86"/>`;
    }));
    x += g[0].length + gap;
  });
  const w = Math.max(1, x - gap);
  return `<svg class="dots ${cls}" viewBox="0 0 ${w} 7" style="aspect-ratio:${w}/7" aria-label="${esc(text)}">${rects}</svg>`;
}

// ---- theme --------------------------------------------------------------------------
const THEMES = ["ink", "paper", "classic"];
function themeName() {
  const t = localStorage.getItem("deskhub.theme") || cfg.theme || "auto";
  if (THEMES.includes(t)) return t;
  return matchMedia("(prefers-color-scheme: light)").matches ? "paper" : "ink";
}
function applyTheme() {
  const t = themeName();
  document.body.dataset.theme = t;
  const bg = getComputedStyle(document.body).getPropertyValue("--bg").trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg || "#0e1016");
}
function nextTheme() {
  const t = THEMES[(THEMES.indexOf(themeName()) + 1) % THEMES.length];
  localStorage.setItem("deskhub.theme", t);
  applyTheme();
  render(true);
}
matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", applyTheme);

// ---- pad ------------------------------------------------------------------------------
PAGE_ICONS.pad = "dashboard";
const KEY_SIGNS = { ctrl: "⌃", control: "⌃", alt: "⌥", option: "⌥", opt: "⌥", shift: "⇧", cmd: "⌘", command: "⌘", win: "⊞", super: "⊞" };
const keyHint = (h) => String(h || "").split("+").map((k) => KEY_SIGNS[k.trim().toLowerCase()] || k.trim().toUpperCase()).join("");
const KIND_LABEL = { app: ["Open", "App"], link: ["Open", "Link"], keys: ["Keys", ""], media: ["Media", ""], lock: ["Lock", ""], volume: ["Sound", ""], mic: ["Mic", ""] };

const padLabel = (l, r = "") => `<div class="p-label"><span>${esc(l)}</span><span>${esc(r)}</span></div>`;

function padTiles() {
  const t = S.tiles?.tiles || [];
  const lit = new Set(S.tile_state?.on || []);
  const all = t.map((x, i) => ({ ...x, i, on: lit.has(i), mic: x.kind === "mic" || /^mic/.test(x.icon || "") }));
  const mic = all.find((x) => x.mic);
  // The volume column already does volume, so those tiles stay on the Shortcuts page.
  const rest = all.filter((x) => x !== mic && x.kind !== "volume");
  return { mic, rest };
}

function padClock() {
  const d = new Date();
  let h = d.getHours();
  const ampm = h >= 12 ? "PM" : "AM";
  if (!cfg.clock_24h) h = h % 12 || 12;
  const hh = cfg.clock_24h ? String(h).padStart(2, "0") : String(h);
  const t = `${hh}:${String(d.getMinutes()).padStart(2, "0")}`;
  const date = `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return `<div class="p-card p-clock" data-go="timer">${padLabel(date, cfg.clock_24h ? "Local" : ampm)}
    <div class="p-big">${dotText(t, { cls: "clock", dim: d.getSeconds() % 2 ? [hh.length] : [] })}</div></div>`;
}

function padWeather() {
  const c = weather?.current;
  if (!c) return `<div class="p-card p-weather" data-go="weather">${padLabel("Weather")}<div class="p-note">${weatherFailed ? "Offline" : "Loading…"}</div></div>`;
  const d = weather.daily;
  const hi = Math.round(d?.temperature_2m_max?.[0]), lo = Math.round(d?.temperature_2m_min?.[0]);
  return `<div class="p-card p-weather" data-go="weather">${padLabel(cfg.city || "Weather")}<span class="mi p-wx">${wxIcon(c.weather_code, c.is_day)}</span>
    <div class="p-mid">${dotText(`${Math.round(c.temperature_2m)}°`)}</div>
    <div class="p-foot">${esc(wxText(c.weather_code))} · H${hi} L${lo}</div></div>`;
}

function padNowPlaying() {
  const cur = mediaNow();
  if (!cur) return `<div class="p-card p-now" data-go="media">${padLabel("Now playing")}
    <div class="p-song"><canvas class="p-art" data-art=""></canvas><div class="grow"><b class="ellipsis">Nothing playing</b><span class="ellipsis">Play something on the computer</span></div></div>
    <div class="p-progress">${"<i></i>".repeat(24)}</div></div>`;
  const { m, art, pos } = cur;
  const segs = 24, lit = m.dur ? Math.round((pos / m.dur) * segs) : 0;
  return `<div class="p-card p-now" data-go="media">${padLabel("Now playing", m.dur ? `${fmtMMSS(pos)} / ${fmtMMSS(m.dur)}` : m.source || "")}
    <div class="p-song"><canvas class="p-art" data-art="${art ? art.url.length + ":" + art.url.slice(-24) : ""}"></canvas>
      <div class="grow"><b class="ellipsis">${esc(m.title)}</b><span class="ellipsis">${esc(m.artist)}</span></div></div>
    <div class="p-progress">${[...Array(segs)].map((_, i) => `<i class="${i < lit ? "on" : ""}"></i>`).join("")}</div></div>`;
}

function padMedia() {
  const cur = mediaNow();
  const playing = cur?.m.playing;
  const src = cur ? String(cur.m.source || cur.m.name || "").slice(0, 12) : "";
  return `<button class="p-card p-tap p-play ${cur ? "" : "idle"}" data-media="toggle" data-kind="${cur?.kind || "pc"}">${padLabel("Media", src)}
    <div class="p-mid">${dotText(playing ? "❚❚" : "▶", { cls: "glyph" })}</div><div class="p-foot">${playing ? "Pause" : "Play"}</div></button>`;
}

function padMic(mic) {
  if (!mic) return "";
  const live = !mic.on;                  // the tile is lit while the mic is muted
  return `<button class="p-card p-tap p-mic ${live ? "live" : "muted"}" data-pad-tile="${mic.i}">${padLabel("Mic", keyHint(mic.hint))}
    <div class="p-mid row">${live ? '<span class="p-rec"></span>' : ""}${dotText(live ? "LIVE" : "MUTED")}</div>
    <div class="p-foot">${live ? "Tap to mute" : "Tap to unmute"}</div></button>`;
}

function padTile(t) {
  const [l, r] = KIND_LABEL[t.kind] || ["Open", ""];
  const pic = t.icon === "terminal" ? dotText(">_", { cls: "glyph" }) : t.kind === "link" ? dotText("↗", { cls: "glyph" }) : icon(t.icon, "p-icon");
  return `<button class="p-card p-tap p-tile ${t.on ? "lit" : ""}" data-pad-tile="${t.i}">${padLabel(l, t.kind === "keys" ? keyHint(t.hint) : r)}
    <div class="p-mid">${pic}</div><div class="p-foot ellipsis">${esc(t.label)}</div></button>`;
}

const VOL_SEGS = 11;
function padVolume() {
  const v = S.volume;
  const vol = v?.found ? v.vol : 0, mute = !!v?.mute;
  const lit = mute ? 0 : Math.round((vol / 100) * VOL_SEGS);
  return `<div class="p-card p-vol ${v?.found ? "" : "idle"} ${mute ? "muted" : ""}">${padLabel("Vol")}
    <div class="p-segs" data-vol-drag>${[...Array(VOL_SEGS)].map((_, i) => `<i class="${VOL_SEGS - i <= lit ? "on" : ""}"></i>`).join("")}</div>
    <button class="p-volnum" data-pad-mute>${mute ? dotText("MUTE", { cls: "small" }) : dotText(String(vol))}</button></div>`;
}

PAGES.pad = () => {
  const { mic, rest } = padTiles();
  const cells = mic ? 2 : 3;               // shortcut cells in the bottom row besides the mic
  const tiles = rest.slice(0, cells + 3);  // and up to one more row of three
  const rows = tiles.length > cells ? 4 : 3;
  const status = !sockOpen ? "Connecting" : !linkOnline ? "Waiting for the computer" : "Paired";
  return `<div class="pad" style="--rows:${rows}">
    <header class="p-head"><span class="p-dot ${sockOpen && linkOnline ? "on" : ""}"></span><span>${esc(status)}</span><span class="sep">·</span><span class="ellipsis">${esc((cfg.host || "").replace(/[-_]/g, " "))}</span>
      <span class="grow"></span><span class="p-addr">${esc(location.host)}</span>
      <button class="p-theme" data-theme-next title="Theme">${icon("contrast")}</button></header>
    <div class="p-grid">
      ${padClock()}${padWeather()}${padVolume()}
      ${padNowPlaying()}${padMedia()}
      ${padMic(mic)}${tiles.map(padTile).join("")}
      ${!mic && !tiles.length ? `<div class="p-card p-hint">${padLabel("Shortcuts")}<div class="p-note">Add [[shortcuts]] in config.toml, or run deskhub-shortcuts</div></div>` : ""}
    </div></div>`;
};

// Cover art as a halftone of dots, redrawn only when the picture changes.
afterRender.pad = () => {
  const c = document.querySelector(".p-art");
  if (!c || c.dataset.drawn === c.dataset.art + c.clientWidth) return;
  c.dataset.drawn = c.dataset.art + c.clientWidth;
  const n = 9, size = c.clientWidth || 80, ratio = devicePixelRatio || 1;
  c.width = c.height = size * ratio;
  const ctx = c.getContext("2d");
  ctx.scale(ratio, ratio);
  const ink = getComputedStyle(document.body).getPropertyValue("--text").trim() || "#eee";
  const step = size / n;
  const dots = (lum) => {
    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = ink;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const r = (step / 2) * (0.25 + 0.75 * lum(x, y));
      ctx.beginPath(); ctx.arc(x * step + step / 2, y * step + step / 2, r * 0.9, 0, Math.PI * 2); ctx.fill();
    }
  };
  const cur = mediaNow();
  if (!cur?.art) return dots(() => 0.55);
  const img = new Image();
  img.onload = () => {
    const s = document.createElement("canvas"); s.width = s.height = n;
    const sc = s.getContext("2d"); sc.drawImage(img, 0, 0, n, n);
    const px = sc.getImageData(0, 0, n, n).data;
    const dark = document.body.dataset.theme !== "paper";
    dots((x, y) => { const i = (y * n + x) * 4, l = (0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2]) / 255; return dark ? l : 1 - l; });
  };
  img.src = cur.art.url;
};

let volLast = 0;
function padSetVolume(e, el) {
  const r = el.getBoundingClientRect();
  const across = r.width > r.height;      // a row when the iPad is upright
  const f = across ? (e.clientX - r.left) / r.width : 1 - (e.clientY - r.top) / r.height;
  const v = Math.round(clamp(f, 0, 1) * 100);
  if (!S.volume?.found) return;
  S.volume.vol = v; S.volume.mute = false;
  holdUntil = 0; render(true); holdUntil = Date.now() + 1500;
  if (Date.now() - volLast > 120 || e.type === "pointerup") { volLast = Date.now(); send({ type: "volume", cmd: "set", id: 0, value: v }); }
}
document.addEventListener("pointerdown", (e) => {
  const el = e.target.closest("[data-vol-drag]");
  if (!el) return;
  e.preventDefault();
  padSetVolume(e, el);
  const move = (ev) => padSetVolume(ev, document.querySelector("[data-vol-drag]"));
  const up = (ev) => { padSetVolume(ev, document.querySelector("[data-vol-drag]")); removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
});
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-theme-next]")) return nextTheme();
  const t = e.target.closest("[data-pad-tile]");
  if (t) {
    const i = +t.dataset.padTile;
    send({ type: "shortcut", id: i });
    if (navigator.vibrate) navigator.vibrate(10);
    const tile = S.tiles?.tiles?.[i];
    if (tile && (tile.kind === "mic" || /^mic/.test(tile.icon || ""))) {
      // Show the change now; the companion confirms it with tile_state.
      const on = new Set(S.tile_state?.on || []);
      on.has(i) ? on.delete(i) : on.add(i);
      S.tile_state = { type: "tile_state", on: [...on] };
      render(true);
    }
    return;
  }
  if (e.target.closest("[data-pad-mute]") && S.volume?.found) {
    S.volume.mute = !S.volume.mute;
    send({ type: "volume", cmd: "mute", id: 0, value: S.volume.mute ? 1 : 0 });
    render(true);
  }
});

applyTheme();
render(true);
