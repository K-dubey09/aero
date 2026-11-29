/**
 * @module chat/context
 * The web chat's grounding context: the ChatContext payload the dashboard
 * sends with every message (live AQI block, family members, briefing,
 * activities) and contextLines — renders it as the plain-text CONTEXT lines
 * consumed by the agent loop, the NLP engine and the SLM facts. Pure.
 */

export interface ChatMessage { role: 'user' | 'assistant'; content: string }

export interface ChatContext {
  location?: string
  aqi?: number
  category?: string
  dominant?: string
  trend?: string
  bestWindow?: string | null
  weather?: string
  dispersion?: string
  pollutants?: string
  whoNote?: string
  briefing?: string
  activities?: string
  members?: Array<{ name: string; ageGroup: string; conditions: string; outdoorHours?: number; location?: string }>
}

export function contextLines(ctx: ChatContext): string[] {
  const lines: string[] = []
  if (ctx.location) lines.push(`Location: ${ctx.location}`)
  if (ctx.aqi != null) lines.push(`Current AQI (CPCB): ${ctx.aqi} — category "${ctx.category ?? 'unknown'}"`)
  if (ctx.dominant) lines.push(`Dominant pollutant: ${ctx.dominant}`)
  if (ctx.pollutants) lines.push(`Readings: ${ctx.pollutants}`)
  if (ctx.whoNote) lines.push(`WHO comparison: ${ctx.whoNote}`)
  if (ctx.weather) lines.push(`Weather now: ${ctx.weather}`)
  if (ctx.dispersion) lines.push(`Atmospheric dispersal: ${ctx.dispersion}`)
  if (ctx.trend) lines.push(`Next-hours trend: ${ctx.trend}`)
  if (ctx.bestWindow) lines.push(`Cleanest 3-hour window ahead: ${ctx.bestWindow}`)
  if (ctx.activities) lines.push(`Activity planner verdicts: ${ctx.activities}`)
  if (ctx.briefing) lines.push(`AI daily briefing (already computed, reuse facts): ${ctx.briefing}`)
  if (ctx.members?.length) {
    lines.push('FAMILY: ' + ctx.members
      .map((m) => `${m.name} (${m.ageGroup}${m.conditions && m.conditions !== 'none' ? `, ${m.conditions.replace(',', ', ')}` : ''}${m.location ? `, at ${m.location}` : ''}${m.outdoorHours != null ? `, ~${m.outdoorHours}h outdoors/day` : ''})`)
      .join('; '))
  }
  return lines
}
