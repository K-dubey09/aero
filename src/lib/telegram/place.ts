/**
 * @module telegram/place
 * Place resolution for bot messages: strips filler/command words from a
 * natural-language query (NOISE), detects "here"-style home pronouns that
 * must never geocode (mentionsHomeArea), and resolves the remaining text to
 * coordinates — monitored city list first (instant), then Open-Meteo
 * geocoding, India-first. placeFor adds the chat's home area and, for linked
 * chats, the account's newest saved place as fallbacks. Pure helpers are
 * exported for unit tests.
 */

import { db } from '../db'
import { CITIES } from '../aqi'
import { buildGeocode } from '../air-data-core'
import { decryptField } from '../crypto'
import type { ChatRow } from './chat-state'
/* ------------------------------------------------------------ location resolution */

export interface ResolvedPlace { lat: number; lon: number; label: string; region: string }

const NOISE = /\b(aqi|air\s*quality|pollution|hawa|index|level|right\s*now|now|today|current|current(ly)|kya|hai|hain|ka|ki|ke|kya\s*hota|kaisa|kaisi|kaise|kitna|kitne|abhi|batao|dedo|dena|please|pls|mein|me|what'?s|whats|the|is|are|how|will|going|to|here|yaha|yahan|idhar|idher|my\s*area|my\s*place|my\s*location)\b/gi

/** "How's aqi here", "aqi yahan kaisa hai" — a place pronoun, never a geocodable place. */
export function mentionsHomeArea(text: string): boolean {
  return /\b(here|yaha|yahan|idhar|idher|my\s*area|my\s*place|my\s*location|mera\s*area|meri\s*location|ghar\s*ke\s*(pass|paas))\b/i.test(text)
}

/**
 * "aqi in Ghaziabad", "ghaziabad ka aqi kya hai", "aqi for Noida Sector 62
 * right now" → "Ghaziabad" / "Noida Sector 62". Strip-first (filler words
 * vanish everywhere), then split on a connector if one survived, so a
 * connector BEFORE the place ("ghaziabad ka aqi") still keeps the place.
 */
export function extractPlaceQuery(text: string): string | null {
  const cleaned = text.replace(/^\//, '').trim()
  const stripped = cleaned
    .replace(NOISE, ' ')
    .replace(/[?!.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b(?:ka|ki|ke|hai|hain|batao|dedo)\b\s*$/i, '')
    .trim()
  if (!stripped) return null
  const m = stripped.match(/\b(?:in|at|for|near|of|from|about)\b\s+(.+)$/i)
  const raw = (m ? m[1] : stripped).trim()
  if (!raw || raw.length < 3) return null
  return raw
}

/** City list first (instant, exact coords), then Open-Meteo geocoding (India-first). */
export async function resolvePlace(query: string): Promise<ResolvedPlace | null> {
  const q = query.toLowerCase().trim()
  const direct = CITIES.find((c) => c.id === q)
  if (direct) return { lat: direct.lat, lon: direct.lon, label: direct.name, region: direct.region }
  const fuzzy = CITIES.find((c) => c.name.toLowerCase() === q || q.includes(c.name.toLowerCase()))
  if (fuzzy) return { lat: fuzzy.lat, lon: fuzzy.lon, label: fuzzy.name, region: fuzzy.region }

  try {
    const { results } = await buildGeocode(query)
    const india = results.find((r) => r.country === 'India') ?? results[0]
    if (india && Number.isFinite(india.lat) && Number.isFinite(india.lon)) {
      return {
        lat: india.lat,
        lon: india.lon,
        label: india.name,
        region: india.region || india.country,
      }
    }
  } catch { /* geocoder down — fall through */ }
  return null
}

export async function placeFor(chat: ChatRow, argText: string | null): Promise<ResolvedPlace | null> {
  if (argText) {
    const resolved = await resolvePlace(argText)
    if (resolved) return resolved
  }
  if (chat.locLat != null && chat.locLon != null) {
    return { lat: chat.locLat, lon: chat.locLon, label: chat.locLabel ?? 'your saved location', region: '' }
  }
  // linked chat without its own home area → fall back to the account's newest
  // saved place, so "aqi here" works right after Connect even before /location
  if (chat.userId) {
    try {
      const saved = await db.savedLocation.findFirst({
        where: { userId: chat.userId },
        orderBy: { createdAt: 'desc' },
      })
      if (saved && Number.isFinite(saved.lat) && Number.isFinite(saved.lon)) {
        let label = saved.label
        try { label = decryptField(saved.label) } catch { /* label stored in plain text */ }
        return { lat: saved.lat, lon: saved.lon, label: label || 'your saved location', region: '' }
      }
    } catch { /* best-effort fallback — degraded state handled by the caller */ }
  }
  return null
}
