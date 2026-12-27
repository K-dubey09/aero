/**
 * lib/api/endpoints.ts — EVERY endpoint path in one file (single source of truth).
 * Adding/renaming an endpoint is a one-file change; views break at compile time,
 * not in production. Customize: replace the sample entries with the project's real
 * routes. Types come from ./types.
 */
import type { AirSnapshot, GeoResult } from './types';

const qs = (params: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  return q.toString();
};

export const endpoints = {
  /** Sample: public air-quality API (Open-Meteo style). Replace with real routes. */
  airQuality: (lat: number, lon: number, hours = 24): string =>
    `/air-quality?${qs({ latitude: lat, longitude: lon, hourly: 'pm2_5,us_aqi', forecast_hours: hours, timezone: 'auto' })}`,

  currentWeather: (lat: number, lon: number): string =>
    `/weather?${qs({ latitude: lat, longitude: lon, current: 'temperature_2m,relative_humidity_2m,wind_speed_10m', timezone: 'auto' })}`,

  citySearch: (name: string): string => `/geo/search?${qs({ name, count: 5 })}`,
} as const;

/* Typed fetchers for the sample endpoints — features call these, never raw paths.
   The withSeedFallback helper is data-layer.md §1 (labeled sample when offline). */
import { apiGet } from './client';

export function fetchAirQuality(lat: number, lon: number, signal?: AbortSignal): Promise<AirSnapshot> {
  return apiGet<AirSnapshot>(endpoints.airQuality(lat, lon), signal);
}

export function fetchCitySearch(name: string, signal?: AbortSignal): Promise<GeoResult[]> {
  return apiGet<{ results: GeoResult[] }>(endpoints.citySearch(name), signal).then((r) => r.results);
}
