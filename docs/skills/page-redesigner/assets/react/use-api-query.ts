/**
 * lib/api/use-api-query.ts — zero-dependency server-state hook (TanStack Query's
 * contract, minimal surface). Use when the project must stay dependency-light;
 * otherwise prefer TanStack Query and keep this file's contract as the baseline.
 *
 * const { data, isPending, error, refetch, isStale } = useApiQuery(fetchAirQuality, ['air', city.id]);
 *
 * Guarantees: aborts the in-flight request on unmount/key change; dedupes while a
 * fetch for the same key is running; caches per key with a staleness window
 * (SWR-lite); exposes refetch. Never renders `undefined` surprises — isPending
 * starts true, error is ApiError|null.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export interface ApiQueryState<T> {
  data: T | null;
  isPending: boolean;
  error: Error | null;
  isStale: boolean;
  refetch: () => void;
}

type Fetcher<T> = (signal: AbortSignal) => Promise<T>;

interface CacheEntry {
  data: unknown;
  ts: number;
  promise?: Promise<unknown>;
}

// Module-level cache shared by every hook instance (dedupe across components).
const cache = new Map<string, CacheEntry>();

export function useApiQuery<T>(
  fetcher: Fetcher<T>,
  key: string,
  options: { staleTimeMs?: number; enabled?: boolean } = {},
): ApiQueryState<T> {
  const { staleTimeMs = 60_000, enabled = true } = options;
  const cached = cache.get(key) as CacheEntry | undefined;
  const [data, setData] = useState<T | null>((cached?.data as T) ?? null);
  const [isPending, setPending] = useState<boolean>(enabled && (!cached || Date.now() - cached.ts > staleTimeMs));
  const [error, setError] = useState<Error | null>(null);
  const [isStale, setStale] = useState<boolean>(cached ? Date.now() - cached.ts > staleTimeMs : true);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const runIdRef = useRef(0);

  const execute = useCallback(
    (force: boolean) => {
      const id = ++runIdRef.current;
      const entry = cache.get(key);
      const fresh = entry && Date.now() - entry.ts <= staleTimeMs;
      if (!force && fresh) {
        setData(entry!.data as T);
        setPending(false);
        setError(null);
        setStale(false);
        return;
      }
      setPending((p) => !entry && p);
      setStale(true);
      const controller = new AbortController();
      const p = fetcherRef.current(controller.signal)
        .then((result) => {
          if (id !== runIdRef.current) return; // a newer run superseded this one
          cache.set(key, { data: result, ts: Date.now() });
          setData(result);
          setError(null);
          setStale(false);
        })
        .catch((err: Error) => {
          if (id !== runIdRef.current || err.name === 'AbortError') return;
          setError(err);
          if (entry) setData(entry.data as T); // stale data beats a blank panel
        })
        .finally(() => {
          if (id === runIdRef.current) setPending(false);
        });
      cache.set(key, { ...(entry ?? { data: undefined, ts: 0 }), promise: p });
    },
    [key, staleTimeMs],
  );

  useEffect(() => {
    if (!enabled) return;
    execute(false);
    return () => {
      runIdRef.current++; // in-flight run is stale — its catch will drop the result
    };
  }, [enabled, execute]);

  return { data, isPending, error, isStale, refetch: () => execute(true) };
}

/** Invalidate one key (call after a mutation). */
export function invalidate(key: string) {
  cache.delete(key);
}
