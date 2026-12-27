'use client'

/**
 * Client-side auth helpers — thin wrappers over the session API.
 * The session itself is an HttpOnly signed cookie; the browser never
 * touches or stores any token.
 *
 * All transport goes through the single-point API layer (lib/api):
 * paths live in endpoints.ts, timeout/error behavior in client.ts.
 */

import { apiGet, apiPost, ApiError } from '@/lib/api/client'
import { endpoints } from '@/lib/api/endpoints'

export interface SessionUser { id: string; email: string }
export interface SavedPlace { id: string; label: string; lat: number; lon: number }

/** Resolve the current session (or null). */
export async function fetchSession(): Promise<SessionUser | null> {
  try {
    const json = await apiGet<{ user: SessionUser | null }>(endpoints.authMe())
    return json?.user ?? null
  } catch {
    return null
  }
}

/** Sign in or create an account. Throws Error with a user-facing message. */
export async function authRequest(mode: 'login' | 'register', email: string, password: string): Promise<SessionUser> {
  let json: { user?: SessionUser } | null = null
  try {
    json = await apiPost<{ user?: SessionUser }>(endpoints.authMode(mode), { email, password })
  } catch (e) {
    throw new Error(e instanceof ApiError && e.detail ? e.detail : 'Could not sign you in — please retry.')
  }
  if (!json?.user) throw new Error('Could not sign you in — please retry.')
  return json.user
}

export async function logout(): Promise<void> {
  await apiPost(endpoints.authLogout()).catch(() => { /* best-effort */ })
}

export async function fetchSavedPlaces(): Promise<SavedPlace[]> {
  try {
    const json = await apiGet<{ places?: SavedPlace[] }>(endpoints.locations())
    return Array.isArray(json?.places) ? json.places : []
  } catch {
    return []
  }
}

/** Persist a place for the signed-in user (server dedupes by coordinates). */
export async function savePlace(label: string, lat: number, lon: number): Promise<void> {
  try {
    await apiPost(endpoints.locations(), { label, lat, lon })
  } catch { /* best-effort */ }
}
