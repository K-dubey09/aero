/**
 * @module parse-user-point
 * The ONE parser for the /api/compare user coordinate params — pure and
 * unit-tested.
 *
 * WHY IT EXISTS (v4.10 regression): the route used `Number(sp.get('userLat'))`
 * directly. In JavaScript `Number(null) === 0`, so a request WITHOUT the
 * params silently invented a phantom user at (0,0) — Null Island: the nearest
 * city was Mumbai, the response carried a bogus "you" rank (2 of 1), and the
 * data plane cached a fake place that fed the RAG store. Optional params must
 * be checked for presence BEFORE numeric coercion.
 */

/** What a valid user point looks like — null means "no user point requested". */
export interface UserPoint {
  lat: number
  lon: number
}

/**
 * Parse optional `userLat` / `userLon` params into a validated point.
 * Returns null when either param is missing, blank, non-numeric, NaN or
 * outside the physical coordinate ranges (|lat| ≤ 90, |lon| ≤ 180).
 */
export function parseUserPoint(
  latRaw: string | null | undefined,
  lonRaw: string | null | undefined,
): UserPoint | null {
  if (latRaw == null || latRaw.trim() === '') return null
  if (lonRaw == null || lonRaw.trim() === '') return null
  const lat = Number(latRaw)
  const lon = Number(lonRaw)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null
  return { lat, lon }
}
