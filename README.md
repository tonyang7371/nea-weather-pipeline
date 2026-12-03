# NEA weather API → SQLite → dashboard

A small learning project using Singapore NEA's 2-hour area forecast, served through data.gov.sg. The Python version uses only the standard library. An equivalent Node runner is included for the hourly refresh on this desktop.

## Run it

Open PowerShell in this folder and run:

```powershell
python .\nea_weather_pipeline.py
```

The first run creates `data\nea_weather.sqlite` and `dashboard.html`. Open `dashboard.html` in a browser to see each area. The page then fetches the latest forecast from data.gov.sg. Later runs add another timestamped snapshot to SQLite and refresh the saved copy in the file.

To run the refresh with the installed Node runtime instead of Python:

```powershell
node .\nea_weather_autorefresh.mjs
```

It uses the same local SQLite database, updates the visual dashboard, and appends run details to `data\autorefresh.log`.

You can change the output paths:

```powershell
python .\nea_weather_pipeline.py --db .\data\weather.sqlite --dashboard .\dashboard.html
```

## Pipeline steps

1. **Extract:** request `https://api-open.data.gov.sg/v2/real-time/api/two-hr-forecast`.
2. **Transform:** pair each area forecast with its validity period and location coordinates.
3. **Load:** save one row per area and fetch time in SQLite. Re-running is safe; snapshots are retained for simple trend/history analysis.
4. **Present:** rebuild a responsive HTML forecast-card dashboard from the newest saved row for each area. Cards stay the default. A Cards / Map control switches to a map of Singapore with each area's forecast at its NEA location, and the browser remembers the last choice. When the page opens it fetches the latest forecast from data.gov.sg, refreshes about every 30 minutes, and has a Refresh button. If that request fails, the saved forecast stays on the page.

The API is public and does not need an API key for this example. NEA says the dataset is updated every 30 minutes, with possible ad-hoc updates. For a practical use case, run this periodically to make a simple forecast history for planning outdoor activities or comparing forecast changes. Forecasts are not observed weather measurements.

## Schedule it

An active Codex automation named **Refresh NEA weather dashboard hourly** runs the Node script in this workspace every hour. It uses the local database and dashboard paths and only reports failures.

## Data fields

`forecasts` stores `fetched_at`, the source update and forecast timestamps, validity start/end, area, forecast text, and area latitude/longitude. SQLite can be queried directly, for example:

```sql
SELECT fetched_at, area, forecast
FROM forecasts
WHERE area = 'Woodlands'
ORDER BY fetched_at DESC;
```

Source: [NEA 2-hour Weather Forecast dataset and API details](https://developers.data.gov.sg/datasets?formats=API&resultId=d_3f9e064e25005b0e42969944ccaf2e7a). Data is available under the [Singapore Open Data Licence](https://data.gov.sg/open-data-licence).
