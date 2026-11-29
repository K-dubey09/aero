import { NextRequest } from 'next/server'
import { sameOriginGuard } from '@/lib/origin-guard'
import { getSessionUser } from '@/lib/auth'
import { clientIp } from '@/lib/rate-limit'
import {
  loadAgentSettings,
  saveAgentSettings,
  validSettingsPatch,
  describeSettings,
} from '@/lib/user-settings'
import type { AgentSubject } from '@/lib/agent'

export const dynamic = 'force-dynamic'

/**
 * Agent control-plane settings — the shared brain-mode + tools switch that
 * the web chat panel and the Telegram bot both read and write. Guests get a
 * working per-IP set (no sign-in needed to choose NLP mode); signed-in users
 * key it to their account id.
 */
function subjectFor(req: NextRequest, sessionUid?: string | null): AgentSubject {
  return {
    kind: 'web',
    id: sessionUid ?? `ip-${clientIp(req)}`,
    signedIn: Boolean(sessionUid),
    userId: sessionUid ?? null,
  }
}

export async function GET(req: NextRequest) {
  const blocked = sameOriginGuard(req)
  if (blocked) return blocked
  const session = await getSessionUser(req)
  const settings = await loadAgentSettings(subjectFor(req, session?.uid))
  return Response.json({
    ...settings,
    signedIn: Boolean(session),
    lines: describeSettings(settings),
  })
}

export async function POST(req: NextRequest) {
  const blocked = sameOriginGuard(req)
  if (blocked) return blocked

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const patch = validSettingsPatch(body)
  if (patch.brainMode === undefined && patch.toolsEnabled === undefined) {
    return Response.json({ error: 'Nothing to change — send brainMode (auto|gemini|nlp) and/or toolsEnabled (boolean)' }, { status: 400 })
  }

  const session = await getSessionUser(req)
  const settings = await saveAgentSettings(subjectFor(req, session?.uid), patch)
  return Response.json({
    ok: true,
    ...settings,
    lines: describeSettings(settings),
  })
}
