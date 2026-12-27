/**
 * lib/api/client.ts — the single-point API layer (copy into src/lib/api/client.ts).
 * The ONLY file in the codebase that knows the base URL, headers, timeout, retry
 * and error shape. Everything else imports request() or fetchers built on it.
 * Contract: react-architecture.md §2. Customize: AUTH header hook only.
 */

/** Normalized API error — every failure surfaces as this, never a raw Response. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public cause?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** Base URL from env; empty = same-origin /api (proxy in dev, same domain in prod). */
export const API_BASE_URL: string =
  (typeof import.meta !== 'undefined' &&
    (import.meta as { env?: Record<string, string> }).env?.VITE_API_BASE_URL) ||
  '/api';

/**
 * Auth hook — fill in when the app has a session; keep it here so no other file
 * ever touches tokens.
 */
function authHeaders(): Record<string, string> {
  return {}; // e.g. { Authorization: `Bearer ${session.token()}` }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  retries?: number; // idempotent GETs retry once on network/5xx by default
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;
  const retries = opts.retries ?? (method === 'GET' ? 1 : 0);

  for (let attempt = 0; ; attempt++) {
    // timeout + caller signal composed into one controller
    const timer = new AbortController();
    const t = setTimeout(() => timer.abort(), timeoutMs);
    const onOuterAbort = () => timer.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    try {
      const res = await fetch(API_BASE_URL + path, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...authHeaders(),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: timer.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new ApiError(res.status, `HTTP_${res.status}`, text || res.statusText);
      }
      // 204 / empty body support
      const raw = await res.text();
      return (raw ? JSON.parse(raw) : null) as T;
    } catch (err) {
      const isAbortByCaller = signal?.aborted === true;
      const retryable =
        attempt < retries &&
        !isAbortByCaller &&
        (!(err instanceof ApiError) || err.status >= 500);
      if (!retryable) {
        if (err instanceof ApiError) throw err;
        if (isAbortByCaller) throw err; // caller-initiated cancel: propagate
        throw new ApiError(0, 'NETWORK_ERROR', 'Network request failed', err);
      }
      // small backoff before the retry
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    } finally {
      clearTimeout(t);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }
}

/** Convenience verbs — feature api.ts files build on these + endpoints.ts paths. */
export const apiGet = <T>(path: string, signal?: AbortSignal) =>
  request<T>(path, { signal });
export const apiPost = <T>(path: string, body: unknown, signal?: AbortSignal) =>
  request<T>(path, { method: 'POST', body, signal });
export const apiPatch = <T>(path: string, body: unknown, signal?: AbortSignal) =>
  request<T>(path, { method: 'PATCH', body, signal });
export const apiDelete = <T>(path: string, signal?: AbortSignal) =>
  request<T>(path, { method: 'DELETE', signal });
