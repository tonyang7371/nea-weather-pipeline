import { DatabaseSync } from 'node:sqlite';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const folder = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? path.resolve(args[i + 1]) : fallback;
};
const dbPath = option('--db', path.join(folder, 'data', 'nea_weather.sqlite'));
const dashboardPath = option('--dashboard', path.join(folder, 'dashboard.html'));
const logPath = path.join(path.dirname(dbPath), 'autorefresh.log');
const apiUrl = 'https://api-open.data.gov.sg/v2/real-time/api/two-hr-forecast';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const formatTime = (value, options) => value
  ? new Intl.DateTimeFormat('en-SG', { timeZone: 'Asia/Kuala_Lumpur', ...options }).format(new Date(value))
  : '—';
const weatherIcon = (forecast) => {
  if (/thunder|rain|shower|drizzle/i.test(forecast)) return ['🌧️', 'rain'];
  if (/cloud|overcast/i.test(forecast)) return ['⛅', 'cloud'];
  if (/wind|haze/i.test(forecast)) return ['🌬️', 'wind'];
  if (/fair|sun/i.test(forecast)) return ['☀️', 'sun'];
  return ['🌤️', 'default'];
};

async function run() {
  const response = await fetch(apiUrl, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`NEA API HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.code !== 0) throw new Error(`NEA API returned ${payload.code}: ${payload.errorMsg || 'unknown error'}`);
  const data = payload.data;
  const item = data?.items?.[0];
  if (!item?.forecasts?.length) throw new Error('NEA API response had no area forecasts');

  const fetchedAt = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().replace('Z', '+08:00');
  const coordinates = new Map((data.area_metadata || []).map((area) => [area.name, area.label_location || {}]));
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS forecasts (
      fetched_at TEXT NOT NULL, update_timestamp TEXT, forecast_timestamp TEXT,
      valid_start TEXT, valid_end TEXT, area TEXT NOT NULL, forecast TEXT NOT NULL,
      latitude REAL, longitude REAL, PRIMARY KEY (fetched_at, area));
      CREATE INDEX IF NOT EXISTS idx_forecasts_area_time ON forecasts(area, fetched_at);`);
    const insert = db.prepare(`INSERT OR IGNORE INTO forecasts
      (fetched_at, update_timestamp, forecast_timestamp, valid_start, valid_end, area, forecast, latitude, longitude)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const valid = item.valid_period || {};
    db.exec('BEGIN');
    try {
      for (const row of item.forecasts) {
        const point = coordinates.get(row.area) || {};
        insert.run(fetchedAt, item.update_timestamp || null, item.timestamp || null,
          valid.start || null, valid.end || null, row.area, row.forecast,
          point.latitude ?? null, point.longitude ?? null);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const rows = db.prepare(`SELECT f.* FROM forecasts f
      JOIN (SELECT area, MAX(fetched_at) latest FROM forecasts GROUP BY area) n
      ON n.area=f.area AND n.latest=f.fetched_at ORDER BY f.area`).all();
    await renderDashboard(rows, dashboardPath);
    const line = `${fetchedAt} saved ${item.forecasts.length} forecast areas; dashboard: ${dashboardPath}\n`;
    await appendFile(logPath, line, 'utf8');
    process.stdout.write(line);
  } finally {
    db.close();
  }
}

const MAP_CSS = `
    #forecast-grid[hidden], .area-card[hidden], .card[hidden], #map-panel[hidden] { display: none !important; }
    html.view-map #forecast-grid { display: none !important; }
    html.view-map #map-panel { display: flex !important; }
    .view-row { display: flex; align-items: center; margin: 0 0 14px; }
    .view-toggle { display: inline-flex; padding: 3px; gap: 2px; border: 1px solid #d7e2eb; border-radius: 11px; background: #fff; }
    .view-btn { padding: 7px 14px; border: 0; border-radius: 8px; background: transparent; color: #35516c; font: inherit; cursor: pointer; }
    .view-btn.active { background: #e4f4f1; color: #086a66; font-weight: 700; }
    .view-btn:focus-visible { outline: 2px solid #117c78; outline-offset: 2px; }
    .map-panel { display: flex; flex-direction: column; height: min(72vh, 700px); min-height: 480px; border: 1px solid var(--line); border-radius: 17px; overflow: hidden; background: #fff; box-shadow: 0 4px 14px rgba(16,42,67,.035); }
    .map-legend { display: flex; flex-wrap: wrap; gap: 8px 14px; padding: 10px 14px; border-bottom: 1px solid var(--line); background: #fff; color: #35516c; font-size: 12px; }
    .map-legend .key { display: inline-block; width: 9px; height: 9px; margin-right: 5px; border-radius: 50%; }
    .map-legend .sun { background: #e2b000; }
    .map-legend .cloud { background: #6f9aa3; }
    .map-legend .rain { background: #3b82c4; }
    .map-legend .wind { background: #3d9a78; }
    #wx-map { flex: 1; width: 100%; min-height: 0; background: #d5e4ee; }
    #wx-map img { max-width: none; }
    .leaflet-container { font: inherit; }
    .leaflet-div-icon.wx-icon { background: transparent; border: none; }
    .wx-pin { display: grid; place-items: center; width: 36px; height: 36px; border-radius: 50%; border: 2px solid #fff; background: #edf5fb; box-shadow: 0 2px 8px rgba(16,42,67,.35); font-size: 18px; line-height: 1; }
    .wx-pin.rain { background: #d6e6f8; box-shadow: 0 0 0 2px #3b82c4, 0 2px 8px rgba(16,42,67,.28); }
    .wx-pin.sun { background: #ffe8a3; box-shadow: 0 0 0 2px #e2b000, 0 2px 8px rgba(16,42,67,.28); }
    .wx-pin.cloud { background: #e7f3f4; box-shadow: 0 0 0 2px #6f9aa3, 0 2px 8px rgba(16,42,67,.28); }
    .wx-pin.wind { background: #d9f0e6; box-shadow: 0 0 0 2px #3d9a78, 0 2px 8px rgba(16,42,67,.28); }
    .wx-pop { display: flex; flex-direction: column; gap: 2px; min-width: 132px; color: #102a43; }
    .wx-pop strong { font-size: 14px; letter-spacing: -.01em; }
    .wx-pop span { color: #42627a; font-size: 13px; }
    .leaflet-popup-content { margin: 10px 12px; }
    .leaflet-popup-content-wrapper { border-radius: 12px; }
    .leaflet-tooltip { padding: 4px 8px; border: 0; border-radius: 8px; background: #102a43; color: #fff; font: 12px/1.35 Inter, system-ui, sans-serif; box-shadow: none; }
    .leaflet-tooltip-top::before { border-top-color: #102a43; }
    .map-fallback { margin: auto; padding: 28px 18px; color: var(--muted); text-align: center; }
    .refresh-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin-top: 16px; }
    .refresh { min-height: 36px; padding: 7px 14px; border: 1px solid rgba(255,255,255,.4); border-radius: 999px; background: rgba(255,255,255,.14); color: #fff; font: inherit; font-size: 13px; font-weight: 650; cursor: pointer; }
    .refresh:hover { background: rgba(255,255,255,.24); }
    .refresh:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
    .refresh[aria-busy="true"] { cursor: progress; opacity: .75; }
    .refresh-note { color: #d7efe9; font-size: 13px; }
    .refresh-note.error { color: #ffe3a3; }
    .stat-unit { font-size: 13px; color: #8296a8; font-weight: 600; }
    @media (max-width: 650px) {
      .view-toggle { width: 100%; }
      .view-btn { flex: 1; }
      .map-panel { height: 70vh; min-height: 420px; }
    }
`;
const MAP_SCRIPT = `
const search = document.getElementById('search');
const rainFilter = document.getElementById('rain-filter');
let cards = [...document.querySelectorAll('.area-card, .card')];
const count = document.getElementById('result-count');
const grid = document.getElementById('forecast-grid');
const mapPanel = document.getElementById('map-panel');
const cardsBtn = document.getElementById('view-cards');
const mapBtn = document.getElementById('view-map');
const refreshBtn = document.getElementById('refresh-btn');
const refreshNote = document.getElementById('refresh-note');
const VIEW_KEY = 'nea-dashboard-view';
const API_URL = 'https://api-open.data.gov.sg/v2/real-time/api/two-hr-forecast';
const REFRESH_MS = 30 * 60 * 1000;
let rainyOnly = false;
let map = null;
let layer = null;
let mapFitted = false;
let refreshing = false;
let liveShown = false;
let lastAttempt = 0;

function storedView() {
  try { return localStorage.getItem(VIEW_KEY); } catch (error) { return null; }
}
function storeView(view) {
  try { localStorage.setItem(VIEW_KEY, view); } catch (error) {}
}
function escapeMarker(value) {
  return String(value).replace(/[&<>"']/g, function (ch) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
  });
}
function weatherIcon(forecast) {
  const normalized = String(forecast || '').toLowerCase();
  if (/thunder|rain|shower|drizzle/.test(normalized)) return ['🌧️', 'rain'];
  if (normalized.includes('cloud') || normalized.includes('overcast')) return ['⛅', 'cloud'];
  if (normalized.includes('wind') || normalized.includes('haze')) return ['🌬️', 'wind'];
  if (normalized.includes('fair') || normalized.includes('sun')) return ['☀️', 'sun'];
  return ['🌤️', 'default'];
}
function formatHm(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-SG', {
    timeZone: 'Asia/Singapore',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(date);
}
function formatClock(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-SG', {
    timeZone: 'Asia/Singapore',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).format(date);
}
function markerFor(card) {
  if (Object.prototype.hasOwnProperty.call(card, '_marker')) return card._marker;
  const lat = Number(card.dataset.lat);
  const lng = Number(card.dataset.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !window.L) {
    card._marker = null;
    return null;
  }
  const iconEl = card.querySelector('.weather-icon, .icon');
  const icon = iconEl ? iconEl.textContent.trim() : '🌤️';
  const kind = iconEl ? (['rain', 'sun', 'cloud', 'wind'].find(function (name) { return iconEl.classList.contains(name); }) || 'default') : 'default';
  const label = card.dataset.label || 'Area';
  const condition = card.dataset.condition || '';
  const marker = L.marker([lat, lng], {
    icon: L.divIcon({
      className: 'wx-icon',
      html: '<div class="wx-pin ' + kind + '">' + escapeMarker(icon) + '</div>',
      iconSize: [36, 36],
      iconAnchor: [18, 18],
      popupAnchor: [0, -16]
    }),
    title: label + (condition ? ' — ' + condition : ''),
    alt: label + (condition ? ', ' + condition : ''),
    keyboard: true,
    riseOnHover: true
  });
  const popup = document.createElement('div');
  popup.className = 'wx-pop';
  const title = document.createElement('strong');
  title.textContent = label;
  const detail = document.createElement('span');
  detail.textContent = (icon ? icon + ' ' : '') + condition;
  popup.append(title, detail);
  marker.bindPopup(popup);
  marker.bindTooltip(label + (condition ? ' — ' + condition : ''), { direction: 'top', offset: [0, -14], opacity: 1 });
  card._marker = marker;
  return marker;
}
function syncMarkers() {
  if (!layer) return;
  for (const card of cards) {
    if (!card._marker) continue;
    const onMap = layer.hasLayer(card._marker);
    if (card.hidden && onMap) layer.removeLayer(card._marker);
    if (!card.hidden && !onMap) card._marker.addTo(layer);
  }
}
function updateCards() {
  const query = search.value.trim().toLowerCase();
  let visible = 0;
  for (const card of cards) {
    const matches = (card.dataset.area || '').includes(query) && (!rainyOnly || /rain|shower|thunder|drizzle/.test(card.dataset.forecast || ''));
    card.hidden = !matches;
    if (matches) visible += 1;
  }
  count.textContent = 'Showing ' + visible + ' of ' + cards.length + ' areas';
  syncMarkers();
}
function redrawMarkers(fit) {
  if (!map || !layer) return;
  layer.clearLayers();
  const bounds = [];
  for (const card of cards) {
    const marker = markerFor(card);
    if (marker) bounds.push(marker.getLatLng());
  }
  syncMarkers();
  if (fit && bounds.length) {
    map.fitBounds(bounds, { padding: [28, 28], maxZoom: 12 });
    mapFitted = true;
  } else if (fit && !mapFitted) {
    map.setView([1.3521, 103.8198], 11);
    mapFitted = true;
  }
  map.invalidateSize();
}
function ensureMap() {
  const mapEl = document.getElementById('wx-map');
  if (!window.L) {
    if (!mapEl.querySelector('.map-fallback')) {
      const note = document.createElement('p');
      note.className = 'map-fallback';
      note.textContent = 'The map could not be loaded. A network connection is needed to show Singapore and the area markers. The card view still works.';
      mapEl.appendChild(note);
    }
    return;
  }
  if (!map) {
    map = L.map(mapEl, { scrollWheelZoom: true });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
    layer = L.layerGroup().addTo(map);
    redrawMarkers(true);
  }
  map.invalidateSize();
  requestAnimationFrame(function () { map.invalidateSize(); });
}
function showView(view, persist) {
  const useMap = view === 'map';
  document.documentElement.classList.toggle('view-map', useMap);
  grid.hidden = useMap;
  mapPanel.hidden = !useMap;
  cardsBtn.classList.toggle('active', !useMap);
  mapBtn.classList.toggle('active', useMap);
  cardsBtn.setAttribute('aria-pressed', String(!useMap));
  mapBtn.setAttribute('aria-pressed', String(useMap));
  if (persist) storeView(useMap ? 'map' : 'cards');
  if (useMap) ensureMap();
}
function cardMarkup(row, validLabel) {
  const iconPair = weatherIcon(row.forecast);
  const icon = iconPair[0];
  const kind = iconPair[1];
  const area = row.area || '';
  const forecast = row.forecast || '';
  const lat = Number(row.latitude);
  const lng = Number(row.longitude);
  const coords = Number.isFinite(lat) && Number.isFinite(lng) ? ' data-lat="' + lat + '" data-lng="' + lng + '"' : '';
  const attrs = ' data-area="' + escapeMarker(area.toLowerCase()) + '" data-forecast="' + escapeMarker(forecast.toLowerCase()) + '" data-label="' + escapeMarker(area) + '" data-condition="' + escapeMarker(forecast) + '"' + coords;
  if (document.body.dataset.cards === 'compact') {
    return '<article class="card"' + attrs + '><div class="cardtop"><span class="icon ' + kind + '" aria-hidden="true">' + icon + '</span><span class="tag">AREA FORECAST</span></div><h3>' + escapeMarker(area) + '</h3><p>' + escapeMarker(forecast) + '</p><small>Valid until <b>' + escapeMarker(validLabel) + '</b></small></article>';
  }
  return '<article class="area-card"' + attrs + '><div class="card-top"><span class="weather-icon ' + kind + '" aria-hidden="true">' + icon + '</span><span class="area-tag">AREA FORECAST</span></div><h3>' + escapeMarker(area) + '</h3><p class="condition">' + escapeMarker(forecast) + '</p><p class="card-foot">Valid until <strong>' + escapeMarker(validLabel) + '</strong></p></article>';
}
function replaceForecast(areas, validLabel) {
  grid.innerHTML = areas.length ? areas.map(function (row) { return cardMarkup(row, validLabel); }).join('') : '<p class="empty">No forecast data.</p>';
  cards = [...grid.querySelectorAll('.area-card, .card')];
  updateCards();
  redrawMarkers(false);
}
function setNote(text, kind) {
  refreshNote.textContent = text;
  refreshNote.className = 'refresh-note' + (kind ? ' ' + kind : '');
  refreshBtn.disabled = kind === 'loading';
  refreshBtn.setAttribute('aria-busy', kind === 'loading' ? 'true' : 'false');
}
function paintSummary(areas, when, validLabel) {
  const rain = areas.filter(function (row) { return weatherIcon(row.forecast)[1] === 'rain'; }).length;
  document.getElementById('area-count').textContent = String(areas.length);
  const rainEl = document.getElementById('rain-count');
  if (document.body.dataset.cards === 'compact') rainEl.textContent = rain + ' areas';
  else rainEl.innerHTML = String(rain) + ' <span class="stat-unit">areas</span>';
  document.getElementById('updated-at').textContent = 'Updated ' + formatHm(when) + ' (SGT)';
  document.getElementById('updated-at').dataset.source = liveShown ? 'live' : 'saved';
  document.getElementById('snapshot-label').textContent = formatHm(when) + ' SGT';
  const validLine = document.getElementById('valid-line');
  validLine.textContent = (document.body.dataset.cards === 'compact' ? 'Valid until ' : 'Forecast valid until ') + validLabel;
}
function applyPayload(payload, stamp) {
  const data = payload.data || {};
  const item = (data.items || [])[0] || {};
  const coordinates = new Map((data.area_metadata || []).map(function (area) {
    return [area.name, area.label_location || {}];
  }));
  const areas = (item.forecasts || []).map(function (row) {
    const point = coordinates.get(row.area) || {};
    return { area: row.area || '', forecast: row.forecast || '', latitude: point.latitude, longitude: point.longitude };
  }).filter(function (row) { return row.area; }).sort(function (a, b) { return a.area.localeCompare(b.area); });
  if (!areas.length) throw new Error('No forecasts');
  const validLabel = formatClock(item.valid_period && item.valid_period.end);
  const when = item.update_timestamp || stamp;
  replaceForecast(areas, validLabel);
  liveShown = true;
  paintSummary(areas, when, validLabel);
  document.getElementById('updated-at').dataset.source = 'live';
}
function restoreEmbedded() {
  if (cards.length) return;
  const embedded = document.getElementById('embedded-forecast');
  if (!embedded) return;
  const saved = JSON.parse(embedded.textContent);
  const areas = saved.areas || [];
  const validLabel = formatClock(saved.validUntil);
  replaceForecast(areas, validLabel);
  paintSummary(areas, saved.updatedAt, validLabel);
}
async function refreshForecast() {
  if (refreshing) return;
  refreshing = true;
  lastAttempt = Date.now();
  setNote('Refreshing…', 'loading');
  try {
    const response = await fetch(API_URL, { cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const payload = await response.json();
    if (!payload || payload.code !== 0) throw new Error((payload && payload.errorMsg) || 'API error');
    applyPayload(payload, new Date().toISOString());
    setNote('', '');
  } catch (error) {
    try { restoreEmbedded(); } catch (restoreError) {}
    setNote(liveShown ? 'Could not refresh. Showing the last update.' : 'Could not refresh. Showing the saved forecast.', 'error');
  } finally {
    refreshing = false;
    refreshBtn.disabled = false;
    refreshBtn.setAttribute('aria-busy', 'false');
  }
}
search.addEventListener('input', updateCards);
rainFilter.addEventListener('click', function () {
  rainyOnly = !rainyOnly;
  rainFilter.setAttribute('aria-pressed', String(rainyOnly));
  rainFilter.classList.toggle('active', rainyOnly);
  updateCards();
});
cardsBtn.addEventListener('click', function () { showView('cards', true); });
mapBtn.addEventListener('click', function () { showView('map', true); });
refreshBtn.addEventListener('click', refreshForecast);
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'visible' && Date.now() - lastAttempt >= REFRESH_MS) refreshForecast();
});
showView(document.documentElement.classList.contains('view-map') || storedView() === 'map' ? 'map' : 'cards', false);
refreshForecast();
setInterval(refreshForecast, REFRESH_MS);

`;

async function renderDashboard(rows, outputPath) {
  const fetched = rows[0]?.fetched_at;
  const valid = rows[0]?.valid_end;
  const updatedHm = fetched ? formatTime(fetched, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '—';
  const validUntil = formatTime(valid, { hour: 'numeric', minute: '2-digit', hour12: true });
  const embeddedJson = JSON.stringify({
    updatedAt: fetched || '',
    validUntil: valid || '',
    areas: rows.map((row) => ({
      area: row.area, forecast: row.forecast, latitude: row.latitude, longitude: row.longitude,
    })),
  }).replaceAll('<', '\\u003c').replaceAll('${', '\\u0024{');
  const rainCount = rows.filter((row) => weatherIcon(row.forecast)[1] === 'rain').length;
  const cards = rows.map((row) => {
    const [icon, kind] = weatherIcon(row.forecast);
    const lat = Number(row.latitude);
    const lng = Number(row.longitude);
    const coords = Number.isFinite(lat) && Number.isFinite(lng) ? ` data-lat="${lat}" data-lng="${lng}"` : '';
    return `<article class="card" data-area="${escapeHtml(row.area.toLowerCase())}" data-forecast="${escapeHtml(row.forecast.toLowerCase())}" data-label="${escapeHtml(row.area)}" data-condition="${escapeHtml(row.forecast)}"${coords}>
      <div class="cardtop"><span class="icon ${kind}" aria-hidden="true">${icon}</span><span class="tag">AREA FORECAST</span></div>
      <h3>${escapeHtml(row.area)}</h3><p>${escapeHtml(row.forecast)}</p><small>Valid until <b>${escapeHtml(validUntil)}</b></small></article>`;
  }).join('\n');

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="Latest NEA 2-hour forecast for Singapore.">
<title>Singapore Weather · NEA 2-hour forecast</title><link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="anonymous"><style>
:root{color-scheme:light;--ink:#102a43;--muted:#627d98;--line:#e3ebf2;--teal:#117c78}*{box-sizing:border-box}body{margin:0;background:#f3f7fa;color:var(--ink);font:15px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}.page{width:min(1180px,calc(100% - 40px));margin:auto;padding:32px 0 48px}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:24px}.brand{font-weight:800;letter-spacing:.03em}.brand i{font-style:normal;display:inline-grid;place-items:center;width:36px;height:36px;margin-right:9px;border-radius:12px;background:#d8f0ec;color:var(--teal)}.muted{color:var(--muted);font-size:12px}.hero{padding:34px 38px;border-radius:24px;color:white;background:radial-gradient(ellipse at 88% 15%,rgba(95,212,195,.35),transparent 33%),linear-gradient(115deg,#102a43,#155e75 70%,#117c78);box-shadow:0 16px 38px #102a4326}.eyebrow{color:#a9e5d9;font-size:11px;font-weight:800;letter-spacing:.14em;text-transform:uppercase}h1{margin:8px 0;font-size:clamp(30px,5vw,46px);line-height:1.08;letter-spacing:-.04em}.hero p{color:#d3e5ed}.meta{display:flex;gap:22px;flex-wrap:wrap;color:#e0edf2;font-size:13px;margin-top:20px}.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin:18px 0 30px}.stat{padding:16px 20px;border:1px solid var(--line);border-radius:17px;background:white;box-shadow:0 4px 16px #102a4309}.stat span{display:block;color:var(--muted);font-size:12px}.stat strong{display:block;margin-top:4px;font-size:23px}.head{display:flex;justify-content:space-between;align-items:end;gap:18px;margin-bottom:14px}h2{margin:0;font-size:22px}.tools{display:flex;gap:9px}.search,.filter{padding:10px 13px;border:1px solid #d7e2eb;border-radius:11px;background:white;color:var(--ink);font:inherit}.search{width:220px}.filter{cursor:pointer}.filter.active{border-color:var(--teal);background:#e4f4f1}.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:13px}.card{min-height:163px;padding:16px;border:1px solid var(--line);border-radius:17px;background:white;box-shadow:0 4px 14px #102a4309;transition:transform .16s,box-shadow .16s}.card:hover{transform:translateY(-2px);box-shadow:0 9px 22px #102a4317}.cardtop{display:flex;align-items:center;justify-content:space-between}.icon{display:grid;place-items:center;width:42px;height:42px;border-radius:14px;background:#edf5fb;font-size:24px}.icon.rain{background:#e7f0fb}.icon.sun{background:#fff5db}.icon.cloud{background:#eaf4f5}.icon.wind{background:#e9f4ef}.tag{color:#8296a8;font-size:9px;font-weight:800;letter-spacing:.12em}h3{margin:13px 0 1px;font-size:16px}.card p{min-height:23px;margin:0;color:#42627a;font-size:13px}.card small{display:block;margin-top:13px;padding-top:9px;border-top:1px solid #eef2f6;color:#8296a8}.card b{color:#506b80}footer{display:flex;justify-content:space-between;gap:14px;margin-top:24px;padding-top:15px;border-top:1px solid var(--line);color:#8296a8;font-size:11px}@media(max-width:900px){.grid{grid-template-columns:repeat(3,1fr)}}@media(max-width:650px){.page{width:calc(100% - 26px);padding-top:20px}.hero{padding:25px 22px}.stats{gap:8px}.stat{padding:13px}.stat strong{font-size:19px}.head{align-items:stretch;flex-direction:column}.tools{width:100%}.search{flex:1;min-width:0}.grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}.card{padding:13px}footer{flex-direction:column}}@media(max-width:390px){.stats,.grid{grid-template-columns:1fr}}@media(prefers-reduced-motion:reduce){*{transition:none!important}}
${MAP_CSS}</style>
<script>try { if (localStorage.getItem('nea-dashboard-view') === 'map') document.documentElement.classList.add('view-map'); } catch (e) {}</script></head><body data-cards="compact"><main class="page"><div class="top"><div class="brand"><i aria-hidden="true">☁</i>SINGAPORE WEATHER</div><div class="muted">Official NEA forecast · data.gov.sg</div></div>
<section class="hero"><div class="eyebrow">Local forecast · next 2 hours</div><h1>Weather across Singapore</h1><p>Area-by-area conditions from the latest NEA forecast snapshot.</p><div class="meta"><span id="updated-at" data-source="saved">Updated ${escapeHtml(updatedHm)} (SGT)</span><span id="valid-line">Valid until ${escapeHtml(validUntil)}</span></div>
<div class="refresh-row"><button class="refresh" id="refresh-btn" type="button">Refresh</button><span id="refresh-note" class="refresh-note" role="status" aria-live="polite"></span></div></section>
<section class="stats"><div class="stat"><span>Areas covered</span><strong id="area-count">${rows.length}</strong></div><div class="stat"><span>Rain or showers forecast</span><strong id="rain-count">${rainCount} areas</strong></div><div class="stat"><span>Updated</span><strong id="snapshot-label" style="font-size:16px">${escapeHtml(updatedHm)} SGT</strong></div></section>
<section><div class="head"><div><h2>Forecast by area</h2><div class="muted">Search for an area or filter to rainy conditions.</div></div><div class="tools"><input class="search" id="search" type="search" placeholder="Search areas…" aria-label="Search areas"><button class="filter" id="rain-filter" type="button" aria-pressed="false">☂ Rain only</button></div></div>
<div class="view-row"><div class="view-toggle" role="group" aria-label="Dashboard view"><button class="view-btn active" id="view-cards" type="button" aria-pressed="true">Cards</button><button class="view-btn" id="view-map" type="button" aria-pressed="false">Map</button></div></div>
<div class="grid" id="forecast-grid">${cards || '<p>No forecast data yet.</p>'}</div>
<div class="map-panel" id="map-panel" hidden><div class="map-legend" aria-hidden="true"><span><i class="key sun"></i>Fair</span><span><i class="key cloud"></i>Cloudy</span><span><i class="key rain"></i>Rain</span><span><i class="key wind"></i>Wind / haze</span></div><div id="wx-map" role="region" aria-label="Singapore map of 2-hour area forecasts"></div></div>
<p class="muted" id="result-count" aria-live="polite">Showing ${rows.length} areas</p></section>
<footer><span>Source: National Environment Agency via data.gov.sg</span><span>Forecasts are expected conditions, not live sensor readings.</span></footer></main>
<script type="application/json" id="embedded-forecast">${embeddedJson}</script>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin="anonymous"></script>
<script>${MAP_SCRIPT}</script></body></html>`;
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, html, 'utf8');
}

try {
  await run();
} catch (error) {
  await mkdir(path.dirname(logPath), { recursive: true });
  const line = `${new Date().toISOString()} ERROR ${error.stack || error}\n`;
  await appendFile(logPath, line, 'utf8');
  process.stderr.write(line);
  process.exitCode = 1;
}
