import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { getSessionUser } from '@/lib/auth'
import { decryptField, encryptField } from '@/lib/crypto'
import { telegramEnvConfigured, whatsappEnvConfigured } from '@/lib/messaging'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

/**
 * Alert fallback channels (Telegram / WhatsApp) for the signed-in account.
 *
 * Web Push reaches a device only while a browser subscription exists — when
 * the browser is closed, alerts fall back to these channels. Targets are
 * stored as AES-256-GCM ciphertext, same as every other personal field.
 *
 *   GET            → the account's channels (masked for display) + env status
 *   POST {kind, target} → add/replace a channel ('telegram' | 'whatsapp')
 *   DELETE ?id=    → remove one channel
 */
const KINDS = ['telegram', 'whatsapp'] as const

/** Mask a chat id / phone number for display: keep the last 4 characters. */
function mask(s: string): string {
  const clean = s.trim()
  if (clean.length <= 4) return '••••'
  return '••••' + clean.slice(-4)
}

export async function GET(req: NextRequest) {
  const session = getSessionUser(req)
  if (!session) return NextResponse.json({ error: 'Sign in to manage alert channels' }, { status: 401 })
  await ensureSchema()
  const rows = await db.alertChannel.findMany({ where: { userId: session.uid } })
  return NextResponse.json({
    channels: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      masked: mask(decryptField(r.target)),
      createdAt: r.createdAt,
    })),
    env: {
      telegram: telegramEnvConfigured(), // deployment-wide default chat active
      whatsapp: whatsappEnvConfigured(), // WhatsApp Cloud API credentials active
    },
  })
}

export async function POST(req: NextRequest) {
  const session = getSessionUser(req)
  if (!session) return NextResponse.json({ error: 'Sign in to manage alert channels' }, { status: 401 })
  const body = (await req.json().catch(() => null)) as { kind?: string; target?: string } | null
  const kind = body?.kind
  const target = (body?.target ?? '').trim()
  if (!kind || !(KINDS as readonly string[]).includes(kind)) {
    return NextResponse.json({ error: 'kind must be "telegram" or "whatsapp"' }, { status: 400 })
  }
  if (!target || target.length > 64) {
    return NextResponse.json({ error: 'Provide the chat id (Telegram) or phone number with country code (WhatsApp)' }, { status: 400 })
  }

  await ensureSchema()
  // one channel per kind — a second save replaces the first
  await db.alertChannel.deleteMany({ where: { userId: session.uid, kind } })
  const row = await db.alertChannel.create({
    data: { userId: session.uid, kind, target: encryptField(target) },
  })
  return NextResponse.json({ ok: true, id: row.id, kind, masked: mask(target) })
}

export async function DELETE(req: NextRequest) {
  const session = getSessionUser(req)
  if (!session) return NextResponse.json({ error: 'Sign in to manage alert channels' }, { status: 401 })
  const id = req.nextUrl.searchParams.get('id')
  if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 })
  await ensureSchema()
  const res = await db.alertChannel.deleteMany({ where: { id, userId: session.uid } })
  return NextResponse.json({ ok: true, removed: res.count })
}
