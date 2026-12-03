import { S, act, api, clockText, confirmBox, h, put, skLines } from "../core.js";
import { textInput } from "../osk.js";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WD = ["M", "T", "W", "T", "F", "S", "S"];
let view = "agenda", els, keys, month = null, picked = null;

const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const sameDay = (a, b) => dayKey(a) === dayKey(b);
const at = (ts) => clockText(new Date(ts * 1000));
const repaint = () => page.update(S.state);

// all events (calendar + today's plan blocks) touching a given local day
export function eventsOn(st, day) {
  const d0 = new Date(day); d0.setHours(0, 0, 0, 0);
  const s0 = d0.getTime() / 1000, s1 = s0 + 86400;
  const evs = (st.calendar?.events || []).filter((e) => e.start < s1 && e.end > s0);
  const plan = sameDay(d0, new Date()) ? (st.plan?.blocks || []).map((b) => ({ ...b, title: b.label, plan: true })) : [];
  return [...evs, ...plan].sort((a, b) => (b.all_day ? 1 : 0) - (a.all_day ? 1 : 0) || a.start - b.start);
}

function relDay(d) {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const diff = Math.round((new Date(d).setHours(0, 0, 0, 0) - t) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}`;
}

function evRow(e) {
  const now = Date.now() / 1000, live = !e.all_day && e.start <= now && now < e.end, past = !e.all_day && e.end <= now;
  return h("div.evrow", { class: `${past ? "past" : ""}${live ? " live" : ""}` },
    h("span.evtime", e.all_day ? "All day" : `${at(e.start)}`),
    h("i.evmark", { class: e.plan ? `plan ${e.kind}` : `c${e.cal % 3}` }),
    h("div.grow", { style: { minWidth: 0 } }, h("div.ellip", e.title),
      h("div.small.dim.ellip", e.all_day ? (e.end - e.start > 86400 ? `${Math.round((e.end - e.start) / 86400)} days` : "") : `until ${at(e.end)}${e.where ? `, ${e.where}` : ""}${e.plan ? ", from your plan" : ""}`)),
    live ? h("span.small.ok-t", "now") : null);
}

function agenda(st) {
  const cal = st.calendar;
  if (!cal) return h("div.col", skLines(5));
  const groups = [];
  const base = new Date();
  for (let i = 0; i < 21; i++) {
    const d = new Date(base); d.setDate(base.getDate() + i);
    const evs = eventsOn(st, d).filter((e) => i === 0 || !e.plan);
    if (evs.length || i === 0) groups.push(h("div.evday", h("div.evhead", relDay(d)),
      evs.length ? evs.map(evRow) : h("div.small.dim", { style: { padding: "6px 0" } }, "Nothing on")));
  }
  return h("div.scroll.grow", !cal.configured ? notLinked() : null, ...groups);
}

async function linkCalendar() {
  const cal = S.state.calendar || {};
  if (cal.configured) {
    const n = (cal.hosts || []).length;
    const keep = await confirmBox(`${n} calendar link${n === 1 ? "" : "s"} saved (${(cal.names || []).join(", ")}). Remove them all?`, "Remove", { danger: true });
    if (keep) act(null, () => api("/api/calendar/sources", { urls: [], names: [] }), "Calendar links removed");
    return;
  }
  const url = await textInput("Secret iCal address", "", { placeholder: "https://calendar.google.com/calendar/ical/...", goLabel: "Save", multiline: true });
  if (!url?.trim()) return;
  act(null, () => api("/api/calendar/sources", { urls: [url.trim()], names: ["Personal"] }), "Calendar linked. Reading it now");
}

function notLinked() {
  return h("div.empty", h("b", "Your calendar is not linked yet. "),
    "In Google Calendar on your Mac: Settings, click your calendar, copy \"Secret address in iCal format\", then tap Link calendar. Your plan blocks still show here.");
}

function monthGrid(st) {
  const m = month || new Date();
  const first = new Date(m.getFullYear(), m.getMonth(), 1);
  const start = new Date(first); start.setDate(1 - ((first.getDay() + 6) % 7));
  const today = new Date();
  const sel = picked || today;
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start); d.setDate(start.getDate() + i);
    const n = eventsOn(st, d).filter((e) => !e.plan).length;
    cells.push(h("button.mcell", {
      class: `${d.getMonth() !== m.getMonth() ? "out" : ""}${sameDay(d, today) ? " today" : ""}${sameDay(d, sel) ? " sel" : ""}`,
      "aria-label": `${relDay(d)}, ${n} events`, onclick: () => { picked = d; repaint(); },
    }, h("span", d.getDate()), h("span.dots", ...Array.from({ length: Math.min(n, 3) }, () => h("i")))));
  }
  const list = eventsOn(st, sel);
  return h("div.row.stack.grow", { style: { minHeight: 0 } },
    h("div.col", { style: { flex: "none" } },
      h("div.h", `${MONTHS[m.getMonth()]} ${m.getFullYear()}`),
      h("div.mgrid", ...WD.map((w) => h("span.mwd", w)), ...cells)),
    h("div.col.grow.scroll.mlist", h("div.evhead", relDay(sel)), list.length ? list.map(evRow) : h("div.small.dim", "Nothing on")));
}

function paintKeys(st) {
  const cal = st.calendar || {};
  const k = [
    h("div.klabel", "View"),
    h(`button.pad${view === "agenda" ? "" : ".ghost"}`, { onclick: () => { view = "agenda"; paintKeys(S.state); repaint(); } }, "Agenda"),
    h(`button.pad${view === "month" ? "" : ".ghost"}`, { onclick: () => { view = "month"; paintKeys(S.state); repaint(); } }, "Month"),
  ];
  if (view === "month") k.push(h("div.row", { style: { gap: "6px" } },
    h("button.pad.ghost.grow", { "aria-label": "Previous month", onclick: () => { const m = month || new Date(); month = new Date(m.getFullYear(), m.getMonth() - 1, 1); repaint(); } }, "Prev"),
    h("button.pad.ghost.grow", { "aria-label": "Next month", onclick: () => { const m = month || new Date(); month = new Date(m.getFullYear(), m.getMonth() + 1, 1); repaint(); } }, "Next")),
    h("button.pad.ghost", { onclick: () => { month = null; picked = null; repaint(); } }, "Today"));
  k.push(h("div.spacer"));
  if (!S.state.meta?.demo) k.push(h("button.pad.ghost", { onclick: linkCalendar }, cal.configured ? "Calendar links" : "Link calendar"));
  if (cal.configured) {
    if (cal.error) k.push(h("div.klabel.warn-t", `Could not read ${cal.error}`));
    k.push(h("div.klabel", cal.updated ? `Synced ${at(cal.updated)}` : "Syncing"),
      h("button.pad.ghost", { onclick: (e) => act(e.currentTarget, () => api("/api/calendar/refresh", {}), "Syncing your calendar") }, "Sync now"));
  }
  keys.replaceChildren(...k);
}

const page = {
  id: "calendar", label: "Calendar", des: "U3", title: "Calendar",
  topics: ["calendar", "plan"],
  mount(root, k, opts) {
    keys = k; if (opts.view) view = opts.view;
    els = { body: h("div.col.grow") };
    root.append(h("div.page", els.body));
    paintKeys(S.state);
  },
  update(st) {
    put(els.body, [view, st.calendar?.events, st.calendar?.configured, st.plan?.blocks, month?.getTime(), picked?.getTime(), Math.floor(Date.now() / 60000)],
      () => (view === "month" ? monthGrid(st) : agenda(st)));
    put(keys, [view, st.calendar?.updated, st.calendar?.error, st.calendar?.configured], () => { paintKeys(st); return [...keys.childNodes]; });
  },
};
export default page;
