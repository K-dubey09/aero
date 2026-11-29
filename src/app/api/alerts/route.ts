import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'crypto'
import { db, ensureSchema } from '@/lib/db'
import { getSessionUser } from '@/lib/auth'
import { getVapidKeys, base64UrlToUint8Array } from '@/lib/alerts'

export const dynamic = 'force-dynamic'

/**
 * Web Push subscriptions for the PWA alerts.
 *  GET    → the VAPID public key (client needs it to subscribe) + device count
 *  POST   → upsert a push subscription for the signed-in account
 *  DELETE → remove a subscription by endpoint (?endpoint=…)
 */

interface SubBody {
  endpoint?: unknown
  keys?: { p256dh?: unknown; auth?: unknown }
}

export async function GET(req: NextRequest) {
  const session = await getSessionUser(req)
  try {
    const { publicKey } = await getVapidKeys()
    let devices = 0
    if (session) {
      await ensureSchema()
      devices = await db.pushSubscription.count({ where: { userId: session.uid } })
    }
    return NextResponse.json(
      {
        vapidPublicKey: publicKey,
        applicationServerKey: Array.from(base64UrlToUint8Array(publicKey)),
        devices,
        enabled: session ? devices > 0 : false,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (e) {
    console.error('[alerts/GET]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Push alerts unavailable on this deployment' }, { status: 503 })
  }
}

export async function POST(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) {
    return NextResponse.json(
      { error: 'Sign in to receive family air alerts on this device.', code: 'auth_required' },
      { status: 401 },
    )
  }
  const body = (await req.json().catch(() => null)) as SubBody | null
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : ''
  const p256dh = typeof body?.keys?.p256dh === 'string' ? body.keys.p256dh : ''
  const auth = typeof body?.keys?.auth === 'string' ? body.keys.auth : ''
  if (!endpoint.startsWith('https://') || !p256dh || !auth) {
    return NextResponse.json({ error: 'Invalid push subscription payload' }, { status: 400 })
  }
  try {
    await ensureSchema()
    await db.pushSubscription.upsert({
      where: { endpoint },
      create: { id: randomUUID(), userId: session.uid, endpoint, p256dh, auth, createdAt: new Date().toISOString() },
      update: { userId: session.uid, p256dh, auth },
    })
    const devices = await db.pushSubscription.count({ where: { userId: session.uid } })
    return NextResponse.json({ ok: true, devices })
  } catch (e) {
    console.error('[alerts/POST]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Could not store the subscription' }, { status: 503 })
  }
}

export async function DELETE(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) return NextResponse.json({ error: 'Sign in first' }, { status: 401 })
  const endpoint = req.nextUrl.searchParams.get('endpoint')
  if (!endpoint) return NextResponse.json({ error: 'endpoint is required' }, { status: 400 })
  try {
    await ensureSchema()
    // scoped by owner — another account's endpoint is a no-op
    const res = await db.pushSubscription.deleteMany({ where: { endpoint, userId: session.uid } })
    return NextResponse.json({ ok: true, removed: res.count })
  } catch (e) {
    console.error('[alerts/DELETE]', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Could not remove the subscription' }, { status: 503 })
  }
}
