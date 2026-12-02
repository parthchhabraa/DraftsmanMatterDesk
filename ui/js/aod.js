// Always-on display. Shown when the desk goes idle: a dim board with traces that
// route themselves slowly across the background, and outline ("skeleton") widgets
// for the things worth a glance: time, what's next, the month, study, weather,
// alarm, music. Everything nudges a few pixels each minute so nothing sits still.
// a parthchhabra production
import { S, clock, clockText, h, hhmm, mins, watch } from "./core.js";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const NS = "http://www.w3.org/2000/svg";
let root, canvas, ctx, layer, timers = [], unwatch = null, anim = null, running = false;

function s(tag, attrs = {}, ...kids) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  for (const k of kids) if (k != null) e.append(k);
  return e;
}

// ---------------------------------------------------------------- moving traces
// PCB-style traces: each runs on 45-degree headings, turns now and then, and
// leaves a fading copper line with a via at its head.
const DIRS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]].map(([x, y]) => { const l = Math.hypot(x, y); return [x / l, y / l]; });
let traces = [];
function spawn(W, H) {
  const edge = Math.floor(Math.random() * 4);
  const p = edge === 0 ? [0, Math.random() * H] : edge === 1 ? [W, Math.random() * H] : edge === 2 ? [Math.random() * W, 0] : [Math.random() * W, H];
  const d = edge === 0 ? 0 : edge === 1 ? 4 : edge === 2 ? 2 : 6;
  return { x: p[0], y: p[1], d, run: 40 + Math.random() * 120, life: 0, speed: 0.55 + Math.random() * 0.5 };
}
function frame() {
  if (!running) return;
  const W = canvas.width, H = canvas.height;
  // fade what's there so old traces dissolve
  ctx.fillStyle = "rgba(0,0,0,0.016)";
  ctx.fillRect(0, 0, W, H);
  for (let i = 0; i < traces.length; i++) {
    const t = traces[i];
    const [dx, dy] = DIRS[t.d];
    const nx = t.x + dx * t.speed * 2, ny = t.y + dy * t.speed * 2;
    ctx.strokeStyle = "rgba(212,154,74,0.5)";
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(t.x, t.y); ctx.lineTo(nx, ny); ctx.stroke();
    t.x = nx; t.y = ny; t.life++; t.run--;
    if (t.run <= 0) {
      // turn 45 degrees left or right and drop a via at the corner
      t.d = (t.d + (Math.random() < 0.5 ? 1 : 7)) % 8;
      t.run = 30 + Math.random() * 140;
      ctx.strokeStyle = "rgba(230,233,220,0.30)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(t.x, t.y, 3, 0, Math.PI * 2); ctx.stroke();
    }
    if (t.x < -20 || t.y < -20 || t.x > W + 20 || t.y > H + 20 || t.life > 1400) traces[i] = spawn(W, H);
  }
  anim = setTimeout(() => requestAnimationFrame(frame), 40);   // ~24 fps is plenty, and kind to the Pi
}

// ---------------------------------------------------------------- widgets
function upcoming(st) {
  const now = Date.now() / 1000;
  const evs = (st.calendar?.events || []).filter((e) => !e.all_day && e.end > now && e.start < now + 36 * 3600).map((e) => ({ t: e.title, s: e.start, e: e.end }));
  const plan = (st.plan?.blocks || []).filter((b) => b.end > now && b.kind === "study").map((b) => ({ t: b.label, s: b.start, e: b.end, study: true }));
  const allDay = (st.calendar?.events || []).filter((e) => e.all_day && e.start <= now + 3600 * 12 && e.end > now).map((e) => e.title);
  return { list: [...evs, ...plan].sort((a, b) => a.s - b.s).slice(0, 3), allDay };
}

function when(ev) {
  const now = Date.now() / 1000;
  if (ev.s <= now) return "now";
  const m = Math.round((ev.s - now) / 60);
  if (m < 60) return `in ${m} min`;
  const d = new Date(ev.s * 1000);
  const tomorrow = d.toDateString() !== new Date().toDateString();
  return `${tomorrow ? "tomorrow " : ""}${clockText(d)}`;
}

function monthMini() {
  const t = new Date(), first = new Date(t.getFullYear(), t.getMonth(), 1);
  const lead = (first.getDay() + 6) % 7, days = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate();
  const cells = [];
  ["M", "T", "W", "T", "F", "S", "S"].forEach((d) => cells.push(h("span.aw", d)));
  for (let i = 0; i < lead; i++) cells.push(h("span"));
  for (let d = 1; d <= days; d++) cells.push(h("span", { class: d === t.getDate() ? "today" : d < t.getDate() ? "past" : "" }, d));
  return h("div.amonth", h("div.alabel", MONTHS[t.getMonth()]), h("div.agrid", cells));
}

function studyRing(st) {
  const sd = st.study, t = st.timer;
  if (!sd) return null;
  const done = sd.today_min + (t ? Math.floor(t.elapsed / 60) : 0);
  const frac = Math.min(1, done / Math.max(1, sd.goal_min));
  const R = 26, C = 2 * Math.PI * R;
  const svg = s("svg", { viewBox: "0 0 64 64", class: "aring", "aria-hidden": "true" },
    s("circle", { cx: 32, cy: 32, r: R, class: "trk" }),
    s("circle", { cx: 32, cy: 32, r: R, class: `val${frac >= 1 ? " met" : ""}`, "stroke-dasharray": `${(frac * C).toFixed(1)} ${C.toFixed(1)}`, transform: "rotate(-90 32 32)" }));
  return h("div.aw-cell", svg, h("div", h("div.av", mins(done)), h("div.alabel", t ? `${t.subject} sprint on` : `of ${mins(sd.goal_min)} today`)));
}

