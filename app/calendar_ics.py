from __future__ import annotations

import time
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Any

import httpx
import recurring_ical_events
from icalendar import Calendar

JST = timezone(timedelta(hours=9))
_CACHE_TTL_SECONDS = 600
_ics_cache: dict[str, tuple[float, bytes]] = {}


def parse_ics_events(
    ics_bytes: bytes,
    start_date: date,
    end_date: date,
) -> dict[str, list[dict[str, str]]]:
    """Parse an iCalendar (.ics) feed and return events grouped by YYYY-MM-DD (JST)."""
    cal = Calendar.from_ical(ics_bytes)
    # recurring_ical_events end boundary is exclusive for dates, so add 1 day
    raw_events = recurring_ical_events.of(cal).between(
        start_date,
        end_date + timedelta(days=1),
    )

    grouped: dict[str, list[dict[str, str]]] = defaultdict(list)
    seen: set[tuple[str, str, str]] = set()

    for component in raw_events:
        summary = str(component.get("SUMMARY", "") or "").strip()
        if not summary:
            continue
        location = str(component.get("LOCATION", "") or "").strip()

        dtstart_prop = component.get("DTSTART")
        if dtstart_prop is None:
            continue
        dtstart = dtstart_prop.dt

        if isinstance(dtstart, datetime):
            if dtstart.tzinfo is not None:
                dt_jst = dtstart.astimezone(JST)
            else:
                dt_jst = dtstart
            ev_date = dt_jst.date()
            ev_time = dt_jst.strftime("%H:%M")
        elif isinstance(dtstart, date):
            ev_date = dtstart
            ev_time = "終日"
        else:
            continue

        if ev_date < start_date or ev_date > end_date:
            continue

        day_key = ev_date.isoformat()
        dedup_key = (day_key, ev_time, summary)
        if dedup_key in seen:
            continue
        seen.add(dedup_key)

        grouped[day_key].append(
            {
                "time": ev_time,
                "summary": summary,
                "location": location,
            }
        )

    for day_key in grouped:
        grouped[day_key].sort(key=lambda e: (0 if e["time"] == "終日" else 1, e["time"], e["summary"]))

    return dict(grouped)


def fetch_calendar_events(
    ical_url: str,
    start_date_str: str,
    end_date_str: str,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Fetch and parse Google Calendar events from a private iCal (.ics) URL."""
    url = (ical_url or "").strip()
    if not url:
        return {"configured": False, "events_by_date": {}, "total_events": 0}

    start_d = date.fromisoformat(start_date_str)
    end_d = date.fromisoformat(end_date_str)
    if end_d < start_d:
        start_d, end_d = end_d, start_d

    now = time.monotonic()
    cached = _ics_cache.get(url)
    if not force_refresh and cached and (now - cached[0]) < _CACHE_TTL_SECONDS:
        ics_bytes = cached[1]
    else:
        resp = httpx.get(url, timeout=15.0, follow_redirects=True)
        resp.raise_for_status()
        ics_bytes = resp.content
        _ics_cache[url] = (now, ics_bytes)

    events_by_date = parse_ics_events(ics_bytes, start_d, end_d)
    total = sum(len(v) for v in events_by_date.values())
    return {
        "configured": True,
        "start_date": start_d.isoformat(),
        "end_date": end_d.isoformat(),
        "total_events": total,
        "events_by_date": events_by_date,
    }
