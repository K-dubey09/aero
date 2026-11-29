/**
 * @module nlp/context
 * Shared helpers that derive reply ingredients from an NlpContext: category
 * buckets (catOf), sensitive-member summary (worstFor), trend/window lines,
 * the honest no-data check, deterministic phrasing rotation (pick) and mask
 * recommendations. Pure functions — every reply module composes them.
 */

import type { NlpContext } from './types'

export function catOf(ctx: NlpContext): { aqi: number; cat: string; severe: boolean; poor: boolean; moderate: boolean; ok: boolean } {
  const aqi = ctx.aqi ?? 0
  const cat = (ctx.category ?? '').toLowerCase()
  return {
    aqi,
    cat: ctx.category ?? 'unknown',
    severe: aqi >= 301 || cat.includes('severe'),
    poor: aqi >= 201 || cat.includes('poor') || cat.includes('very poor'),
    moderate: aqi >= 101 || cat.includes('moderate'),
    ok: aqi > 0 && aqi <= 100,
  }
}

export function place(ctx: NlpContext): string {
  return ctx.location || 'your area'
}

export function worstFor(ctx: NlpContext): string {
  const c = catOf(ctx)
  const sensitive = (ctx.members ?? []).filter((m) =>
    /child|kid|infant|toddler|senior|elder/i.test(m.ageGroup ?? '') || /asthma|copd|heart|lung|diabet/i.test(m.conditions ?? ''),
  )
  if (sensitive.length) {
    const names = sensitive.map((m) => m.name).filter(Boolean).slice(0, 3).join(', ')
    return names ? `${names} feel it first` : 'sensitive members feel it first'
  }
  if (c.severe || c.poor) return 'everyone feels it, sensitive groups worst'
  if (c.moderate) return 'sensitive groups (kids, seniors, asthma) feel it first'
  return 'most people are fine'
}

export function trendLine(ctx: NlpContext): string {
  if (!ctx.trend) return ''
  const t = ctx.trend.toLowerCase()
  if (t.includes('worsen')) return 'Air is trending worse over the next few hours, so front-load outdoor work early.'
  if (t.includes('improv')) return 'Air should improve in the coming hours — better news later in the day.'
  return 'Levels should hold roughly steady for the next few hours.'
}

/**
 * True when the live snapshot never arrived (upstream hiccup, cache cold) —
 * every number-quoting reply must degrade honestly instead of printing
 * "AQI 0 — unknown", which reads like a sensor reading of zero.
 */
export function noData(ctx: NlpContext): boolean {
  return ctx.aqi == null || !Number.isFinite(ctx.aqi) || (ctx.aqi === 0 && !ctx.category)
}

export function windowLine(ctx: NlpContext): string {
  return ctx.bestWindow ? `Cleanest window ahead: ${ctx.bestWindow}.` : 'Check the dashboard for the cleanest 3-hour window before planning.'
}

/** Deterministic small variation so different questions don't always read identically. */
export function pick<T>(variants: T[][], seed: string): T {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0
  const set = variants[Math.abs(h) % variants.length]
  return set[Math.abs(h >> 7) % set.length]
}

export function maskRec(ctx: NlpContext, hi: boolean): string {
  const c = catOf(ctx)
  if (c.severe) return hi ? 'Bahar nikalna ho to N95/FFP2 mask zaroor pehno — surgical mask kaafi nahi hai is level par.' : 'N95/FFP2 is mandatory outdoors at this level — surgical or cloth masks do not seal well enough.'
  if (c.poor) return hi ? 'N95/FFP2 mask pehno bahar, especially bacche aur buzurg log.' : 'Wear an N95/FFP2 outdoors; surgical masks only cut coarse dust, not PM2.5.'
  if (c.moderate) return hi ? 'Traffic ke paas surgical mask kaafi hai, heavy exertion avoid karo.' : 'A surgical mask helps near traffic; skip heavy outdoor exertion.'
  return hi ? 'Is level par mask ki zaroorat nahi.' : 'No mask needed at this level.'
}