function nextAlarm(st) {
  const al = (st.desk?.alarms || []).filter((a) => a.enabled);
  if (!al.length) return null;
  const now = new Date(), nowM = now.getHours() * 60 + now.getMinutes(), wd = (now.getDay() + 6) % 7;
  let best = null;
  for (const a of al) {
    const [H, M] = a.time.split(":").map(Number);
    for (let k = 0; k < 8; k++) {
      const day = (wd + k) % 7;
      if (a.days.length && !a.days.includes(day)) continue;
      if (k === 0 && H * 60 + M <= nowM) continue;
      const delta = k * 1440 + H * 60 + M - nowM;
      if (!best || delta < best.delta) best = { delta, a };
      break;
    }
  }
  if (!best) return null;
  return h("div.aw-cell", glyphBell(), h("div", h("div.av", hhmm(best.a.time)), h("div.alabel", best.a.label)));
}
function glyphBell() {
  return s("svg", { viewBox: "0 0 24 24", class: "aico", "aria-hidden": "true" },
    s("path", { d: "M6 17h12l-1.5-2V11a4.5 4.5 0 0 0-9 0v4z M10.5 19.5h3" }));
}
function glyphWx(kind) {
  const p = { clear: "M12 7a5 5 0 1 0 0 10a5 5 0 1 0 0-10z M12 2v2 M12 20v2 M2 12h2 M20 12h2",
    rain: "M7 15a4 4 0 0 1 .5-8A5 5 0 0 1 17 8a3.5 3.5 0 0 1 0 7z M9 18l-1 2 M13 18l-1 2 M17 18l-1 2",
    fog: "M4 9h16 M6 13h12 M4 17h16" }[kind] || "M7 17a4 4 0 0 1 .5-8A5 5 0 0 1 17 10a3.5 3.5 0 0 1 0 7z";
  return s("svg", { viewBox: "0 0 24 24", class: "aico", "aria-hidden": "true" }, s("path", { d: p }));
}

function paint() {
  if (!layer) return;
  const st = S.state, now = new Date(), c = clock(now);
  const up = upcoming(st), w = st.weather, m = st.music;
  const cds = (st.desk?.countdowns || []).filter((x) => x.days >= 0);
  layer.replaceChildren(
    h("div.aleft",
      h("div.atime", c.hm, c.ap ? h("span.aap", c.ap) : null),
      h("div.adate", `${DAYS[now.getDay()]}, ${now.getDate()} ${MONTHS[now.getMonth()]}`),
      up.allDay.length ? h("div.aallday", up.allDay.slice(0, 2).join(", ")) : null,
      h("div.anext", up.list.length
        ? up.list.map((e, i) => h("div.aev", { class: i === 0 ? "first" : "" }, h("span.awhen", when(e)), h("span.at", e.t)))
        : h("div.aev", h("span.at.dim", "Nothing else on today")))),
    h("div.aright",
      monthMini(),
      cds[0] ? h("div.acount", h("span.acn", cds[0].days), h("span.alabel", cds[0].days === 1 ? `day to ${cds[0].label}` : `days to ${cds[0].label}`)) : null),
    h("div.abottom",
      studyRing(st),
      w ? h("div.aw-cell", glyphWx(w.kind), h("div", h("div.av", `${w.temp}°`), h("div.alabel", w.desc))) : null,
      nextAlarm(st),
      m?.track && m.state === "playing" ? h("div.aw-cell.amusic", h("div.abars", h("i"), h("i"), h("i"), h("i")), h("div", { style: { minWidth: 0 } }, h("div.av.ellip", m.track), h("div.alabel.ellip", m.artist))) : null));
}

function shift() {
  // move everything a few pixels each minute so no edge stays lit in one place
  if (!layer) return;
  const x = Math.round((Math.random() - 0.5) * 14), y = Math.round((Math.random() - 0.5) * 10);
  layer.style.transform = `translate(${x}px, ${y}px)`;
}

export function showAOD(on) {
  root = root || document.getElementById("standby");
  if (!on) {
    root.hidden = true;
    running = false; clearTimeout(anim);
    timers.forEach(clearInterval); timers = [];
    unwatch && unwatch(); unwatch = null;
    return;
  }
  if (!root.hidden && running) return;
  root.hidden = false;
  root.classList.toggle("night", document.documentElement.dataset.theme === "night");
  if (!canvas) {
    canvas = h("canvas.atraces", { "aria-hidden": "true" });
    layer = h("div.alayer");
    root.replaceChildren(canvas, layer);
    ctx = canvas.getContext("2d");
  }
  canvas.width = innerWidth; canvas.height = innerHeight;
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  traces = Array.from({ length: 8 }, () => spawn(canvas.width, canvas.height));
  paint(); shift();
  timers.push(setInterval(paint, 20000), setInterval(shift, 60000));
  unwatch = watch(["calendar", "plan", "weather", "study", "timer", "music", "desk"], () => paint());
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) { running = true; frame(); }
}
