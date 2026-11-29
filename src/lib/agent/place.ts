/**
 * @module agent/place
 * Free-text place resolution for agent tools: built-in monitored city list
 * first (instant, exact coords, vernacular aliases, most-specific token
 * wins), then the shared Open-Meteo geocoder (India-first) in the async
 * variant. Also exports place-mention counting (how many distinct known
 * cities a message names) used by routing and cache-bypass decisions.
 * Deliberately independent of the telegram-bot module (which imports the
 * agent for routing).
 */

import { CITIES } from '../aqi'
import { buildGeocode } from '../air-data-core'

export const PLACE_MAX = 80
/**
 * Resolve a free-text place to coordinates: built-in city list first (instant,
 * exact), then the shared Open-Meteo geocoder (India-first). Same strategy as
 * the bot's resolver — duplicated here rather than imported to keep the agent
 * free of the telegram-bot module (which imports the agent for routing).
 */
export function resolveAgentPlace(query: string): { lat: number; lon: number; label: string; region: string } | null {
  const q = query.toLowerCase().trim()
  if (!q || q.length > PLACE_MAX) return null
  const direct = CITIES.find((c) => c.id === q)
  if (direct) return { lat: direct.lat, lon: direct.lon, label: direct.name, region: direct.region }
  const exact = CITIES.find((c) => c.name.toLowerCase() === q)
  if (exact) return { lat: exact.lat, lon: exact.lon, label: exact.name, region: exact.region }
  // vernacular aliases first ("Gurgaon Sector 56" → Gurugram)
  for (const [alias, id] of Object.entries(CITY_ALIASES)) {
    if (tokenRegex(alias).test(q)) {
      const c = CITIES.find((x) => x.id === id)
      if (c) return { lat: c.lat, lon: c.lon, label: c.name, region: c.region }
    }
  }
  // containment match — prefer the MOST SPECIFIC token (longest matched name
  // or id), so "Noida Sector 62" wins over a bare "Noida" entry and ids
  // ("delhi") match inside sentences ("what is the aqi in delhi right now")
  let best: { city: (typeof CITIES)[number]; token: string } | null = null
  for (const c of CITIES) {
    for (const token of [c.name.toLowerCase(), c.id]) {
      if (tokenRegex(token).test(q) && (!best || token.length > best.token.length)) {
        best = { city: c, token }
      }
    }
  }
  if (best) {
    return { lat: best.city.lat, lon: best.city.lon, label: best.city.name, region: best.city.region }
  }
  return null // geocode is async — resolveAgentPlaceAsync does that
}

export async function resolveAgentPlaceAsync(query: string): Promise<{ lat: number; lon: number; label: string; region: string } | null> {
  const local = resolveAgentPlace(query)
  if (local) return local
  try {
    const { results } = await buildGeocode(query.trim())
    const india = results.find((r) => r.country === 'India') ?? results[0]
    if (india && Number.isFinite(india.lat) && Number.isFinite(india.lon)) {
      return { lat: india.lat, lon: india.lon, label: india.name, region: india.region || india.country }
    }
  } catch {
    /* geocoder down — the tool reports it honestly */
  }
  return null
}
/**
 * Common aliases for cities the monitored network names differently. Users say
 * "Gurgaon" and "Bangalore"; the list holds "Gurugram" and "Bengaluru". Both
 * routing signals (place-mention counting) and the cache-bypass rule use this
 * map so vernacular names are never invisible to the agent.
 */
const CITY_ALIASES: Record<string, string> = {
  gurgaon: 'gurugram',
  bangalore: 'bengaluru',
  bombay: 'mumbai',
  banaras: 'varanasi',
  kashi: 'varanasi',
}

/** Distinct city keys (ids) mentioned in free text — CITIES + aliases. Pure. */
const TOKEN_RE_CACHE = new Map<string, RegExp>()

function tokenRegex(token: string): RegExp {
  let re = TOKEN_RE_CACHE.get(token)
  if (!re) {
    re = new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
    TOKEN_RE_CACHE.set(token, re)
  }
  return re
}

export function matchedCityKeys(text: string): Set<string> {
  const t = (text ?? '').toLowerCase()
  const found = new Set<string>()
  if (!t) return found
  for (const c of CITIES) {
    if (tokenRegex(c.id).test(t) || tokenRegex(c.name.toLowerCase()).test(t)) found.add(c.id)
  }
  for (const [alias, id] of Object.entries(CITY_ALIASES)) {
    if (tokenRegex(alias).test(t)) found.add(id)
  }
  return found
}

/** Known city names mentioned in the text (0, 1, 2+ distinct) — multi-place asks need tools. */
export function placeMentionCount(text: string): number {
  return matchedCityKeys(text).size
}
