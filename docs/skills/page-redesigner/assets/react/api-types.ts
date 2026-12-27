/**
 * lib/api/types.ts — shared API types. Client, hooks, mocks and seed data all
 * import from here so a backend field rename breaks the build, not the runtime.
 * Customize: replace sample types with the project's real entities.
 */

export interface City {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

/** One hourly observation. Units ride along so the UI never guesses. */
export interface AirSample {
  time: string; // ISO 8601
  pm25: number; // µg/m³
  aqi: number; // US AQI index
}

export interface AirSnapshot {
  latitude: number;
  longitude: number;
  timezone: string;
  current: { pm25: number; aqi: number; time: string };
  hourly: AirSample[];
}

export interface GeoResult {
  id: number;
  name: string;
  country?: string;
  admin1?: string;
  latitude: number;
  longitude: number;
}

/** AQI category bands — the one definition every view derives from. */
export function aqiCategory(aqi: number): { label: string; tone: 'good' | 'warn' | 'bad' | 'sky' } {
  if (aqi <= 50) return { label: 'Good', tone: 'good' };
  if (aqi <= 100) return { label: 'Moderate', tone: 'sky' };
  if (aqi <= 150) return { label: 'Unhealthy (sensitive)', tone: 'warn' };
  return { label: 'Unhealthy', tone: 'bad' };
}
