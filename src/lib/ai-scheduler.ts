/**
 * Client-side AI scheduler — the reason one page load doesn't fire five AI
 * requests at once and burn the whole free-tier quota.
 *
 * Three layers of protection, all client-side and zero-config:
 *
 *  1. SESSION CACHE  — every AI answer is stored in sessionStorage with a TTL.
 *     Tab switches and reloads hydrate instantly from the cache and cost the
 *     network nothing. The cache key includes the data snapshot (AQI band),
 *     so when the underlying air data changes the old copy stops matching.
 *  2. SERIAL QUEUE   — AI network calls run ONE at a time with a minimum gap
 *     between starts. Five visible cards become five politely staggered
 *     fetches, never a burst.
 *  3. DEDUPE         — identical keys share one request; in-flight jobs are
 *     never duplicated across components.
 *
 * Pure helpers (stableKey / cache read-write) are exported for unit tests.
 */

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/* ------------------------------------------------------------ pure helpers */

/** Stable cache key: object keys are sorted so identical payloads hash identically. */
export function stableKey(parts: unknown[]): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm)
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      return Object.keys(o)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = norm(o[k])
          return acc
        }, {})
    }
    return v
  }
  const raw = JSON.stringify(parts.map(norm))
  // FNV-1a — short, dependency-free, stable across sessions
  let h = 0x811c9dc5
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

interface StoredEnvelope<T> { v: T; at: number }

/** Read a fresh-enough value from a Storage-like; returns null otherwise. */
export function readAiCache<T>(store: StorageLike | null, key: string, ttlMs: number, now = Date.now()): T | null {
  if (!store) return null
  try {
    const raw = store.getItem(`aero-ai:${key}`)
    if (!raw) return null
    const env = JSON.parse(raw) as StoredEnvelope<T>
    if (!env || typeof env.at !== 'number' || now - env.at > ttlMs) return null
    return env.v
  } catch {
    return null
  }
}

/** Persist a value (silently ignores quota errors). */
export function writeAiCache<T>(store: StorageLike | null, key: string, value: T, now = Date.now()): void {
  if (!store) return
  try {
    store.setItem(`aero-ai:${key}`, JSON.stringify({ v: value, at: now } satisfies StoredEnvelope<T>))
  } catch {
    // storage full / private mode — cache is best-effort only
  }
}

/* ------------------------------------------------------------ serial queue */

interface QueueEntry<T = unknown> {
  key: string
  run: () => Promise<void>
  promise: Promise<void>
  /** the awaited result every duplicate caller receives */
  valuePromise: Promise<T>
}

const MIN_GAP_MS = 450
const g = globalThis as typeof globalThis & {
  __aeroQueue?: { pending: QueueEntry[]; active: QueueEntry | null; lastStart: number }
}
const q =
  g.__aeroQueue ??
  (g.__aeroQueue = { pending: [], active: null, lastStart: 0 })

function pump(): void {
  const now = Date.now()
  const entry = q.pending.shift()
  if (!entry) return
  const wait = Math.max(0, q.lastStart + MIN_GAP_MS - now)
  q.active = entry
  setTimeout(() => {
    q.lastStart = Date.now()
    entry
      .run()
      .catch(() => undefined)
      .then(() => {
        if (q.active === entry) q.active = null
        pump()
      })
  }, wait)
}

/**
 * Serialised, deduped job runner. Jobs with the same key share one execution
 * (and its result); jobs run one-at-a-time with a 450 ms stagger between starts.
 */
export function enqueueAiJob<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = ([...q.pending, q.active] as Array<QueueEntry<T> | null>).find(
    (e) => e && e.key === key,
  )
  if (existing) return existing.valuePromise

  let runJob!: () => Promise<void>
  const valuePromise = new Promise<T>((resolve, reject) => {
    runJob = async () => {
      try {
        resolve(await run())
      } catch (err) {
        reject(err)
      }
    }
  })

  const entry: QueueEntry<T> = {
    key,
    run: runJob,
    promise: valuePromise.then(
      () => undefined,
      () => undefined,
    ),
    valuePromise,
  }
  q.pending.push(entry as unknown as QueueEntry)
  if (!q.active) pump()
  return valuePromise
}

