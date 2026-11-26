import { spawn } from 'child_process'
import path from 'path'
import { existsSync } from 'fs'
import {
  buildAirQuality, buildCompare, buildGeocode,
} from './air-data-core'

/**
 * Transport layer for air data.
 *
 * Resolution order (first one that works wins):
 *   1. AIR_SERVICE_URL  — proxy to an externally hosted air-service (optional)
 *   2. Direct fetch     — Open-Meteo called in-process. Works on any normal
 *                         host (Vercel, Docker, Render, Railway, Fly, VPS...)
 *   3. Local bun service — legacy fallback for restricted-network hosts
 *                         where the Node process has no egress (corporate
 *                         proxies, offline dev boxes): boots
 *                         mini-services/air-service on localhost:3031
 *
 * Serverless platforms (Vercel / Netlify / Lambda) NEVER enter the spawn
 * fallback: there is no bun, no writable filesystem and no persistent
 * localhost — the old code burned ~9 seconds polling a service that could
 * never start, which pushed every request past the function timeout and
 * produced 504 errors. There, a single fast direct retry is the only
 * sensible recovery.
 */

const LOCAL_PORT = Number(process.env.AIR_SERVICE_LOCAL_PORT ?? 3031)
let spawnAttempts = 0
let spawnWindowStart = 0
const SPAWN_WINDOW_MS = 120_000
const MAX_SPAWNS_PER_WINDOW = 5

/** True on ephemeral serverless platforms where subprocess fallbacks cannot work. */
const IS_SERVERLESS =
  process.env.VERCEL === '1' ||
  process.env.AWS_LAMBDA_FUNCTION_NAME != null ||
  process.env.NETLIFY === 'true' ||
  process.env.CF_PAGES === '1'

// ------------------------------------------------------------------ spawn (sandbox fallback)

function findServiceDir(): string | null {
  const candidates = [
    process.env.MINI_SERVICE_DIR,
    path.join(process.cwd(), 'mini-services', 'air-service'),
    path.join(process.cwd(), '..', 'mini-services', 'air-service'),
    path.join(process.cwd(), '..', '..', 'mini-services', 'air-service'),
  ].filter((c): c is string => typeof c === 'string' && c.length > 0)
  try {
    for (const dir of candidates) {
      // the service imports ../../src/lib/aqi — reject half-traced copies
      // inside .next/standalone that ship index.ts without its imports
      if (
        existsSync(path.join(dir, 'index.ts')) &&
        existsSync(path.join(dir, '..', '..', 'src', 'lib', 'aqi.ts'))
      ) {
        return dir
      }
    }
  } catch { /* ignore */ }
  return null
}

/**
 * Attempts to boot the local bun service. Returns true only when a service
 * directory actually exists AND the spawn call was issued — callers skip the
 * (previously unconditional) 8-second health wait when this returns false.
 */
function startService(): boolean {
  const now = Date.now()
  if (now - spawnWindowStart > SPAWN_WINDOW_MS) {
    spawnWindowStart = now
    spawnAttempts = 0
  }
  if (spawnAttempts >= MAX_SPAWNS_PER_WINDOW) return false
  spawnAttempts += 1

  const dir = findServiceDir()
  if (!dir) return false
  try {
    const child = spawn('bun', ['--hot', 'index.ts'], {
      cwd: dir,
      detached: true,
      stdio: 'ignore',
    })
    // critical: without this listener a missing bun binary would crash the server
    child.on('error', () => { /* bun not available — fallback chain ends here */ })
    child.unref()
    return true
  } catch {
    return false
  }
}

async function waitUntilHealthy(timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://localhost:${LOCAL_PORT}/health`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(1200),
      })
      if (res.ok) return true
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300))
  }
  return false
}

// ------------------------------------------------------------------ transports

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function callExternal<T>(base: string, pathWithQuery: string, timeoutMs?: number) {
  const res = await fetch(`${base.replace(/\/$/, '')}${pathWithQuery}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs ?? 25000),
  })
  const body = await res.json()
  return { status: res.status, body: body as T }
}

async function callLocal<T>(pathWithQuery: string, timeoutMs?: number) {
  const res = await fetch(`http://localhost:${LOCAL_PORT}${pathWithQuery}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs ?? 25000),
  })
  const body = await res.json()
  return { status: res.status, body: body as T }
}

/** Direct in-process dispatch — replaces the network hop on normal hosts. */
async function callDirect<T>(pathWithQuery: string): Promise<{ status: number; body: T }> {
  const url = new URL(pathWithQuery, 'http://internal')
  switch (url.pathname) {
    case '/air-quality':
      return { status: 200, body: (await buildAirQuality(url.searchParams)) as T }
    case '/compare':
      return { status: 200, body: { cities: await buildCompare(url.searchParams.get('ids')) } as T }
    case '/geocode':
      return { status: 200, body: (await buildGeocode(url.searchParams.get('q') ?? '')) as T }
    case '/health':
      return { status: 200, body: { ok: true } as T }
    default:
      return { status: 404, body: { error: 'Not found' } as unknown as T }
  }
}

/**
 * True when the failure looks like "this host has no outbound network"
 * (sandboxed Node) rather than an upstream API error (429/500/...).
 */
function looksLikeNoEgress(e: unknown): boolean {
  const msg = e instanceof Error ? `${e.message} ${(e.cause instanceof Error ? e.cause.message : String((e as { cause?: unknown }).cause ?? ''))}` : String(e)
  return /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|network|TimeoutError|terminated|socket hang up/i.test(msg)
}

export async function callService<T>(
  pathWithQuery: string,
  opts?: { timeoutMs?: number },
): Promise<{ status: number; body: T }> {
  const external = process.env.AIR_SERVICE_URL
  if (external) return callExternal<T>(external, pathWithQuery, opts?.timeoutMs)
  return callDirect<T>(pathWithQuery)
}

export async function callServiceHealed<T>(
  pathWithQuery: string,
  opts?: { timeoutMs?: number },
): Promise<{ status: number; body: T }> {
  const external = process.env.AIR_SERVICE_URL
  if (external) {
    try {
      return await callExternal<T>(external, pathWithQuery, opts?.timeoutMs)
    } catch {
      throw new Error('Air-data service is unreachable. Please retry in a few seconds.')
    }
  }

  try {
    return await callDirect<T>(pathWithQuery)
  } catch (e) {
    // upstream errors (rate limit, bad response) are propagated as-is
    if (!looksLikeNoEgress(e)) throw e

    // Serverless hosts: no bun, no localhost service possible — one fast
    // direct retry instead of the old ~9s of hopeless spawn/health polling.
    if (IS_SERVERLESS || !startService()) {
      await sleep(400)
      return await callDirect<T>(pathWithQuery)
    }

    // sandboxed host without egress → boot the local bun service and proxy
    await waitUntilHealthy()
    try {
      return await callLocal<T>(pathWithQuery, opts?.timeoutMs)
    } catch {
      await sleep(500)
      try {
        return await callLocal<T>(pathWithQuery, opts?.timeoutMs)
      } catch {
        throw new Error('Air data is temporarily unreachable. Please retry in a few seconds.')
      }
    }
  }
}
