import { NextRequest, NextResponse } from 'next/server'
import { aiTranscribe } from '@/lib/ai-provider'
import { AI_LIMITS, rateLimitGlobal, rateLimitHeaders, subjectKey } from '@/lib/rate-limit'
import { getSessionUser } from '@/lib/auth'
import { sameOriginGuard } from '@/lib/origin-guard'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Speech-to-text for the voice command bar.
 * Accepts { audio: base64, mime: string } from a MediaRecorder blob.
 * Gemini (multimodal) or any OpenAI-compatible ASR endpoint — rate limited.
 */
export async function POST(req: NextRequest) {
  // only the AeroGuard app may spend AI quota here (blocks third-party sites)
  const blocked = sameOriginGuard(req)
  if (blocked) return blocked

  const body = (await req.json().catch(() => null)) as { audio?: string; mime?: string } | null
  if (!body?.audio || typeof body.audio !== 'string') {
    return NextResponse.json({ error: 'No audio provided' }, { status: 400 })
  }
  const audio = body.audio.replace(/^data:[^;]+;base64,/, '')
  if (audio.length > 12_000_000) {
    return NextResponse.json({ error: 'Recording too long — keep it under ~20 seconds' }, { status: 413 })
  }

  const session = await getSessionUser(req)
  const gate = await rateLimitGlobal(subjectKey(req, session?.uid, 'asr'), AI_LIMITS.asr)
  if (!gate.ok) {
    return NextResponse.json(
      { error: `Voice input rate limit reached — try again in ~${gate.retryAfterSec}s.` },
      { status: 429, headers: rateLimitHeaders(gate) },
    )
  }

  try {
    const text = await aiTranscribe(audio, body.mime)
    if (!text) throw new Error('Empty transcription')
    return NextResponse.json({ text })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Voice recognition unavailable right now' },
      { status: 503 },
    )
  }
}
