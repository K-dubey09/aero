/**
 * @module ai/asr
 * Speech-to-text with the same provider order as chat: Gemini audio
 * understanding first (multimodal transcription prompt), then any
 * OpenAI-compatible /audio/transcriptions endpoint (whisper-style). Throws a
 * clear remediation error when no provider is configured.
 */

import { geminiCall } from './gemini-engine'
import { geminiKey, openAiCompatConfig } from './provider-config'

export async function aiTranscribe(fileBase64: string, mime = 'audio/webm'): Promise<string> {
  // 1. Gemini multimodal transcription
  if (geminiKey()) {
    const { text } = await geminiCall(
      'You transcribe speech. Output ONLY the transcript text — no commentary, no labels.',
      [
        {
          role: 'user',
          parts: [
            { inline_data: { mime_type: mime || 'audio/webm', data: fileBase64 } },
            { text: 'Transcribe the speech in this audio recording.' },
          ],
        },
      ],
      { temperature: 0, maxTokens: 2000 },
      55_000,
    )
    const clean = text.trim()
    if (clean) return clean
    // empty result — fall through to the other provider
  }

  // 2. OpenAI-compatible /audio/transcriptions
  const cfg = openAiCompatConfig()
  if (cfg) {
    const asrModel = process.env.AI_ASR_MODEL ?? 'whisper-1'
    const ext = /mp4|m4a/.test(mime) ? 'm4a' : /ogg|opus/.test(mime) ? 'ogg' : /mpeg|mp3/.test(mime) ? 'mp3' : /wav/.test(mime) ? 'wav' : 'webm'
    const buffer = Buffer.from(fileBase64, 'base64')
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), `audio.${ext}`)
    form.append('model', asrModel)
    const res = await fetch(`${cfg.base}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.key}` },
      body: form,
      signal: AbortSignal.timeout(55_000),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`ASR provider error ${res.status}${detail ? `: ${detail.slice(0, 180)}` : ''}`)
    }
    const json = (await res.json()) as { text?: string }
    const text = (json.text ?? '').trim()
    if (text) return text
    throw new Error('Empty transcription from AI provider')
  }

  throw new Error(
    'Voice input needs an AI provider: set GEMINI_API_KEY or AI_API_KEY (+ optional AI_ASR_MODEL) — see README.',
  )
}
