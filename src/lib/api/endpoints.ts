/**
 * lib/api/endpoints.ts — EVERY backend path the browser can hit, in ONE file.
 * Adding/renaming an endpoint is a one-file change; call sites break at compile
 * time instead of drifting in production. Query building lives here too, so no
 * view ever concatenates a URL.
 */
import { locationParams, type LocationSel } from '@/lib/airq-types'

const enc = encodeURIComponent

export const endpoints = {
  /* auth (session = HttpOnly cookie; the browser never touches a token) */
  authMe: () => '/api/auth/me',
  authMode: (mode: 'login' | 'register') => `/api/auth/${mode}`,
  authLogout: () => '/api/auth/logout',

  /* saved places */
  locations: () => '/api/locations',

  /* family roster */
  family: () => '/api/family',
  familyDelete: (id: string) => `/api/family?id=${enc(id)}`,

  /* air quality — the home page pipeline (bespoke retry ⇒ use requestRaw) */
  airQualityForLocation: (loc: LocationSel, refresh?: '1' | 'hard') =>
    `/api/air-quality?${locationParams(loc)}${refresh ? `&refresh=${refresh}` : ''}`,
  /* health view: one snapshot per family member's coordinates (the member
     type allows null coords — preserved verbatim: String(null) → 'null',
     exactly what the pre-refactor URLSearchParams code sent) */
  airQualityByCoords: (p: { lat?: number | null; lon?: number | null; name?: string; region?: string }) => {
    const q = new URLSearchParams({
      lat: String(p.lat),
      lon: String(p.lon),
      name: p.name ?? '',
      region: p.region ?? '',
    })
    return `/api/air-quality?${q.toString()}`
  },

  /* geocoding (debounced search inputs) */
  geocode: (q: string) => `/api/geocode?q=${enc(q)}`,

  /* compare — the user's exact point rides along so the server ranks it
     against the SAME snapshot the list comes from */
  compare: (p: { userLat: number; userLon: number }) =>
    `/api/compare?userLat=${p.userLat}&userLon=${p.userLon}`,

  /* assistant chat (SSE streaming ⇒ use requestRaw) + voice transcription */
  chat: () => '/api/chat',
  asr: () => '/api/asr',

  /* shared AI control-plane settings */
  settings: () => '/api/settings',

  /* telegram link status/connect/test/patch/disconnect */
  telegramLink: () => '/api/telegram/link',

  /* web push alerts */
  alerts: () => '/api/alerts',
  alertsDelete: (endpointUrl: string) => `/api/alerts?endpoint=${enc(endpointUrl)}`,
  alertsTest: () => '/api/alerts/test',
} as const
