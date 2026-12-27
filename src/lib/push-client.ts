/**
 * Client-side Web Push plumbing for the PWA alerts.
 *
 * Registers /sw.js, subscribes the browser with the server's VAPID public key
 * and keeps the subscription in sync with the backend. All functions are
 * browser-only no-ops when called server-side.
 *
 * Transport goes through the single-point API layer (lib/api): the alerts
 * endpoint lives in endpoints.ts; status-code specifics ride on ApiError.
 */

import { apiDelete, apiGet, apiPost, ApiError } from '@/lib/api/client'
import { endpoints } from '@/lib/api/endpoints'

const SW_PATH = '/sw.js'

export interface PushStatus {
  supported: boolean
  permission: NotificationPermission | 'unsupported'
  subscribed: boolean
  devices: number
}

export function pushSupported(): boolean {
  if (typeof window === 'undefined') return false
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null

/** Register the service worker once per page load. */
export function registerPushServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!pushSupported()) return Promise.resolve(null)
  if (!registrationPromise) {
    registrationPromise = navigator.serviceWorker
      .register(SW_PATH, { scope: '/' })
      .catch((err) => {
        console.warn('[push] service worker registration failed:', err)
        registrationPromise = null
        return null
      })
  }
  return registrationPromise
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await registerPushServiceWorker()
  if (!reg) return null
  return reg.pushManager.getSubscription()
}

/** Full status snapshot for the alerts UI. */
export async function pushStatus(): Promise<PushStatus> {
  if (!pushSupported()) {
    return { supported: false, permission: 'unsupported', subscribed: false, devices: 0 }
  }
  const sub = await currentSubscription()
  let devices = 0
  try {
    const json = await apiGet<{ devices?: number }>(endpoints.alerts())
    devices = json?.devices ?? 0
  } catch { /* status is best-effort */ }
  return {
    supported: true,
    permission: Notification.permission,
    subscribed: Boolean(sub),
    devices,
  }
}

/**
 * Ask permission, subscribe the browser and register the device server-side.
 * Returns a short human error string when anything goes wrong.
 */
export async function enablePush(): Promise<{ ok: boolean; error?: string; devices?: number }> {
  if (!pushSupported()) return { ok: false, error: 'This browser does not support push notifications.' }

  const permission = await Notification.requestPermission()
  if (permission !== 'granted') {
    return { ok: false, error: 'Notification permission was not granted.' }
  }

  const reg = await registerPushServiceWorker()
  if (!reg) return { ok: false, error: 'Service worker could not be registered.' }

  try {
    // the server publishes the raw applicationServerKey bytes — no conversion needed
    let info: { vapidPublicKey?: string; applicationServerKey?: number[] }
    try {
      info = await apiGet(endpoints.alerts())
    } catch {
      return { ok: false, error: 'Push alerts are unavailable on this deployment.' }
    }
    if (!info.applicationServerKey?.length) return { ok: false, error: 'Server push key missing.' }

    const keyBytes = new Uint8Array(info.applicationServerKey)
    let sub = await reg.pushManager.getSubscription()
    if (!sub || !keysMatch(sub, keyBytes)) {
      if (sub) await sub.unsubscribe()
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes,
      })
    }

    const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
    let saved: { devices?: number }
    try {
      saved = await apiPost(endpoints.alerts(), { endpoint: json.endpoint, keys: json.keys })
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        return { ok: false, error: 'Sign in to receive family alerts on this device.' }
      }
      return {
        ok: false,
        error: err instanceof ApiError ? 'The server rejected the subscription.' : err instanceof Error ? err.message : 'Subscription failed.',
      }
    }
    return { ok: true, devices: saved.devices ?? 1 }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Subscription failed.' }
  }
}

function keysMatch(sub: PushSubscription, keyBytes: Uint8Array): boolean {
  const current = new Uint8Array(sub.options.applicationServerKey as ArrayBuffer)
  if (current.length !== keyBytes.length) return false
  for (let i = 0; i < current.length; i++) if (current[i] !== keyBytes[i]) return false
  return true
}

/** Unsubscribe this device everywhere (browser + backend). */
export async function disablePush(): Promise<{ ok: boolean; error?: string }> {
  try {
    const sub = await currentSubscription()
    const endpoint = sub ? (sub.toJSON() as { endpoint?: string }).endpoint : null
    if (sub) await sub.unsubscribe()
    if (endpoint) {
      await apiDelete(endpoints.alertsDelete(endpoint)).catch(() => { /* best-effort */ })
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Unsubscribe failed.' }
  }
}

/** Ask the backend to send an immediate test notification. */
export async function testPush(): Promise<{ ok: boolean; error?: string }> {
  try {
    const json = await apiPost<{ ok?: boolean; delivered?: number }>(endpoints.alertsTest())
    if (!json?.ok) return { ok: false, error: 'No device received the test — enable push first.' }
    return { ok: true }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      return { ok: false, error: 'Sign in first to test the alert pipeline.' }
    }
    if (err instanceof ApiError) return { ok: false, error: 'Test notification failed server-side.' }
    return { ok: false, error: err instanceof Error ? err.message : 'Test request failed.' }
  }
}
