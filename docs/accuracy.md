# AQI accuracy methodology

Goal: the headline number must be defensible against the official Indian
standard — the CPCB National Air Quality Index — computed from real data,
with no mimicry of any commercial dashboard and no invented corrections.

## 1. Source chain — ground stations first

| Priority | Source | Role |
|---|---|---|
| 1 | **CPCB CAAQMS real-time feed via data.gov.in** | Ground monitors for the headline AQI. The feed CPCB itself maintains — the same numbers Sameer-style dashboards re-read. Keyless (public sample key), cached 15 minutes, served from the app's own Turso-backed store. |
| 2 | **WAQI token feed** (optional) | Station fallback for points data.gov.in does not cover. **Inactive unless `WAQI_API_KEY` is configured.** |
| 3 | **Open-Meteo CAMS global** (Open-Meteo) | Hourly composition for every point (12-day window) + weather + the forecast series. |

The response always states which source produced the headline (`source.kind:
"cpcb-ground"` / `"model"`) and carries a plain-language cross-check explaining
scale differences (US-EPA-style weather-app numbers vs CPCB NAQI).

## 2. The CPCB engine (`src/lib/aqi.ts`)

- Official breakpoint table for PM2.5, PM10, NO₂, SO₂, CO (mg/m³), O₃, NH₃;
  linear interpolation inside each band.
- Overall AQI = maximum of the available sub-indices, the driving pollutant
  reported as `dominant`.
- **Hard cap at 500.** Concentrations beyond the last breakpoint report 500;
  dashboards that extrapolate past the scale (a "572") are called out in the
  UI's cross-check notes rather than copied.

## 3. Averaging windows — the model-path fix

Official NAQI is computed on **averaged** concentrations, not instantaneous
hourly values:

| Pollutant(s) | Window | Minimum data |
|---|---|---|
| PM2.5, PM10, NO₂, SO₂, NH₃ | 24-hour average | ≥ 16 valid hours |
| CO, O₃ | 8-hour running average | ≥ 6 valid hours |

Ground monitors already publish station-processed values. For every point the
monitors do not cover, `cpcbWindowed()` (unit-tested in
`tests/unit/cpcb-windows.test.ts`) applies the official windows to the CAMS
hourly series at the current hour; windows that meet the minimum-data rule
drive the headline, and windows that do not fall back to the instantaneous
value. The API discloses the whole decision:

```json
"aqiBasis": {
  "standard": "CPCB NAQI",
  "windows": { "24h": ["pm25","pm10","no2","so2","nh3"], "8h": ["co","o3"] },
  "sufficient": true,
  "coverage": { "pm25": 24, "pm10": 24, "no2": 24, "so2": 24, "nh3": 0, "co": 8, "o3": 8 },
  "stationInRange": false
}
```

**Why this matters (verified live, 27 Nov 2026, Ghaziabad):** the instantaneous
model index read 279 while the windowed index read 321 with PM2.5 averaging
114 µg/m³ over 24 hours — the behaviour a station bulletin exhibits, removing
the hour-to-hour swings that made the old number look wrong next to official
platforms.

## 4. Location resolution

- **Multi-token relevance scoring** on the city geocoder: a multi-token query
  must match at least two tokens or it is treated as a fuzzy guess.
- **OSM Nominatim locality fallback** — neighbourhood queries ("Raj Nagar
  Extension, Ghaziabad") resolve through Nominatim's full-text search
  restricted to India. Before this fix the city-only geocoder sent that exact
  query to Rajkot, Gujarat.
- **Reverse geocoding** names GPS points at the locality level
  ("Vaishali, Uttar Pradesh"), cached per ~1 km cell for 24 hours with
  in-flight de-duplication (Nominatim 1 req/s policy).
- Station matching ties coordinates to monitors through the feed's city and
  station tables plus Nominatim station geocoding.

## 5. Freshness

- Air data is served from the app's own store (Turso-backed KV cache); a
  staggered refresher updates it every 12 minutes with single-flight locking,
  so users never wait on upstream APIs and upstream quotas are never burned by
  traffic spikes.
- `updatedAt`, the local timestamp and the source are surfaced in the UI and
  the bot replies.

## 6. Known limits (stated, not hidden)

1. **Grid vs kerb.** CAMS global is a ~40 km-grid chemistry model; hyperlocal
   peaks (kerbside, a local fire) are smoothed. The station-first chain
   mitigates this wherever monitors exist; model-only points carry an explicit
   cross-check note that monitors can read 1.5–3× higher during episodes.
2. **NH₃** is unavailable at many model coordinates (`coverage.nh3 = 0` is
   normal); the index is then computed from the remaining six pollutants, as
   the max-of-available rule permits.
3. **Minimum-data fallback** is per-window; a data-poor window uses the
   instantaneous value and `aqiBasis.sufficient` reports it.
4. **Forecast hours** inherit weather-model uncertainty and are labelled as
   forecasts.
5. **data.gov.in gateway** occasionally rate-limits; the feed layer pages
   requests, retries with dual auth forms and serves the last good snapshot
   (stale-serve) rather than failing the page.
