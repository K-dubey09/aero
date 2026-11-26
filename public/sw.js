/**
 * AeroGuard service worker — PWA push notifications for family air alerts.
 *
 * Handles:
 *   push               → show the AQI threshold alert as a system notification
 *   notificationclick  → focus/open the dashboard at the relevant tab
 *
 * Intentionally minimal: no offline precache (the dashboard is live-data
 * first), so the worker never serves stale air numbers.
 */

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    payload = { title: 'AeroGuard', body: event.data ? event.data.text() : '' }
  }
  const title = payload.title || 'AeroGuard air alert'
  event.waitUntil(
    self.registration.showNotification(title, {
      body: payload.body || 'Air quality update for your family.',
      tag: payload.tag || 'aero-alert',
      icon: '/icon.svg',
      badge: '/icon.svg',
      data: { url: payload.url || '/' },
      requireInteraction: false,
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = (event.notification.data && event.notification.data.url) || '/'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          try {
            client.navigate(url)
          } catch {
            /* some clients disallow navigation — focusing is enough */
          }
          return client.focus()
        }
      }
      return self.clients.openWindow(url)
    }),
  )
})
