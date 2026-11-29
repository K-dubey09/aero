/**
 * @module air-data/http
 * The only upstream I/O helpers: hardened JSON fetch with a hard timeout and
 * one fast retry (network-level failures and 429/5xx retry; deterministic 4xx
 * fail fast), the Open-Meteo response shapes, and the pollutant field mapping
 * (Open-Meteo variable names → our PollutantKey, with the CO µg/m³ → mg/m³
 * unit normalisation).
 */

import type { PollutantKey } from '../aqi'

export async function fetchJsonWithRetry<T>(url: string, timeoutMs: number, errorLabel: string, retries = 1): Promise<T> {
  let lastErr: unknown = new Error(`${errorLabel} request failed`)
  let backoffMs = 400
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, backoffMs))
    let res: Response
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    } catch (e) {
      lastErr = e
      backoffMs = 400
      continue // network-level failure (timeout / DNS / reset) → retry once
    }
    if (res.ok) return (await res.json()) as T
    // 4xx (bad params) can never succeed — fail fast, no retry; 429/5xx → retry
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      throw new Error(`${errorLabel} error ${res.status}`)
    }
    // rate limits need a longer pause than plain server errors
    backoffMs = res.status === 429 ? 1600 : 400
    lastErr = new Error(`${errorLabel} error ${res.status}`)
  }
  throw lastErr
}

// ------------------------------------------------------------------ types

export interface OpenMeteoAirResponse {
  current?: Record<string, number | string | null>
  hourly?: { time: string[] } & Record<string, (number | null)[] | undefined>
  /** seconds the location's local time is ahead of UTC (timezone: 'auto') — used to age readings correctly */
  utc_offset_seconds?: number
  error?: boolean
  reason?: string
}

export interface OpenMeteoWeatherResponse {
  current?: Record<string, number | string | null>
  daily?: { time?: string[]; sunrise?: string[]; sunset?: string[] } & Record<string, unknown>
  error?: boolean
  reason?: string
}

// ------------------------------------------------------------------ field mapping

export const FIELD_MAP: Record<string, PollutantKey> = {
  pm2_5: 'pm25', pm10: 'pm10', nitrogen_dioxide: 'no2',
  sulphur_dioxide: 'so2', carbon_monoxide: 'co', ozone: 'o3', ammonia: 'nh3',
}

export function normalize(key: PollutantKey, value: number): number {
  return key === 'co' ? value / 1000 : value
}

export function readHour(row: Record<string, number | null>): Partial<Record<PollutantKey, number>> {
  const readings: Partial<Record<PollutantKey, number>> = {}
  for (const [field, key] of Object.entries(FIELD_MAP)) {
    const v = row[field]
    if (v != null) readings[key] = normalize(key, v)
  }
  return readings
}

// ------------------------------------------------------------------ upstream calls

export async function fetchAir(lat: number, lon: number, pastDays: number, forecastDays: number): Promise<OpenMeteoAirResponse> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: 'pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,ammonia',
    hourly: 'pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,ammonia',
    past_days: String(pastDays),
    forecast_days: String(forecastDays),
    timezone: 'auto',
  })
  return fetchJsonWithRetry<OpenMeteoAirResponse>(
    `https://air-quality-api.open-meteo.com/v1/air-quality?${params}`,
    8000,
    'Open-Meteo air',
  )
}

export async function fetchWeather(lat: number, lon: number): Promise<OpenMeteoWeatherResponse> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: 'temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,precipitation,weather_code',
    daily: 'sunrise,sunset',
    forecast_days: '2',
    timezone: 'auto',
  })
  return fetchJsonWithRetry<OpenMeteoWeatherResponse>(
    `https://api.open-meteo.com/v1/forecast?${params}`,
    8000,
    'Open-Meteo weather',
  )
}
