/**
 * Client-side Web Push plumbing for the PWA alerts.
 *
 * Registers /sw.js, subscribes the browser with the server's VAPID public key
 * and keeps the subscription in sync with the backend. All functions are
 * browser-only no-ops when called server-side.
 */

const SW_PATH = '/sw.js'

export interface PushStatus {
  supported: boolean
  permission: NotificationPermission | 'unsupported'
  subscribed: boolean
  devices: number
}

/** Browser VAPID applicationServerKey expects base64-url, no padding. */
function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(b64)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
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
    const res = await fetch('/api/alerts', { cache: 'no-store' })
    if (res.ok) {
      const json = (await res.json()) as { devices?: number }
      devices = json.devices ?? 0
    }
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
    const res = await fetch('/api/alerts', { cache: 'no-store' })
    if (!res.ok) return { ok: false, error: 'Push alerts are unavailable on this deployment.' }
    const info = (await res.json()) as { vapidPublicKey?: string; applicationServerKey?: number[] }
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
    const save = await fetch('/api/alerts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys }),
    })
    if (save.status === 401) {
      return { ok: false, error: 'Sign in to receive family alerts on this device.' }
    }
    if (!save.ok) return { ok: false, error: 'The server rejected the subscription.' }
    const saved = (await save.json()) as { devices?: number }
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
      await fetch(`/api/alerts?endpoint=${encodeURIComponent(endpoint)}`, { method: 'DELETE' })
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Unsubscribe failed.' }
  }
}

/** Ask the backend to send an immediate test notification. */
export async function testPush(): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch('/api/alerts/test', { method: 'POST' })
    if (res.status === 401) return { ok: false, error: 'Sign in first to test the alert pipeline.' }
    if (!res.ok) return { ok: false, error: 'Test notification failed server-side.' }
    const json = (await res.json()) as { ok?: boolean; delivered?: number }
    if (!json.ok) return { ok: false, error: 'No device received the test — enable push first.' }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Test request failed.' }
  }
}
