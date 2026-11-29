/**
 * AeroGuard air-data core — facade.
 *
 * Routes never call Open-Meteo directly: src/lib/data-store.ts wraps these
 * builders with the two-tier kv-cache (memory + SQLite) so users are always
 * served from the backend's own data and upstream APIs are touched only by
 * scheduled background refreshes. The implementation lives in focused
 * modules under src/lib/air-data/:
 *
 *   air-data/cache.ts     — in-process TTL cache (10 min air, 24 h geo)
 *   air-data/http.ts      — hardened upstream fetch + field mapping
 *   air-data/snapshot.ts  — the place snapshot (station-first, CPCB windows)
 *   air-data/compare.ts   — the 67-city network snapshot
 *   air-data/geocode.ts   — locality-level forward + reverse geocoding
 */
export { STALE_DATA_MINUTES, resolveLocation, buildAirQuality } from './air-data/snapshot'
export type { HourlyRow } from './air-data/snapshot'
export { buildCompare } from './air-data/compare'
export type { CompareRow } from './air-data/compare'
export { buildGeocode } from './air-data/geocode'
export type { GeoResult } from './air-data/geocode'
