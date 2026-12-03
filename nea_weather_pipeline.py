#!/usr/bin/env python3
"""Fetch NEA's 2-hour forecast, store a snapshot in SQLite, and build a dashboard."""

from __future__ import annotations

import argparse
import html
import json
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import URLError
from urllib.request import Request, urlopen

API_URL = "https://api-open.data.gov.sg/v2/real-time/api/two-hr-forecast"


def fetch_forecast() -> dict:
    request = Request(API_URL, headers={"User-Agent": "NEA-weather-pipeline-example/1.0"})
    with urlopen(request, timeout=20) as response:
        payload = json.load(response)
    if payload.get("code") != 0:
        raise RuntimeError(f"API returned code {payload.get('code')}: {payload.get('errorMsg', '')}")
    data = payload.get("data") or {}
    items = data.get("items") or []
    if not items:
        raise RuntimeError("API response contained no forecast items")
    return payload


def save_snapshot(payload: dict, db_path: Path) -> tuple[str, int]:
    data = payload["data"]
    item = data["items"][0]
    areas = {entry["name"]: entry.get("label_location", {}) for entry in data.get("area_metadata", [])}
    fetched_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    rows = []
    for forecast in item.get("forecasts", []):
        area = forecast.get("area", "")
        coords = areas.get(area, {})
        rows.append((
            fetched_at, item.get("update_timestamp"), item.get("timestamp"),
            (item.get("valid_period") or {}).get("start"),
            (item.get("valid_period") or {}).get("end"), area,
            forecast.get("forecast", ""), coords.get("latitude"), coords.get("longitude"),
        ))
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(db_path) as connection:
        connection.execute("""CREATE TABLE IF NOT EXISTS forecasts (
            fetched_at TEXT NOT NULL, update_timestamp TEXT, forecast_timestamp TEXT,
            valid_start TEXT, valid_end TEXT, area TEXT NOT NULL, forecast TEXT NOT NULL,
            latitude REAL, longitude REAL,
            PRIMARY KEY (fetched_at, area))""")
        connection.execute("CREATE INDEX IF NOT EXISTS idx_forecasts_area_time ON forecasts(area, fetched_at)")
        connection.executemany("""INSERT OR IGNORE INTO forecasts
            (fetched_at, update_timestamp, forecast_timestamp, valid_start, valid_end,
             area, forecast, latitude, longitude) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""", rows)
    return fetched_at, len(rows)


