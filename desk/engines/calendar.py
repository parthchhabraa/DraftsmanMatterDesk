"""Your calendar on the desk.

Reads one or more iCal links (Google Calendar: Settings, your calendar,
"Secret address in iCal format"). Recurring events are expanded, all-day events
kept separate, and a heads-up chime fires a few minutes before timed events.
The links are secrets: they live only in config/desk.toml.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import time

import httpx

from .base import Engine

WINDOW_DAYS = 42


def _local(v) -> dt.datetime:
    """icalendar gives date, naive datetime or aware datetime. Make it local naive."""
    if isinstance(v, dt.datetime):
        return v.astimezone().replace(tzinfo=None) if v.tzinfo else v
    return dt.datetime.combine(v, dt.time())


class CalendarEngine(Engine):
    name = "calendar"

    def __init__(self, desk):
        super().__init__(desk)
        c = getattr(self.cfg, "calendar", None)
        self.sources = list(getattr(c, "ics_urls", []) or []) if c else []
        self.names = list(getattr(c, "names", []) or []) if c else []
        self.remind_min = int(getattr(c, "remind_min", 10)) if c else 10
        self.events: list[dict] = []
        self._reminded: set[str] = set()

    def start(self):
        if self.demo:
            self.events = _demo_events()
            self._publish(None)
        elif not self.sources:
            self.hub.publish("calendar", {"configured": False, "events": []})
        else:
            self._polling = True
            self.every(600, self.refresh)
        self.every(30, self._remind, first_delay=5)

    def set_sources(self, urls: list[str], names: list[str]):
        """Called from the desk's settings: save the links to desk.toml and start reading them now."""
        clean = []
        for u in urls:
            u = u.strip().replace("webcal://", "https://", 1)
            if not u:
                continue
            if not u.startswith("https://"):
                raise ValueError("Calendar links must start with https://")
            clean.append(u)
        from ..config import save_section
        save_section("calendar", {"ics_urls": clean, "names": names[:len(clean)], "remind_min": self.remind_min})
        self.sources, self.names = clean, names[:len(clean)]
        if not clean:
            self.events = []
            self.hub.publish("calendar", {"configured": False, "events": []})
            return
        if not getattr(self, "_polling", False):
            self._polling = True
            self.every(600, self.refresh, first_delay=600)
        self.spawn(self.refresh)

    def _publish(self, error):
        hosts = []
        for u in self.sources:   # what the screen may show about each link: never the secret path
            h = u.split("/")[2] if "//" in u else "link"
            hosts.append("Google Calendar" if "google.com" in h else h)
        self.hub.publish("calendar", {"configured": True, "events": self.events, "error": error,
                                      "updated": int(time.time()), "names": self._names(), "hosts": hosts})

    def _names(self):
        return [self.names[i] if i < len(self.names) else f"Calendar {i + 1}" for i in range(len(self.sources) or 1)]

    def refresh(self):
        import icalendar
        import recurring_ical_events
        start = dt.datetime.combine(dt.date.today() - dt.timedelta(days=1), dt.time())
        end = start + dt.timedelta(days=WINDOW_DAYS)
        out, errors = [], []
        for idx, url in enumerate(self.sources):
            try:
                r = httpx.get(url, timeout=20, follow_redirects=True)
                r.raise_for_status()
                cal = icalendar.Calendar.from_ical(r.content)
                for ev in recurring_ical_events.of(cal).between(start, end):
                    if str(ev.get("STATUS", "")).upper() == "CANCELLED" or str(ev.get("TRANSP", "")).upper() == "TRANSPARENT" and not ev.get("SUMMARY"):
                        continue
                    s_raw = ev.get("DTSTART").dt
                    e_raw = ev.get("DTEND").dt if ev.get("DTEND") else None
                    all_day = not isinstance(s_raw, dt.datetime)
                    s = _local(s_raw)
                    e = _local(e_raw) if e_raw else s + (dt.timedelta(days=1) if all_day else dt.timedelta(hours=1))
                    title = str(ev.get("SUMMARY") or "Busy").strip()[:80]
                    uid = hashlib.sha1(f"{ev.get('UID')}|{s.isoformat()}".encode()).hexdigest()[:12]
                    out.append({"id": uid, "title": title, "start": int(s.timestamp()), "end": int(e.timestamp()),
                                "all_day": all_day, "cal": idx, "where": str(ev.get("LOCATION") or "").strip()[:60]})
            except Exception as e:  # noqa: BLE001 - one bad link must not hide the others
                errors.append(f"{self._names()[idx]}: {type(e).__name__}")
                self.hub.note(f"calendar {idx + 1}: {e}", "warn")
        out.sort(key=lambda x: (x["start"], not x["all_day"]))
        if out or not errors:
            self.events = out
        self._publish("; ".join(errors) or None)

    def _remind(self):
        if self.remind_min <= 0:
            return
        now = time.time()
        for ev in self.events:
            if ev["all_day"]:
                continue
            lead = ev["start"] - now
            key = f"{ev['id']}|{ev['start']}"
            if 0 < lead <= self.remind_min * 60 and key not in self._reminded:
                self._reminded.add(key)
                mins = max(1, round(lead / 60))
                self.hub.toast(f"{ev['title']} in {mins} min", "good")
                self.hub.event("chime", {"kind": "calendar"})
                self.desk.system.wake()
        if len(self._reminded) > 400:
            self._reminded = set(list(self._reminded)[-100:])


def _demo_events():
    now = dt.datetime.now()
    d0 = dt.datetime.combine(now.date(), dt.time())
    def ev(day, h, m, mins, title, cal=0, where=""):
        s = d0 + dt.timedelta(days=day, hours=h, minutes=m)
        return {"id": f"d{day}{h}{m}", "title": title, "start": int(s.timestamp()),
                "end": int((s + dt.timedelta(minutes=mins)).timestamp()), "all_day": False, "cal": cal, "where": where}
    def allday(day, title, days=1, cal=1):
        s = d0 + dt.timedelta(days=day)
        return {"id": f"a{day}{title[:4]}", "title": title, "start": int(s.timestamp()),
                "end": int((s + dt.timedelta(days=days)).timestamp()), "all_day": True, "cal": cal, "where": ""}
    soon = now + dt.timedelta(minutes=38)
    return sorted([
        allday(0, "Pre-board 1: Chemistry week"),
        ev(0, soon.hour, soon.minute, 60, "Gym", 0, "Anytime Fitness"),
        ev(0, 21, 0, 30, "Call with Daksh: RYC venues"),
        ev(1, 16, 0, 90, "Uniity: Physics test", 0, "Uniity Academy"),
        ev(2, 10, 30, 60, "Physics pre-board", 1, "DPS Udaipur"),
        ev(3, 18, 30, 120, "RYC core meet"),
        allday(5, "Maths pre-board", cal=1),
        ev(7, 17, 0, 60, "Gym"),
        ev(9, 11, 0, 45, "IELTS speaking mock"),
        allday(12, "UCAS deadline", cal=1),
        ev(16, 9, 0, 180, "AITS 5"),
    ], key=lambda x: (x["start"], not x["all_day"]))
