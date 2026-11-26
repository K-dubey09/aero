'use client'

/**
 * Client-side auth helpers — thin wrappers over the session API.
 * The session itself is an HttpOnly signed cookie; the browser never
 * touches or stores any token.
 */

export interface SessionUser { id: string; email: string }
export interface SavedPlace { id: string; label: string; lat: number; lon: number }

/** Resolve the current session (or null). */
export async function fetchSession(): Promise<SessionUser | null> {
  try {
    const res = await fetch('/api/auth/me', { cache: 'no-store' })
    const json = (await res.json()) as { user: SessionUser | null }
    return json.user ?? null
  } catch {
    return null
  }
}

/** Sign in or create an account. Throws Error with a user-facing message. */
export async function authRequest(mode: 'login' | 'register', email: string, password: string): Promise<SessionUser> {
  const res = await fetch(`/api/auth/${mode}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  const json = (await res.json().catch(() => ({}))) as { user?: SessionUser; error?: string }
  if (!res.ok || !json.user) throw new Error(json.error ?? 'Could not sign you in — please retry.')
  return json.user
}

export async function logout(): Promise<void> {
  await fetch('/api/auth/logout', { method: 'POST' }).catch(() => { /* best-effort */ })
}

export async function fetchSavedPlaces(): Promise<SavedPlace[]> {
  try {
    const res = await fetch('/api/locations', { cache: 'no-store' })
    if (!res.ok) return []
    const json = (await res.json()) as { places?: SavedPlace[] }
    return Array.isArray(json.places) ? json.places : []
  } catch {
    return []
  }
}

/** Persist a place for the signed-in user (server dedupes by coordinates). */
export async function savePlace(label: string, lat: number, lon: number): Promise<void> {
  try {
    await fetch('/api/locations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, lat, lon }),
    })
  } catch { /* best-effort */ }
}
