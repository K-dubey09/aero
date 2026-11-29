/**
 * @module cpcb/mapping
 * The pollutant mapping boundary between the data.gov.in feed and the app's
 * NAQI math: pollutant_id → PollutantKey, unit normalization at ingestion
 * (CO µg/m³→mg/m³ with a LOUD magnitude heuristic when the feed omits the
 * unit) and the IST timestamp parser for the feed's dd-mm-yyyy HH:MM stamps.
 * Pure except the one-time unit-drift console warning.
 */

import type { PollutantKey } from '../aqi'

// ------------------------------------------------------------------ pollutant mapping

/** data.gov.in pollutant_id → our PollutantKey. */
export function pollutantKeyFromId(id: string): PollutantKey | null {
  switch (id.trim().toUpperCase()) {
    case 'PM2.5': return 'pm25'
    case 'PM10': return 'pm10'
    case 'NO2': return 'no2'
    case 'SO2': return 'so2'
    case 'CO': return 'co'
    case 'OZONE': return 'o3'
    case 'NH3': return 'nh3'
    default: return null
  }
}

/**
 * Unit normalization at the ingestion boundary — EXPLICIT where the feed
 * declares a unit, documented heuristic where it does not.
 *
 * The data.gov.in CPCB feed reports CO in µg/m³ on some states and mg/m³ on
 * others, and its pollutant_unit field is usually "NA" (absent). CPCB NAQI
 * breakpoints for CO are in mg/m³, and real-world CAAQMS CO never exceeds
 * ~40 mg/m³ — so when no unit metadata exists, a value above 60 is
 * unambiguously µg/m³ and gets converted. That heuristic fires LOUDLY (a
 * schema/unit drift warning) so an upstream unit change is visible instead
 * of silently distorting the index.
 */
let coUnitHeuristicWarned = false
export function normalizeConcentration(key: PollutantKey, value: number, sourceUnit?: string | null): number {
  if (key === 'co') {
    const unit = (sourceUnit ?? '').trim().toLowerCase()
    if (unit === 'mg/m3' || unit === 'mg/m³') return value // explicitly mg — use as-is
    if (unit === 'ug/m3' || unit === 'µg/m3' || unit === 'μg/m3' || unit === 'µg/m³') return value / 1000
    // no unit metadata — magnitude heuristic (documented fallback)
    if (value > 60) {
      if (!coUnitHeuristicWarned) {
        coUnitHeuristicWarned = true
        console.warn(
          `[cpcb] unit drift guard: CO value ${value} exceeds the mg/m³ breakpoint range with no ` +
          'declared pollutant_unit — assumed µg/m³ and converted. If the feed changes units, update this boundary.',
        )
      }
      return value / 1000
    }
  }
  return value
}

/** "27-11-2026 09:00" (IST) → ISO instant, or null when unparsable. */
export function parseLastUpdateIst(raw: string): string | null {
  const m = raw.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const [, d, mo, y, h, mi] = m
  const iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T${h.padStart(2, '0')}:${mi}:00+05:30`
  const t = new Date(iso)
  return Number.isFinite(t.getTime()) ? t.toISOString() : null
}
