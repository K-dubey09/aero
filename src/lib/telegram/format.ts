/**
 * @module telegram/format
 * Human-readable reply texts rendered from an AirSnapshot: the current-AQI
 * summary (/aqi + threshold alerts), the forecast summary with next-6h/24h
 * peaks in the snapshot's LOCAL wall clock (/forecast) and the weekly digest
 * (/digest + Sunday scheduler digest). Pure formatting, no I/O; output is
 * capped to Telegram's ~3800-character message budget.
 */

import { hourlyFallbackNow } from '../agent'
import type { AirSnapshot } from './snapshot'
/* ------------------------------------------------------------ message formatting */

export function snapSummary(s: AirSnapshot): string {
  const lines = [
    `${s.label} — AQI ${s.aqi} (${s.category})`,
    s.dominant ? `Dominant pollutant: ${s.dominant}` : null,
    `Trend: ${s.trend}`,
    s.bestWindow ? `Cleanest window: ${s.bestWindow}` : null,
    `Source: ${s.sourceLabel}`,
  ].filter(Boolean)
  return lines.join('\n')
}

export function forecastSummary(s: AirSnapshot): string {
  // local wall-clock now — comparing local stamps against UTC shifted every
  // Indian forecast window by 5.5 hours (v4.6 timezone-correctness fix)
  const localNow = s.localTime?.slice(0, 13) ?? hourlyFallbackNow(s.hourly)
  const nowIdx = Math.max(0, s.hourly.findIndex((h) => h.time.slice(0, 13) >= localNow))
  const next6 = s.hourly.slice(nowIdx + 1, nowIdx + 7).filter((h) => h.aqi != null)
  const next24 = s.hourly.slice(nowIdx + 1, nowIdx + 25).filter((h) => h.aqi != null)
  const lines = [snapSummary(s)]
  if (next6.length) {
    const peak = next6.reduce((a, b) => ((b.aqi as number) > (a.aqi as number) ? b : a))
    lines.push(`Next 6h: mean ~${Math.round(next6.reduce((t, h) => t + (h.aqi as number), 0) / next6.length)}, peak AQI ${peak.aqi} around ${peak.time.slice(11, 16)} IST`)
  }
  if (next24.length) {
    const peak24 = next24.reduce((a, b) => ((b.aqi as number) > (a.aqi as number) ? b : a))
    lines.push(`Next 24h: peak AQI ${peak24.aqi} around ${peak24.time.slice(11, 16)} IST`)
  }
  lines.push('Hourly forecast: CAMS model (Open-Meteo), CPCB 0-500 scale.')
  return lines.join('\n').slice(0, 3800)
}
export function digestSummary(s: AirSnapshot): string {
  const past = s.daily.filter((d) => d.isPast && d.aqi != null)
  if (!past.length) return snapSummary(s)
  const mean = Math.round(past.reduce((t, d) => t + (d.aqi as number), 0) / past.length)
  const worst = past.reduce((a, b) => ((b.max as number) > (a.max as number) ? b : a))
  const best = past.reduce((a, b) => ((b.aqi as number) < (a.aqi as number) ? b : a))
  return [
    `Weekly air report — ${s.label}`,
    `7-day mean AQI ${mean} · peak ${worst.max} (${worst.label}) · cleanest day ${best.label} (mean ${best.aqi})`,
    `Current: AQI ${s.aqi} (${s.category}) · ${s.trend}`,
  ].join('\n')
}
