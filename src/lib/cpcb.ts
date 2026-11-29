/**
 * CPCB CAAQMS ground-truth ingestion — the official Indian AQI pipeline.
 * PUBLIC FACADE.
 *
 * Why this exists: the dashboard previously computed NAQI from Open-Meteo
 * (CAMS) model-grid concentrations. CAMS is a ~40 km forecast model that
 * systematically under-reads PM2.5 across the NCR winter basin, so the app
 * showed e.g. 360 while the CPCB monitors the country actually follows
 * reported far higher values.
 *
 * This module pulls the CPCB Continuous Ambient Air Quality Monitoring
 * Stations (CAAQMS) real-time feed published on data.gov.in (resource
 * 3b01bcb8-… — "Real-time Air Quality Index from various locations") and
 * computes the National AQI exactly per the CPCB methodology: sub-index per
 * pollutant via the official breakpoint table, 24 h/8 h averaging as carried
 * by the feed's pollutant_avg, overall AQI = max of available sub-indices
 * capped at 500.
 *
 * Implementation lives in src/lib/cpcb/* (feed — identity + parsing + drift
 * report; mapping — pollutant/unit/timestamp boundaries; official-aqi — the
 * NAQI math; stations — city/monitor mapping and geometry). Re-exports only,
 * so every existing import — app code, tests, air-data-core, air-station —
 * keeps working unchanged. Dependency-free (no db, no node APIs) so unit
 * tests and the mini-service can use it directly. Failure modes: feed drift
 * and unit anomalies are warned and ingested with what parsed; unparsable
 * records are skipped; NO DATA never becomes AQI 0. Server-side persistence
 * lives in ./cpcb-server.ts.
 */

export {
  CPCB_RESOURCE_ID,
  DATA_GOV_SAMPLE_KEY,
  dataGovKey,
  cpcbFeedBase,
  CPCB_TTL_MS,
  accumulatePageRecords,
  validateFeedShape,
  reportFeedDrift,
  parseCpcbFeed,
} from './cpcb/feed'
export type { CpcbRecord, CpcbFeed, FeedDriftReport } from './cpcb/feed'

export { pollutantKeyFromId, normalizeConcentration, parseLastUpdateIst } from './cpcb/mapping'

export {
  CPCB_POLLUTANT_NAMES,
  officialAqiFromRecords,
  cityAverageAqi,
} from './cpcb/official-aqi'
export type { OfficialPollutant, OfficialAqi } from './cpcb/official-aqi'

export {
  feedCityName,
  pickNearestStation,
  prettyStationLabel,
  beyondCpcbIndex,
} from './cpcb/stations'
export type { StationCoords } from './cpcb/stations'