def build_dashboard(db_path: Path, output_path: Path) -> int:
    with sqlite3.connect(db_path) as connection:
        connection.row_factory = sqlite3.Row
        rows = connection.execute("""SELECT f.* FROM forecasts f
            JOIN (SELECT area, MAX(fetched_at) AS latest FROM forecasts GROUP BY area) latest
            ON latest.area=f.area AND latest.latest=f.fetched_at ORDER BY f.area""").fetchall()
    latest_raw = rows[0]["fetched_at"] if rows else ""
    try:
        latest = datetime.fromisoformat(latest_raw).astimezone().strftime("%A, %d %b · %I:%M %p").replace(", 0", ", ")
    except (ValueError, TypeError):
        latest = "No data yet"
    valid_until = rows[0]["valid_end"] if rows else ""
    try:
        valid_until = datetime.fromisoformat(valid_until).astimezone().strftime("%I:%M %p")
    except (ValueError, TypeError):
        valid_until = "—"

    def weather_icon(forecast: str) -> tuple[str, str]:
        normalized = forecast.lower()
        if any(word in normalized for word in ("thunder", "rain", "shower", "drizzle")):
            return "🌧️", "rain"
        if "cloud" in normalized or "overcast" in normalized:
            return "⛅", "cloud"
        if "wind" in normalized or "haze" in normalized:
            return "🌬️", "wind"
        if "fair" in normalized or "sun" in normalized:
            return "☀️", "sun"
        return "🌤️", "default"

    cards = []
    for row in rows:
        icon, kind = weather_icon(row["forecast"])
        cards.append(f"""<article class="area-card" data-area="{html.escape(row['area'].lower(), quote=True)}"
            data-forecast="{html.escape(row['forecast'].lower(), quote=True)}">
          <div class="card-top"><span class="weather-icon {kind}" aria-hidden="true">{icon}</span>
            <span class="area-tag">AREA FORECAST</span></div>
          <h3>{html.escape(row['area'])}</h3>
          <p class="condition">{html.escape(row['forecast'])}</p>
          <p class="card-foot">Valid until <strong>{html.escape(valid_until)}</strong></p>
        </article>""")
    card_markup = "\n".join(cards)
    rain_count = sum(1 for row in rows if weather_icon(row["forecast"])[1] == "rain")
    document = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="3600">
  <meta name="description" content="Latest 2-hour weather forecast across Singapore, from NEA via data.gov.sg.">
  <title>Singapore Weather · NEA 2-hour forecast</title>
  <style>
    :root {{ color-scheme: light; --ink:#102a43; --muted:#627d98; --line:#e3ebf2; --teal:#117c78; }}
    * {{ box-sizing:border-box; }}
    body {{ margin:0; background:#f3f7fa; color:var(--ink); font:15px/1.5 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif; }}
    .page {{ width:min(1180px, calc(100% - 40px)); margin:0 auto; padding:34px 0 52px; }}
    .topline {{ display:flex; justify-content:space-between; align-items:center; gap:16px; margin-bottom:26px; }}
    .brand {{ display:flex; align-items:center; gap:11px; font-size:14px; font-weight:750; letter-spacing:.02em; }}
    .brand-mark {{ display:grid; place-items:center; width:36px; height:36px; border-radius:12px; background:#d8f0ec; color:var(--teal); font-size:19px; }}
    .source {{ color:var(--muted); font-size:12px; }}
    .hero {{ position:relative; overflow:hidden; padding:34px 38px; border-radius:24px; color:white;
      background:radial-gradient(ellipse at 88% 15%,rgba(95,212,195,.35),transparent 33%),linear-gradient(115deg,#102a43 0%,#155e75 70%,#117c78 100%); box-shadow:0 16px 38px rgba(16,42,67,.15); }}
    .hero::after {{ content:""; position:absolute; width:230px; height:230px; right:5%; bottom:-175px; border:1px solid rgba(255,255,255,.16); border-radius:50%; box-shadow:0 0 0 26px rgba(255,255,255,.035),0 0 0 54px rgba(255,255,255,.025); }}
    .eyebrow {{ margin:0 0 8px; color:#a9e5d9; font-size:11px; font-weight:800; letter-spacing:.14em; text-transform:uppercase; }}
    h1 {{ margin:0; max-width:670px; font-size:clamp(30px,5vw,46px); line-height:1.08; letter-spacing:-.04em; }}
    .hero-copy {{ margin:13px 0 0; color:#d3e5ed; font-size:15px; }}
    .hero-meta {{ display:flex; flex-wrap:wrap; gap:10px 22px; margin-top:24px; color:#e0edf2; font-size:13px; }}
    .hero-meta span::before {{ content:""; display:inline-block; width:7px; height:7px; margin:0 9px 1px 0; border-radius:50%; background:#78dfc0; }}
    .stats {{ display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:14px; margin:18px 0 32px; }}
    .stat {{ min-height:94px; padding:17px 20px; border:1px solid var(--line); border-radius:17px; background:#fff; box-shadow:0 4px 16px rgba(16,42,67,.035); }}
    .stat-label {{ color:var(--muted); font-size:12px; font-weight:650; }}
    .stat-value {{ margin-top:4px; font-size:24px; font-weight:780; letter-spacing:-.035em; }}
    .section-head {{ display:flex; justify-content:space-between; align-items:end; gap:18px; margin-bottom:14px; }}
    h2 {{ margin:0; font-size:22px; letter-spacing:-.025em; }}
    .section-note {{ margin:3px 0 0; color:var(--muted); font-size:13px; }}
    .tools {{ display:flex; align-items:center; gap:9px; }}
    .search {{ width:220px; padding:10px 13px; border:1px solid #d7e2eb; border-radius:11px; background:#fff; color:var(--ink); font:inherit; outline:none; }}
    .search:focus {{ border-color:#56aaa2; box-shadow:0 0 0 3px rgba(17,124,120,.12); }}
    .filter {{ padding:10px 12px; border:1px solid #d7e2eb; border-radius:11px; background:#fff; color:#35516c; font:inherit; cursor:pointer; }}
    .filter.active {{ border-color:#117c78; background:#e4f4f1; color:#086a66; }}
    .grid {{ display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:13px; }}
    .area-card {{ min-height:169px; padding:17px; border:1px solid var(--line); border-radius:17px; background:#fff; box-shadow:0 4px 14px rgba(16,42,67,.035); transition:transform .16s ease,box-shadow .16s ease; }}
    .area-card:hover {{ transform:translateY(-2px); box-shadow:0 9px 22px rgba(16,42,67,.09); }}
    .card-top {{ display:flex; align-items:center; justify-content:space-between; }}
    .weather-icon {{ display:grid; place-items:center; width:42px; height:42px; border-radius:14px; background:#edf5fb; font-size:24px; }}
    .weather-icon.rain {{ background:#e7f0fb; }} .weather-icon.sun {{ background:#fff5db; }} .weather-icon.cloud {{ background:#eaf4f5; }} .weather-icon.wind {{ background:#e9f4ef; }}
    .area-tag {{ color:#8296a8; font-size:9px; font-weight:800; letter-spacing:.12em; }}
    h3 {{ margin:14px 0 2px; font-size:16px; letter-spacing:-.015em; }}
    .condition {{ min-height:23px; margin:0; color:#42627a; font-size:13px; }}
    .card-foot {{ margin:14px 0 0; padding-top:10px; border-top:1px solid #eef2f6; color:#8296a8; font-size:11px; }}
    .card-foot strong {{ color:#506b80; font-weight:650; }}
    .empty {{ grid-column:1/-1; padding:28px; border:1px dashed #cbd9e4; border-radius:16px; color:var(--muted); text-align:center; }}
    footer {{ display:flex; justify-content:space-between; gap:14px; margin-top:27px; padding-top:17px; border-top:1px solid var(--line); color:#8296a8; font-size:11px; }}
    @media (max-width:900px) {{ .grid {{ grid-template-columns:repeat(3,minmax(0,1fr)); }} }}
    @media (max-width:650px) {{ .page {{ width:min(100% - 26px,1180px); padding-top:20px; }} .hero {{ padding:26px 23px; border-radius:19px; }} .stats {{ gap:9px; }} .stat {{ padding:13px; min-height:82px; }} .stat-value {{ font-size:20px; }} .section-head {{ align-items:stretch; flex-direction:column; }} .tools {{ width:100%; }} .search {{ flex:1; min-width:0; }} .grid {{ grid-template-columns:repeat(2,minmax(0,1fr)); gap:9px; }} .area-card {{ padding:13px; min-height:162px; }} footer {{ flex-direction:column; }} }}
    @media (max-width:390px) {{ .stats {{ grid-template-columns:1fr; }} .grid {{ grid-template-columns:1fr; }} }}
    @media (prefers-reduced-motion:reduce) {{ *,*::before,*::after {{ transition:none !important; scroll-behavior:auto !important; }} }}
  </style>
</head>
<body>
  <main class="page">
    <div class="topline"><div class="brand"><span class="brand-mark" aria-hidden="true">☁</span> SINGAPORE WEATHER</div><div class="source">Official NEA forecast · data.gov.sg</div></div>
    <section class="hero" aria-labelledby="title">
      <p class="eyebrow">Local forecast · next 2 hours</p>
      <h1 id="title">A quick look at the weather across Singapore.</h1>
      <p class="hero-copy">Area-by-area conditions from the latest NEA forecast snapshot.</p>
      <div class="hero-meta"><span>Updated {html.escape(latest)}</span><span>Forecast valid until {html.escape(valid_until)}</span></div>
    </section>
    <section class="stats" aria-label="Forecast summary">
      <div class="stat"><div class="stat-label">Areas covered</div><div class="stat-value">{len(rows)}</div></div>
      <div class="stat"><div class="stat-label">Rain or showers forecast</div><div class="stat-value">{rain_count} <span style="font-size:13px;color:#8296a8;font-weight:600">areas</span></div></div>
      <div class="stat"><div class="stat-label">Snapshot saved</div><div class="stat-value" style="font-size:18px">{html.escape(latest)}</div></div>
    </section>
    <section aria-labelledby="areas-title">
      <div class="section-head"><div><h2 id="areas-title">Forecast by area</h2><p class="section-note">Search for an area or filter to rainy conditions.</p></div>
        <div class="tools"><input class="search" id="search" type="search" placeholder="Search areas…" aria-label="Search forecast areas"><button class="filter" id="rain-filter" type="button" aria-pressed="false">☂ Rain only</button></div>
      </div>
      <div class="grid" id="forecast-grid">{card_markup or '<div class="empty">No forecast data yet. Run the pipeline to fetch the latest NEA forecast.</div>'}</div>
      <p class="section-note" id="result-count" aria-live="polite" style="margin-top:13px">Showing {len(rows)} areas</p>
    </section>
    <footer><span>Source: National Environment Agency via data.gov.sg</span><span>Forecasts describe expected conditions; they are not live sensor readings.</span></footer>
  </main>
  <script>
    const search = document.getElementById('search');
    const rainFilter = document.getElementById('rain-filter');
    const cards = [...document.querySelectorAll('.area-card')];
    const count = document.getElementById('result-count');
    let rainyOnly = false;
    function updateCards() {{
      const query = search.value.trim().toLowerCase();
      let visible = 0;
      for (const card of cards) {{
        const matches = card.dataset.area.includes(query) && (!rainyOnly || /rain|shower|thunder|drizzle/.test(card.dataset.forecast));
        card.hidden = !matches;
        if (matches) visible++;
      }}
      count.textContent = `Showing ${{visible}} of ${{cards.length}} areas`;
    }}
    search.addEventListener('input', updateCards);
    rainFilter.addEventListener('click', () => {{
      rainyOnly = !rainyOnly;
      rainFilter.setAttribute('aria-pressed', String(rainyOnly));
      rainFilter.classList.toggle('active', rainyOnly);
      updateCards();
    }});
  </script>
</body>
</html>"""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(document, encoding="utf-8")
    return len(rows)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=Path("data/nea_weather.sqlite"), help="SQLite database path")
    parser.add_argument("--dashboard", type=Path, default=Path("dashboard.html"), help="HTML dashboard output path")
    args = parser.parse_args()
    try:
        payload = fetch_forecast()
        fetched_at, saved = save_snapshot(payload, args.db)
        areas = build_dashboard(args.db, args.dashboard)
    except (URLError, TimeoutError, RuntimeError, KeyError, ValueError, sqlite3.Error, OSError) as error:
        print(f"Pipeline failed: {error}", file=sys.stderr)
        return 1
    print(f"Fetched at {fetched_at}; saved {saved} area forecasts to {args.db}")
    print(f"Dashboard refreshed with {areas} areas: {args.dashboard}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
