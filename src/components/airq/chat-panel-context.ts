/**
 * Pure helpers and shared types for the AERO chat panel — no UI, no side
 * effects. Defines the ChatMessage contract, the agent control-plane types
 * (`BrainMode`, `StreamMeta`), the brain-mode options, and the live AQI
 * context builder that grounds every assistant request in what the app
 * currently knows (location, readings, weather, trend, family roster).
 */

import type { MemberProfile } from '@/lib/health'
import type { AirQualityData } from '@/lib/airq-types'

export interface ChatMessage { role: 'user' | 'assistant'; content: string }

export type BrainMode = 'auto' | 'nlp'

export interface StreamMeta {
  provider?: string
  model?: string
  live?: boolean
  engine?: 'agent' | 'nlp' | 'local-slm'
  mode?: string
  tools?: boolean
}

export const BRAIN_OPTIONS: Array<{ id: BrainMode; label: string; hint: string }> = [
  { id: 'auto', label: 'AERO Local', hint: 'On-device SLM · zero quota' },
  { id: 'nlp', label: 'NLP', hint: 'Instant deterministic' },
]

/** Flatten the live snapshot into the grounding context sent with each chat turn. */
export function buildChatContext(data: AirQualityData | null, members: MemberProfile[]) {
  if (!data) return {}
  const p = data.pollutants
  return {
    location: `${data.city.name}${data.city.region ? `, ${data.city.region}` : ''}`,
    aqi: data.aqi,
    category: data.category.label,
    dominant: data.dominant?.full,
    trend: `${data.trend.direction} (${data.trend.deltaPct}% vs past 6h)`,
    bestWindow: data.bestWindow?.pretty ?? null,
    weather: [
      data.weather.temperature != null ? `${Math.round(data.weather.temperature)}°C` : null,
      data.weather.humidity != null ? `${data.weather.humidity}% RH` : null,
      data.weather.windSpeed != null ? `wind ${data.weather.windSpeed.toFixed(1)} km/h` : null,
      data.weather.precipitation != null && data.weather.precipitation > 0 ? 'rain' : 'no rain',
    ].filter(Boolean).join(', '),
    dispersion: data.analysis.dispersion.note,
    pollutants: p
      .filter((x): x is typeof x & { value: number } => x.value != null)
      .map((x) => `${x.name} ${x.key === 'co' ? x.value.toFixed(1) : Math.round(x.value)}${x.unit}`)
      .join(', '),
    whoNote: (() => {
      const w = data.analysis.who.filter((x) => x.ratio != null).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0))[0]
      return w && w.ratio != null ? `${w.name} at ${w.ratio.toFixed(1)}× WHO guideline` : ''
    })(),
    activities: data.analysis.activities.map((a) => `${a.key}: ${a.verdictLabel}${a.bestStart ? ` (best ${a.bestDay} ${a.bestStart})` : ''}`).join('; '),
    members: members.map((m) => ({ name: m.name, ageGroup: m.ageGroup, conditions: m.conditions || 'none', outdoorHours: m.outdoorHours ?? 2, location: m.locLabel || undefined })),
  }
}
