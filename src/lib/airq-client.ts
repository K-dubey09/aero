'use client'

import { useEffect, useState } from 'react'
import { CITIES } from './aqi'
import { locationKey, type LocationSel } from './airq-types'

const LOC_KEY = 'aeroguard:location'
const RECENT_KEY = 'aeroguard:recent'
const ALERT_KEY = 'aeroguard:alerts'
const LAST_ALERT_KEY = 'aeroguard:lastAlert'

export function loadLocation(): LocationSel | null {
  try {
    const raw = window.localStorage.getItem(LOC_KEY)
    if (!raw) return null
    const loc = JSON.parse(raw) as LocationSel
    if (loc?.kind === 'city' && CITIES.some((c) => c.id === loc.id)) return loc
    if (loc?.kind === 'custom' && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) return loc
    return null
  } catch {
    return null
  }
}

export function saveLocation(loc: LocationSel) {
  try {
    window.localStorage.setItem(LOC_KEY, JSON.stringify(loc))
    const recents = loadRecents().filter((r) => locationKey(r) !== locationKey(loc))
    recents.unshift(loc)
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(recents.slice(0, 6)))
  } catch { /* ignore */ }
}

export function loadRecents(): LocationSel[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY)
    const list = raw ? (JSON.parse(raw) as LocationSel[]) : []
    return Array.isArray(list) ? list.slice(0, 6) : []
  } catch {
    return []
  }
}

export interface AlertConfig { enabled: boolean; threshold: number }

export function loadAlertConfig(): AlertConfig {
  try {
    const raw = window.localStorage.getItem(ALERT_KEY)
    if (raw) {
      const cfg = JSON.parse(raw) as AlertConfig
      if (typeof cfg.enabled === 'boolean' && Number.isFinite(cfg.threshold)) return cfg
    }
  } catch { /* ignore */ }
  return { enabled: false, threshold: 200 }
}

export function saveAlertConfig(cfg: AlertConfig) {
  try { window.localStorage.setItem(ALERT_KEY, JSON.stringify(cfg)) } catch { /* ignore */ }
}

export function loadLastAlertStamp(): string {
  try { return window.localStorage.getItem(LAST_ALERT_KEY) ?? '' } catch { return '' }
}
export function saveLastAlertStamp(stamp: string) {
  try { window.localStorage.setItem(LAST_ALERT_KEY, stamp) } catch { /* ignore */ }
}

/** Simple clock hook that re-renders every `intervalMs` (default 30 s). */
export function useNow(intervalMs = 30_000): Date {
  const [now, setNow] = useState<Date>(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), intervalMs)
    return () => clearInterval(t)
  }, [intervalMs])
  return now
}

export function timeAgo(iso: string, now: Date): string {
  const diff = Math.max(0, now.getTime() - new Date(iso).getTime())
  const m = Math.floor(diff / 60000)
  if (m < 1) return 'just now'
  if (m === 1) return '1 min ago'
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  return h === 1 ? '1 h ago' : `${h} h ago`
}

/**
 * Re-exported from the shared pure engine (`src/lib/aqi.ts`) so every surface
 * formats observation instants identically. See aqi.ts for the full contract:
 * ISO instants → IST conversion, local wall-clock hours → direct slice,
 * null/garbage → null (callers keep their fallback wording).
 */
export { istClock } from './aqi'

export function fmtWind(deg: number | null): string {
  if (deg == null) return '–'
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
  return dirs[Math.round(deg / 45) % 8]
}
