/**
 * Lightweight structured observability — correlation IDs + JSON event logs.
 *
 * Every API request gets an `x-request-id` (inbound value honoured, else a
 * UUID). Key surfaces (chat, cron, telegram webhook) emit ONE structured
 * JSON line per request with the fields an operator actually greps for:
 * requestId, route, engine, durationMs, status. Never logs secrets or
 * user content — payloads stay out, metadata only.
 */

export function requestId(req: Request): string {
  const incoming = req.headers.get('x-request-id')?.trim()
  if (incoming && incoming.length <= 128 && /^[\w.-]+$/.test(incoming)) return incoming
  return crypto.randomUUID()
}

export interface LogFields {
  route: string
  status?: number | string
  durationMs?: number
  engine?: string
  toolUsed?: string | null
  [k: string]: unknown
}

/** One structured JSON line — machine-greppable, secrets-free. */
export function logEvent(event: 'request' | 'error' | 'warn', reqId: string, fields: LogFields): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, requestId: reqId, ...fields })
  if (event === 'error') console.error(line)
  else if (event === 'warn') console.warn(line)
  else console.log(line)
}
