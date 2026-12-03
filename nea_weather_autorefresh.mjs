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

async function renderDashboard(rows, outputPath) {
  const fetched = rows[0]?.fetched_at;
  const valid = rows[0]?.valid_end;
  const latest = fetched ? formatTime(fetched, { weekday: 'long', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }) : 'No data yet';
  const validUntil = formatTime(valid, { hour: 'numeric', minute: '2-digit', hour12: true });
  const rainCount = rows.filter((row) => weatherIcon(row.forecast)[1] === 'rain').length;
  const cards = rows.map((row) => {
    const [icon, kind] = weatherIcon(row.forecast);
    return `<article class="card" data-area="${escapeHtml(row.area.toLowerCase())}" data-forecast="${escapeHtml(row.forecast.toLowerCase())}">
      <div class="cardtop"><span class="icon ${kind}" aria-hidden="true">${icon}</span><span class="tag">AREA FORECAST</span></div>
      <h3>${escapeHtml(row.area)}</h3><p>${escapeHtml(row.forecast)}</p><small>Valid until <b>${escapeHtml(validUntil)}</b></small></article>`;
  }).join('\n');

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="3600"><meta name="description" content="Latest NEA 2-hour forecast for Singapore.">
<title>Singapore Weather · NEA 2-hour forecast</title><style>
:root{color-scheme:light;--ink:#102a43;--muted:#627d98;--line:#e3ebf2;--teal:#117c78}*{box-sizing:border-box}body{margin:0;background:#f3f7fa;color:var(--ink);font:15px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}.page{width:min(1180px,calc(100% - 40px));margin:auto;padding:32px 0 48px}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:24px}.brand{font-weight:800;letter-spacing:.03em}.brand i{font-style:normal;display:inline-grid;place-items:center;width:36px;height:36px;margin-right:9px;border-radius:12px;background:#d8f0ec;color:var(--teal)}.muted{color:var(--muted);font-size:12px}.hero{padding:34px 38px;border-radius:24px;color:white;background:radial-gradient(ellipse at 88% 15%,rgba(95,212,195,.35),transparent 33%),linear-gradient(115deg,#102a43,#155e75 70%,#117c78);box-shadow:0 16px 38px #102a4326}.eyebrow{color:#a9e5d9;font-size:11px;font-weight:800;letter-spacing:.14em;text-transform:uppercase}h1{margin:8px 0;font-size:clamp(30px,5vw,46px);line-height:1.08;letter-spacing:-.04em}.hero p{color:#d3e5ed}.meta{display:flex;gap:22px;flex-wrap:wrap;color:#e0edf2;font-size:13px;margin-top:20px}.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin:18px 0 30px}.stat{padding:16px 20px;border:1px solid var(--line);border-radius:17px;background:white;box-shadow:0 4px 16px #102a4309}.stat span{display:block;color:var(--muted);font-size:12px}.stat strong{display:block;margin-top:4px;font-size:23px}.head{display:flex;justify-content:space-between;align-items:end;gap:18px;margin-bottom:14px}h2{margin:0;font-size:22px}.tools{display:flex;gap:9px}.search,.filter{padding:10px 13px;border:1px solid #d7e2eb;border-radius:11px;background:white;color:var(--ink);font:inherit}.search{width:220px}.filter{cursor:pointer}.filter.active{border-color:var(--teal);background:#e4f4f1}.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:13px}.card{min-height:163px;padding:16px;border:1px solid var(--line);border-radius:17px;background:white;box-shadow:0 4px 14px #102a4309;transition:transform .16s,box-shadow .16s}.card:hover{transform:translateY(-2px);box-shadow:0 9px 22px #102a4317}.cardtop{display:flex;align-items:center;justify-content:space-between}.icon{display:grid;place-items:center;width:42px;height:42px;border-radius:14px;background:#edf5fb;font-size:24px}.icon.rain{background:#e7f0fb}.icon.sun{background:#fff5db}.icon.cloud{background:#eaf4f5}.icon.wind{background:#e9f4ef}.tag{color:#8296a8;font-size:9px;font-weight:800;letter-spacing:.12em}h3{margin:13px 0 1px;font-size:16px}.card p{min-height:23px;margin:0;color:#42627a;font-size:13px}.card small{display:block;margin-top:13px;padding-top:9px;border-top:1px solid #eef2f6;color:#8296a8}.card b{color:#506b80}footer{display:flex;justify-content:space-between;gap:14px;margin-top:24px;padding-top:15px;border-top:1px solid var(--line);color:#8296a8;font-size:11px}@media(max-width:900px){.grid{grid-template-columns:repeat(3,1fr)}}@media(max-width:650px){.page{width:calc(100% - 26px);padding-top:20px}.hero{padding:25px 22px}.stats{gap:8px}.stat{padding:13px}.stat strong{font-size:19px}.head{align-items:stretch;flex-direction:column}.tools{width:100%}.search{flex:1;min-width:0}.grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}.card{padding:13px}footer{flex-direction:column}}@media(max-width:390px){.stats,.grid{grid-template-columns:1fr}}@media(prefers-reduced-motion:reduce){*{transition:none!important}}
</style></head><body><main class="page"><div class="top"><div class="brand"><i aria-hidden="true">☁</i>SINGAPORE WEATHER</div><div class="muted">Official NEA forecast · data.gov.sg</div></div>
<section class="hero"><div class="eyebrow">Local forecast · next 2 hours</div><h1>Weather across Singapore</h1><p>Area-by-area conditions from the latest NEA forecast snapshot.</p><div class="meta"><span>Updated ${escapeHtml(latest)}</span><span>Valid until ${escapeHtml(validUntil)}</span></div></section>
<section class="stats"><div class="stat"><span>Areas covered</span><strong>${rows.length}</strong></div><div class="stat"><span>Rain or showers forecast</span><strong>${rainCount} areas</strong></div><div class="stat"><span>Snapshot saved</span><strong style="font-size:16px">${escapeHtml(latest)}</strong></div></section>
<section><div class="head"><div><h2>Forecast by area</h2><div class="muted">Search for an area or filter to rainy conditions.</div></div><div class="tools"><input class="search" id="search" type="search" placeholder="Search areas…" aria-label="Search areas"><button class="filter" id="rain" type="button" aria-pressed="false">☂ Rain only</button></div></div>
<div class="grid">${cards || '<p>No forecast data yet.</p>'}</div><p class="muted" id="count" aria-live="polite">Showing ${rows.length} areas</p></section>
<footer><span>Source: National Environment Agency via data.gov.sg</span><span>Forecasts are expected conditions, not live sensor readings.</span></footer></main>
<script>const q=document.getElementById('search'),b=document.getElementById('rain'),cards=[...document.querySelectorAll('.card')],count=document.getElementById('count');let rainy=false;function update(){let n=0;for(const c of cards){const show=c.dataset.area.includes(q.value.trim().toLowerCase())&&(!rainy||/rain|shower|thunder|drizzle/.test(c.dataset.forecast));c.hidden=!show;if(show)n++}count.textContent='Showing '+n+' of '+cards.length+' areas'}q.addEventListener('input',update);b.addEventListener('click',()=>{rainy=!rainy;b.setAttribute('aria-pressed',String(rainy));b.classList.toggle('active',rainy);update()});</script></body></html>`;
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
