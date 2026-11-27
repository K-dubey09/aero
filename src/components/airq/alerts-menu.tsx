'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { Bell, BellRing, CheckCircle2, Send, Smartphone } from 'lucide-react'
import { toast } from 'sonner'
import { categoryFor } from '@/lib/aqi'
import { enablePush, disablePush, pushStatus, testPush, type PushStatus } from '@/lib/push-client'
import type { AlertConfig } from '@/lib/airq-client'

interface TgLinked {
  chatIdMasked: string
  username: string | null
  firstName: string | null
  alertsEnabled: boolean
  threshold: number
  locLabel: string | null
}

interface TgStatus {
  bot: { configured: boolean; username: string | null }
  webhook: { ok: boolean; detail?: string } | null
  linked: TgLinked | null
}

interface TgConnect {
  url: string
  tgUrl: string
  botUsername: string
  code: string
}

interface Props {
  config: AlertConfig
  onChange: (cfg: AlertConfig) => void
  currentAqi: number | null
  locationName: string
  /** signed-in account (the Telegram link is per-account) */
  user?: boolean
}

export default function AlertsMenu({ config, onChange, currentAqi, locationName, user }: Props) {
  const [threshold, setThreshold] = useState(String(config.threshold))
  const [push, setPush] = useState<PushStatus | null>(null)
  const [pushBusy, setPushBusy] = useState(false)
  const [tg, setTg] = useState<TgStatus | null>(null)
  const [tgBusy, setTgBusy] = useState(false)
  const [connecting, setConnecting] = useState<TgConnect | null>(null)
  const [tgThreshold, setTgThreshold] = useState('')
  const [tgLocation, setTgLocation] = useState('')
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const cat = categoryFor(config.threshold)

  const loadStatus = async () => {
    try {
      setPush(await pushStatus())
    } catch {
      setPush(null)
    }
  }

  const loadTg = useCallback(async (): Promise<TgStatus | null> => {
    try {
      const res = await fetch('/api/telegram/link', { cache: 'no-store' })
      if (!res.ok) return null
      const json = (await res.json()) as TgStatus
      setTg(json)
      if (json.linked) {
        setTgThreshold(String(json.linked.threshold))
        setTgLocation(json.linked.locLabel ?? '')
      }
      return json
    } catch {
      return null
    }
  }, [])

  const stopPoll = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [])

  /** While the user presses START in Telegram, poll until the webhook binds the chat. */
  const startPoll = useCallback(() => {
    stopPoll()
    let tries = 0
    pollRef.current = setInterval(async () => {
      tries += 1
      if (tries > 60) {
        stopPoll()
        setConnecting(null)
        toast.error('Connection timed out — press Connect and START again.')
        return
      }
      const json = await loadTg()
      if (json?.linked) {
        stopPoll()
        setConnecting(null)
        toast.success('Telegram connected — alert settings now sync both ways.')
      }
    }, 3000)
  }, [loadTg, stopPoll])

  useEffect(() => () => stopPoll(), [stopPoll])

  const openTelegram = useCallback((connect: TgConnect) => {
    // open the BOT CHAT directly: native tg:// deep link on mobile (the app
    // receives the start payload and self-registers on START), t.me handoff
    // on desktop
    const isMobile = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    if (isMobile) window.location.href = connect.tgUrl
    else window.open(connect.url, '_blank', 'noopener')
  }, [])

  const connectTg = async () => {
    setTgBusy(true)
    try {
      const res = await fetch('/api/telegram/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'connect' }),
      })
      const json = (await res.json()) as { ok?: boolean; url?: string; tgUrl?: string; code?: string; botUsername?: string; error?: string; webhook?: { ok: boolean; detail?: string } }
      if (!res.ok || !json.ok || !json.url || !json.code) {
        toast.error(json.error ?? 'Could not start the Telegram connection.')
        return
      }
      if (json.webhook && !json.webhook.ok) {
        toast.warning(`Webhook registration issue: ${json.webhook.detail ?? 'unknown'}`, { duration: 6000 })
      }
      const connect: TgConnect = { url: json.url, tgUrl: json.tgUrl ?? json.url, code: json.code, botUsername: json.botUsername ?? '' }
      setConnecting(connect)
      openTelegram(connect)
      startPoll()
    } catch {
      toast.error('Could not start the Telegram connection.')
    } finally {
      setTgBusy(false)
    }
  }

  const testTg = async () => {
    setTgBusy(true)
    try {
      const res = await fetch('/api/telegram/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'test' }),
      })
      const json = (await res.json()) as { ok?: boolean; detail?: string; error?: string }
      if (!res.ok || !json.ok) toast.error(json.error ?? 'Test message failed.')
      else toast.success(json.detail ?? 'Test message sent — check Telegram.')
    } catch {
      toast.error('Test message failed.')
    } finally {
      setTgBusy(false)
    }
  }

  const patchTg = async (patch: { alertsEnabled?: boolean; threshold?: number; location?: string }) => {
    setTgBusy(true)
    try {
      const res = await fetch('/api/telegram/link', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const json = (await res.json()) as { ok?: boolean; linked?: TgLinked | null; error?: string }
      if (!res.ok || !json.ok) {
        toast.error(json.error ?? 'Could not update Telegram settings.')
        return
      }
      await loadTg()
      toast.success('Telegram settings updated — the chat is in sync.')
    } catch {
      toast.error('Could not update Telegram settings.')
    } finally {
      setTgBusy(false)
    }
  }

  const disconnectTg = async () => {
    setTgBusy(true)
    try {
      const res = await fetch('/api/telegram/link', { method: 'DELETE' })
      if (!res.ok) {
        toast.error('Could not disconnect — try again.')
        return
      }
      toast.success('Telegram disconnected from your account.')
      await loadTg()
    } finally {
      setTgBusy(false)
    }
  }

  const toggle = async (enabled: boolean) => {
    if (enabled && 'Notification' in window && Notification.permission !== 'granted') {
      const perm = await Notification.requestPermission()
      if (perm !== 'granted') {
        // still allow in-app toasts even if browser notifications denied
      }
    }
    onChange({ ...config, enabled })
  }

  const setNum = (raw: string) => {
    const n = Math.max(50, Math.min(500, Number(raw) || 0))
    setThreshold(String(n))
    onChange({ ...config, threshold: n })
  }

  const onTogglePush = async (on: boolean) => {
    setPushBusy(true)
    try {
      if (on) {
        const res = await enablePush()
        if (res.ok) {
          toast.success('Push alerts enabled on this device.')
          await loadStatus()
        } else {
          toast.error(res.error ?? 'Could not enable push alerts.')
        }
      } else {
        const res = await disablePush()
        if (res.ok) {
          toast.success('Push alerts disabled on this device.')
          await loadStatus()
        } else {
          toast.error(res.error ?? 'Could not disable push alerts.')
        }
      }
    } finally {
      setPushBusy(false)
    }
  }

  const onTestPush = async () => {
    setPushBusy(true)
    try {
      const res = await testPush()
      if (res.ok) toast.success('Test notification sent — check your device.')
      else toast.error(res.error ?? 'Test notification failed.')
    } finally {
      setPushBusy(false)
    }
  }

  const tgLinked = tg?.linked ?? null
  const botLink = tg?.bot.username ? `https://t.me/${tg.bot.username}` : null

  return (
    <Popover onOpenChange={(open) => { if (open) { void loadStatus(); void loadTg() } else { stopPoll(); setConnecting(null) } }}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="icon" className="h-9 w-9 relative" aria-label="Air quality alerts">
          {config.enabled ? <BellRing className="h-4 w-4 text-primary" aria-hidden /> : <Bell className="h-4 w-4" aria-hidden />}
          {config.enabled && currentAqi != null && currentAqi >= config.threshold && (
            <span className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-destructive blip" aria-hidden />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[290px] max-w-[calc(100vw-2rem)] glass-strong p-4">
        <p className="text-sm font-semibold mb-1">AQI threshold alert</p>
        <p className="text-[11px] text-muted-foreground leading-snug mb-3">
          Notify when {locationName} crosses your threshold while the dashboard is open.
        </p>
        <label className="flex items-center justify-between text-sm mb-3">
          <span>Alerts on</span>
          <Switch checked={config.enabled} onCheckedChange={toggle} aria-label="Toggle alerts" />
        </label>
        <div>
          <label className="text-xs font-medium text-muted-foreground" htmlFor="alert-threshold">
            Threshold (CPCB AQI)
          </label>
          <div className="mt-1.5 flex items-center gap-2">
            <Input
              id="alert-threshold"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value.replace(/[^0-9]/g, ''))}
              onBlur={() => setNum(threshold)}
              inputMode="numeric"
              className="h-8 w-20 mono"
            />
            <span className="rounded-md px-2 py-1 text-xs font-medium" style={{ background: `${cat.hex}22`, color: cat.hex }}>
              {cat.label}
            </span>
            <div className="ml-auto flex gap-1">
              {[150, 200, 300].map((v) => (
                <button
                  key={v}
                  onClick={() => setNum(String(v))}
                  className="rounded-md border px-2 py-1 text-[11px] mono hover:bg-accent"
                >
                  {v}
                </button>
              ))}
            </div>
          </div>
        </div>
        {currentAqi != null && (
          <p className="mt-3 text-[11px] text-muted-foreground">
            Now: <span className="mono font-semibold">{currentAqi}</span>
            {currentAqi >= config.threshold && config.enabled ? ' — above threshold, you will be notified.' : ' — below threshold.'}
          </p>
        )}

        {/* ---- device push (PWA) — fires even when the dashboard is closed ---- */}
        <div className="mt-4 border-t pt-3">
          <div className="flex items-center gap-2 mb-1">
            <Smartphone className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
            <p className="text-xs font-semibold">Device push alerts</p>
          </div>
          <p className="text-[11px] text-muted-foreground leading-snug mb-2">
            System notifications for every family member&apos;s own threshold — even with the app closed. Set per-member limits in the Health tab.
          </p>
          {push && !push.supported ? (
            <p className="text-[11px] text-muted-foreground">This browser does not support push notifications.</p>
          ) : (
            <div className="flex items-center justify-between">
              <span className="text-sm">
                {push?.subscribed ? `On · ${push.devices} device${push.devices === 1 ? '' : 's'}` : 'Off'}
              </span>
              <Switch
                checked={push?.subscribed ?? false}
                disabled={pushBusy || (push != null && !push.supported)}
                onCheckedChange={onTogglePush}
                aria-label="Toggle device push alerts"
              />
            </div>
          )}
          {push?.subscribed && (
            <Button variant="outline" size="sm" className="mt-2 h-7 w-full text-xs" onClick={onTestPush} disabled={pushBusy}>
              Send test notification
            </Button>
          )}
        </div>

        {/* ---- Telegram assistant — queryable bot + browser-closed alerts ---- */}
        <div className="mt-4 border-t pt-3">
          <div className="flex items-center justify-between mb-1">
            <div className="flex items-center gap-2">
              <Send className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
              <p className="text-xs font-semibold">Telegram assistant</p>
            </div>
            {tgLinked && (
              <span className="flex items-center gap-1 text-[10px] text-primary">
                <CheckCircle2 className="h-3 w-3" aria-hidden /> connected
              </span>
            )}
          </div>

          {!tgLinked ? (
            <>
              <p className="text-[11px] text-muted-foreground leading-snug mb-2">
                Ask air-quality questions in Telegram (English, Hindi, Hinglish), get threshold + predictive alerts and the Sunday report — even with the app closed. Alert settings sync both ways.
              </p>
              {user ? (
                connecting ? (
                  <div className="space-y-2">
                    <p className="text-[11px] leading-snug">
                      Press <span className="font-semibold">START</span> in the Telegram window that just opened — the link completes automatically.
                    </p>
                    <div className="rounded-md border px-2 py-1.5 text-center">
                      <p className="text-[10px] text-muted-foreground">manual fallback code</p>
                      <p className="mono text-sm font-semibold tracking-widest select-all">{connecting.code}</p>
                      <p className="text-[10px] text-muted-foreground">send it as /start {connecting.code} to @{connecting.botUsername}</p>
                    </div>
                    <div className="flex gap-1.5">
                      <Button variant="outline" size="sm" className="h-7 flex-1 text-xs" onClick={() => openTelegram(connecting)}>
                        Open Telegram
                      </Button>
                      <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => { stopPoll(); setConnecting(null) }}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    className="h-8 w-full text-xs"
                    onClick={connectTg}
                    disabled={tgBusy || !tg?.bot.configured}
                  >
                    {tg?.bot.configured ? 'Connect Telegram' : 'Bot not configured on server'}
                  </Button>
                )
              ) : (
                <p className="text-[11px] text-muted-foreground leading-snug">
                  Sign in to link the bot to your account. Not signed in but curious?{' '}
                  {botLink ? (
                    <a className="text-primary underline underline-offset-2" href={botLink} target="_blank" rel="noopener noreferrer">
                      Talk to the bot directly
                    </a>
                  ) : (
                    'the bot answers anyone who messages it.'
                  )}
                </p>
              )}
            </>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium">
                  {tgLinked.username ? `@${tgLinked.username}` : tgLinked.firstName ?? 'This chat'} · <span className="mono">{tgLinked.chatIdMasked}</span>
                </span>
                <button className="text-muted-foreground hover:text-destructive underline underline-offset-2" onClick={disconnectTg} disabled={tgBusy}>
                  disconnect
                </button>
              </div>

              <label className="flex items-center justify-between text-sm">
                <span>Alerts in Telegram</span>
                <Switch
                  checked={tgLinked.alertsEnabled}
                  disabled={tgBusy}
                  onCheckedChange={(on) => patchTg({ alertsEnabled: on })}
                  aria-label="Toggle Telegram alerts"
                />
              </label>

              <div className="flex items-center gap-1.5">
                <div className="flex-1">
                  <label className="text-[10px] font-medium text-muted-foreground" htmlFor="tg-threshold">Telegram threshold</label>
                  <Input
                    id="tg-threshold"
                    value={tgThreshold}
                    onChange={(e) => setTgThreshold(e.target.value.replace(/[^0-9]/g, ''))}
                    onBlur={() => {
                      const n = Number(tgThreshold)
                      if (Number.isFinite(n) && n >= 30 && n <= 480 && n !== tgLinked.threshold) patchTg({ threshold: n })
                    }}
                    inputMode="numeric"
                    className="h-7 w-20 mono text-xs"
                  />
                </div>
                <div className="flex-1">
                  <label className="text-[10px] font-medium text-muted-foreground" htmlFor="tg-location">Home area</label>
                  <Input
                    id="tg-location"
                    value={tgLocation}
                    onChange={(e) => setTgLocation(e.target.value)}
                    placeholder={tgLinked.locLabel ?? 'e.g. Ghaziabad'}
                    className="h-7 text-xs"
                  />
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={tgBusy || !tgLocation.trim() || tgLocation === (tgLinked.locLabel ?? '')}
                  onClick={() => patchTg({ location: tgLocation.trim() })}
                >
                  Set
                </Button>
              </div>

              <p className="text-[10px] text-muted-foreground leading-snug">
                Changes apply to the chat instantly — and /alerts, /threshold, /location inside Telegram update this panel too.
              </p>
              <Button variant="outline" size="sm" className="h-7 w-full text-xs" onClick={testTg} disabled={tgBusy}>
                Send test message
              </Button>
            </div>
          )}

          {tg?.webhook && !tg.webhook.ok && (
            <p className="mt-2 text-[10px] text-amber-600 dark:text-amber-400 leading-snug">
              Webhook: {tg.webhook.detail ?? 'not registered'} — the bot self-heals within a minute; reconnect to retry now.
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