/* ------------------------------------------------------------ React hooks */

import { useCallback, useEffect, useRef, useState } from 'react'

/** Observe when an element enters the viewport (lazy-fetch trigger). */
export function useInView<T extends Element>(rootMargin = '120px'): {
  ref: (node: T | null) => void
  inView: boolean
} {
  const [inView, setInView] = useState(false)
  const observerRef = useRef<IntersectionObserver | null>(null)

  const ref = useCallback(
    (node: T | null) => {
      observerRef.current?.disconnect()
      observerRef.current = null
      if (!node || typeof IntersectionObserver === 'undefined') {
        // no observer support (SSR / old browser) — render as visible
        setInView(true)
        return
      }
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            setInView(true)
            io.disconnect()
          }
        },
        { rootMargin },
      )
      io.observe(node)
      observerRef.current = io
    },
    [rootMargin],
  )

  useEffect(() => () => observerRef.current?.disconnect(), [])
  return { ref, inView }
}

export interface UseAiContentOpts<T> {
  /** null disables fetching entirely (e.g. body not ready) */
  cacheKey: string | null
  endpoint: string
  body: unknown
  /** sessionStorage TTL (default 20 min) */
  clientTtlMs?: number
  /** extra gate — e.g. only when scrolled into view */
  enabled?: boolean
  select?: (json: unknown) => T | null | undefined
}

export interface UseAiContentResult<T> {
  data: T | null
  busy: boolean
  failed: boolean
  cachedAt: number | null
  reload: (force?: boolean) => void
}

/**
 * Cache-first, lazily-scheduled AI fetch hook.
 * Mount → hydrate from sessionStorage → if fresh, done (zero requests);
 * otherwise enqueue ONE staggered network job when enabled.
 */
export function useAiContent<T>({
  cacheKey,
  endpoint,
  body,
  clientTtlMs = 20 * 60_000,
  enabled = true,
  select,
}: UseAiContentOpts<T>): UseAiContentResult<T> {
  const [data, setData] = useState<T | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [cachedAt, setCachedAt] = useState<number | null>(null)
  const loadedKeyRef = useRef('')
  // latest data, readable inside `load` without adding it to the callback's
  // deps (a data-driven dep would recreate `load` on every fetch result and
  // re-run the effect — the ref keeps the guard fresh without the loop)
  const dataRef = useRef(data)
  useEffect(() => { dataRef.current = data })

  const store: StorageLike | null = typeof window !== 'undefined' ? window.sessionStorage : null

  const load = useCallback(
    (force: boolean) => {
      if (!cacheKey || !enabled) return
      if (!force) {
        const hit = readAiCache<T>(store, cacheKey, clientTtlMs)
        if (hit != null) {
          setData(hit)
          setFailed(false)
          setCachedAt(null) // hydrated instantly — age unknown beyond TTL
          return
        }
        if (loadedKeyRef.current === cacheKey && dataRef.current) return // already fetched this body
      }
      loadedKeyRef.current = cacheKey
      setBusy(true)
      setFailed(false)
      enqueueAiJob(cacheKey, async () => {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!res.ok) throw new Error(`${endpoint} → ${res.status}`)
        const json = (await res.json()) as unknown
        const value = select ? select(json) : (json as T)
        if (value == null) throw new Error('empty payload')
        writeAiCache(store, cacheKey, value)
        setData(value)
        setCachedAt(Date.now())
      })
        .catch(() => setFailed(true))
        .finally(() => setBusy(false))
    },
     
    [cacheKey, endpoint, body, clientTtlMs, enabled, select, store],
  )

  useEffect(() => {
    load(false)
  }, [load])

  const reload = useCallback((force = true) => load(force), [load])

  return { data, busy, failed, cachedAt, reload }
}
