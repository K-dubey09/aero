/**
 * lib/api/client.ts — the single-point API layer for every browser → backend
 * call (page-redesigner skill contract, react-architecture.md §2).
 *
 * Rules enforced by this file:
 *  - Every /api path lives in ./endpoints.ts — no path strings anywhere else.
 *  - Nothing outside lib/api calls fetch() — views/hooks import the verbs below.
 *  - Failures surface as ApiError carrying the server's own `error` text in
 *    `detail` (so UIs keep their user-facing wording) plus the HTTP status.
 *  - Every request is timeout-capped (22 s by default, the app's fetchCapped
 *    convention) and composes the caller's AbortSignal for unmount/cancel.
 *  - requestRaw() exists for the two bespoke pipelines that need the Response
 *    object itself (SSE chat streaming, the AQI retry pipeline).
 */

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The server's own `error` field, when it sent one. */
    public detail: string | null = null,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** Matches the timeout the app already used via fetchCapped(). */
const DEFAULT_TIMEOUT_MS = 22_000

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  signal?: AbortSignal
  timeoutMs?: number
  headers?: Record<string, string>
}

/** One fetch — timeout-composed, JSON body handling, nothing more. */
async function run(path: string, opts: RequestOptions): Promise<Response> {
  const { method = 'GET', body, signal, timeoutMs = DEFAULT_TIMEOUT_MS, headers } = opts
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const onOuterAbort = () => ctrl.abort()
  signal?.addEventListener('abort', onOuterAbort, { once: true })
  try {
    return await fetch(path, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onOuterAbort)
  }
}

/**
 * Raw Response — ONLY for endpoints that stream (SSE chat) or need bespoke
 * status/retry handling (the AQI pipeline). Everything else uses request().
 */
export function requestRaw(path: string, opts: RequestOptions = {}): Promise<Response> {
  return run(path, opts)
}

/** JSON request: parses the body, normalizes failures to ApiError. */
export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const res = await run(path, opts)
  const raw = await res.text()
  let json: unknown = null
  if (raw) {
    try {
      json = JSON.parse(raw)
    } catch {
      /* non-JSON body — treated as null payload */
    }
  }
  if (!res.ok) {
    const detail = (json as { error?: string } | null)?.error ?? null
    throw new ApiError(res.status, detail ?? `Request failed (HTTP ${res.status})`, detail)
  }
  return (json ?? null) as T
}

/* Convenience verbs — feature code builds on these + endpoints.ts paths. */
export const apiGet = <T>(path: string, signal?: AbortSignal, timeoutMs?: number) =>
  request<T>(path, { signal, timeoutMs })
export const apiPost = <T>(path: string, body?: unknown, signal?: AbortSignal) =>
  request<T>(path, { method: 'POST', body, signal })
export const apiPut = <T>(path: string, body?: unknown, signal?: AbortSignal) =>
  request<T>(path, { method: 'PUT', body, signal })
export const apiPatch = <T>(path: string, body?: unknown, signal?: AbortSignal) =>
  request<T>(path, { method: 'PATCH', body, signal })
export const apiDelete = <T>(path: string, signal?: AbortSignal) =>
  request<T>(path, { method: 'DELETE', signal })
