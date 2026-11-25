import { NextRequest, NextResponse } from 'next/server'
import ZAI from 'z-ai-web-dev-sdk'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Speech-to-text for the voice command bar.
 * Accepts { audio: base64, mime: string } from a MediaRecorder blob.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { audio?: string; mime?: string } | null
  if (!body?.audio || typeof body.audio !== 'string') {
    return NextResponse.json({ error: 'No audio provided' }, { status: 400 })
  }
  const audio = body.audio.replace(/^data:[^;]+;base64,/, '')
  if (audio.length > 12_000_000) {
    return NextResponse.json({ error: 'Recording too long — keep it under ~20 seconds' }, { status: 413 })
  }

  try {
    const zai = await ZAI.create()
    const res = await zai.audio.asr.create({ file_base64: audio })
    const text = (res?.text ?? '').trim()
    if (!text) throw new Error('Empty transcription')
    return NextResponse.json({ text })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'Voice recognition unavailable right now' },
      { status: 502 },
    )
  }
}
