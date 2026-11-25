import { spawn } from 'child_process'
import path from 'path'

/**
 * Proxy helper for the air-data mini service (bun, port 3031).
 * Self-healing: if the service is not running (e.g. sandbox recycled),
 * it is booted detached and the request is retried once.
 */
export const SERVICE_PORT = 3031
let spawnAttempts = 0

function startService() {
  if (spawnAttempts > 5) return
  spawnAttempts += 1
  try {
    const child = spawn('bun', ['--hot', 'index.ts'], {
      cwd: path.join(process.cwd(), 'mini-services', 'air-service'),
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
  } catch {
    // ignore — retried on next request
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function callService<T>(
  pathWithQuery: string,
  opts?: { timeoutMs?: number },
): Promise<{ status: number; body: T }> {
  const res = await fetch(`http://localhost:${SERVICE_PORT}${pathWithQuery}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(opts?.timeoutMs ?? 25000),
  })
  const body = await res.json()
  return { status: res.status, body: body as T }
}

export async function callServiceHealed<T>(
  pathWithQuery: string,
  opts?: { timeoutMs?: number },
): Promise<{ status: number; body: T }> {
  try {
    return await callService<T>(pathWithQuery, opts)
  } catch {
    startService()
    await sleep(1500)
    try {
      return await callService<T>(pathWithQuery, opts)
    } catch {
      throw new Error('Air-data service is warming up. Please retry in a few seconds.')
    }
  }
}
