import { NextRequest, NextResponse } from 'next/server'
import { db, ensureSchema } from '@/lib/db'
import { getSessionUser } from '@/lib/auth'
import { sendTelegramText } from '@/lib/messaging'
import {
  createTelegramLinkCode,
  linkedChatFor,
  unlinkAccountTelegram,
  telegramBotUsername,
  telegramBotConfigured,
  ensureTelegramWebhook,
  resolvePlace,
  type LinkedChatInfo,
} from '@/lib/telegram-bot'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

/**
 * "Connect Telegram" — the account ↔ bot bridge the web app talks to.
 *
 *   GET     → bot identity (@username), webhook registration status and the
 *             account's linked chat (works signed-out for bot discovery —
 *             account fields need a session)
 *   POST    → { action: 'connect' } mints a one-time deep-link code and
 *             returns the t.me/<bot>?start=<code> URL (webhook is force
 *             re-registered against the actual request origin first);
 *             { action: 'test' } sends a test message to the linked chat
 *   PATCH   → edit the linked chat's alert preferences FROM the app
 *             (alertsEnabled / threshold / location) — the bot reads the
 *             same row, so changes apply to Telegram instantly, and the
 *             chat's own /alerts /threshold /location commands write back
 *             to this row for the app to read (bidirectional sync)
 *   DELETE  → disconnect the account from the chat (chat prefs survive)
 *
 * No TELEGRAM_WEBHOOK_URL env var is required: the webhook URL is derived
 * from the request origin / Vercel's injected project URL automatically.
 */

/** Public origin of this request (proxy-aware) — used for webhook registration. */
function requestOrigin(req: NextRequest): string | undefined {
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host')
  if (!host) return undefined
  const proto = req.headers.get('x-forwarded-proto') ?? 'https'
  return `${proto}://${host}`
}

/** The chat id only ever travels masked — it is a personal identifier. */
function masked(chatId: string): string {
  return chatId.length <= 4 ? '••••' : `••••${chatId.slice(-4)}`
}

function publicLinked(linked: LinkedChatInfo | null) {
  return linked
    ? { ...linked, chatId: undefined as unknown as string, chatIdMasked: masked(linked.chatId) }
    : null
}

export async function GET(req: NextRequest) {
  const session = await getSessionUser(req)
  const configured = telegramBotConfigured()
  const username = configured ? await telegramBotUsername() : null
  const webhook = configured ? await ensureTelegramWebhook(false, requestOrigin(req)) : null

  let linked: ReturnType<typeof publicLinked> = null
  if (session) {
    try {
      linked = publicLinked(await linkedChatFor(session.uid))
    } catch { /* DB hiccup — report as not linked */ }
  }

  return NextResponse.json(
    {
      bot: { configured, username },
      webhook,
      linked,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}

export async function POST(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) {
    return NextResponse.json({ error: 'Sign in to connect your Telegram account' }, { status: 401 })
  }
  const body = (await req.json().catch(() => null)) as { action?: 'connect' | 'test' } | null
  const action = body?.action ?? 'connect'

  if (!telegramBotConfigured()) {
    return NextResponse.json(
      { error: 'The bot is not configured on the server yet (TELEGRAM_BOT_TOKEN missing).' },
      { status: 503 },
    )
  }

  if (action === 'test') {
    const linked = await linkedChatFor(session.uid)
    if (!linked) {
      return NextResponse.json({ error: 'Connect your Telegram first.' }, { status: 400 })
    }
    const res = await sendTelegramText(
      linked.chatId,
      [
        'AeroGuard test message — this chat is linked to your account.',
        'Threshold + predictive alerts and the Sunday weekly report will arrive here.',
        'Ask anything, any time: "aqi abhi kaisa hai?", "forecast for tomorrow".',
      ].join('\n'),
    )
    if (!res.ok) {
      return NextResponse.json({ error: `Telegram said: ${res.detail ?? 'send failed'}` }, { status: 502 })
    }
    return NextResponse.json({ ok: true, detail: 'Test message sent — check Telegram.' })
  }

  // action === 'connect'
  const origin = requestOrigin(req)
  const webhook = await ensureTelegramWebhook(true, origin) // force — a wrong/stale URL must not survive
  const username = await telegramBotUsername()
  if (!username) {
    return NextResponse.json(
      { error: 'Telegram did not accept the bot token — verify TELEGRAM_BOT_TOKEN in the deployment env vars.', webhook },
      { status: 502 },
    )
  }
  const { code, expiresAt } = await createTelegramLinkCode(session.uid)
  return NextResponse.json({
    ok: true,
    // https link — works everywhere (desktop fallback opens t.me, which hands
    // off to the installed app)
    url: `https://t.me/${username}?start=${code}`,
    // native app deep link — opens the BOT CHAT directly inside the installed
    // Telegram app (mobile) with the start payload prefilled
    tgUrl: `tg://resolve?domain=${username}&start=${code}`,
    botUsername: username,
    code,
    expiresAt,
    webhook,
  })
}

export async function PATCH(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) {
    return NextResponse.json({ error: 'Sign in to manage your Telegram alerts' }, { status: 401 })
  }
  const body = (await req.json().catch(() => null)) as {
    alertsEnabled?: boolean
    threshold?: number
    location?: string
  } | null
  if (!body) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })

  const linked = await linkedChatFor(session.uid)
  if (!linked) {
    return NextResponse.json({ error: 'Connect your Telegram first.' }, { status: 400 })
  }

  const data: Record<string, unknown> = { updatedAt: new Date().toISOString() }
  if (typeof body.alertsEnabled === 'boolean') data.alertsEnabled = body.alertsEnabled
  if (body.threshold != null) {
    const n = Math.round(Number(body.threshold))
    if (!Number.isFinite(n) || n < 30 || n > 480) {
      return NextResponse.json({ error: 'Threshold must be an AQI value between 30 and 480.' }, { status: 400 })
    }
    data.threshold = n
  }
  if (typeof body.location === 'string' && body.location.trim()) {
    const place = await resolvePlace(body.location.trim())
    if (!place) {
      return NextResponse.json({ error: `Could not find "${body.location.trim()}" — try a nearby city or landmark.` }, { status: 400 })
    }
    data.locLabel = `${place.label}${place.region ? `, ${place.region}` : ''}`
    data.locLat = place.lat
    data.locLon = place.lon
  }

  await ensureSchema()
  await db.telegramChat.updateMany({ where: { userId: session.uid }, data })
  const updated = await linkedChatFor(session.uid)
  return NextResponse.json({ ok: true, linked: publicLinked(updated) })
}

export async function DELETE(req: NextRequest) {
  const session = await getSessionUser(req)
  if (!session) {
    return NextResponse.json({ error: 'Sign in to manage your Telegram alerts' }, { status: 401 })
  }
  const { chats } = await unlinkAccountTelegram(session.uid)
  return NextResponse.json({ ok: true, chats })
}
