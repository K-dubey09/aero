'use client'

import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { Bell, BellRing, MessageSquare, Smartphone } from 'lucide-react'
import { toast } from 'sonner'
import { categoryFor } from '@/lib/aqi'
import { enablePush, disablePush, pushStatus, testPush, type PushStatus } from '@/lib/push-client'
import type { AlertConfig } from '@/lib/airq-client'

interface ChannelRow {
  id: string
  kind: 'telegram' | 'whatsapp'
  masked: string
}

interface Props {
  config: AlertConfig
  onChange: (cfg: AlertConfig) => void
  currentAqi: number | null
  locationName: string
  /** signed-in account (backup channels are per-account) */
  user?: boolean
}

export default function AlertsMenu({ config, onChange, currentAqi, locationName, user }: Props) {
  const [threshold, setThreshold] = useState(String(config.threshold))
  const [push, setPush] = useState<PushStatus | null>(null)
  const [pushBusy, setPushBusy] = useState(false)
  const [channels, setChannels] = useState<ChannelRow[] | null>(null)
  const [channelEnv, setChannelEnv] = useState<{ telegram: boolean; whatsapp: boolean } | null>(null)
  const [channelKind, setChannelKind] = useState<'telegram' | 'whatsapp'>('telegram')
  const [channelTarget, setChannelTarget] = useState('')
  const [channelBusy, setChannelBusy] = useState(false)
  const cat = categoryFor(config.threshold)

  const loadStatus = async () => {
    try {
      setPush(await pushStatus())
    } catch {
      setPush(null)
    }
  }

  const loadChannels = useCallback(async () => {
    if (!user) return
    try {
      const res = await fetch('/api/channels', { cache: 'no-store' })
      if (!res.ok) return
      const json = (await res.json()) as { channels?: ChannelRow[]; env?: { telegram: boolean; whatsapp: boolean } }
      setChannels(json.channels ?? [])
      setChannelEnv(json.env ?? null)
    } catch {
      /* best-effort */
    }
  }, [user])

  useEffect(() => {
    void loadChannels()
  }, [loadChannels])

  const saveChannel = async () => {
    setChannelBusy(true)
    try {
      const res = await fetch('/api/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: channelKind, target: channelTarget.trim() }),
      })
      const json = (await res.json()) as { ok?: boolean; error?: string }
      if (!res.ok || !json.ok) {
        toast.error(json.error ?? 'Could not save the channel.')
        return
      }
      toast.success(`${channelKind === 'telegram' ? 'Telegram' : 'WhatsApp'} backup channel saved (encrypted).`)
      setChannelTarget('')
      void loadChannels()
    } catch {
      toast.error('Could not save the channel.')
    } finally {
      setChannelBusy(false)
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

  return (
    <Popover onOpenChange={(open) => { if (open) { void loadStatus(); void loadChannels() } }}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="icon" className="h-9 w-9 relative" aria-label="Air quality alerts">
          {config.enabled ? <BellRing className="h-4 w-4 text-primary" aria-hidden /> : <Bell className="h-4 w-4" aria-hidden />}
          {config.enabled && currentAqi != null && currentAqi >= config.threshold && (
            <span className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-destructive blip" aria-hidden />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[290px] glass-strong p-4">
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

        {/* ---- backup channel (Telegram / WhatsApp) — fires when no browser is reachable ---- */}
        <div className="mt-4 border-t pt-3">
          <div className="flex items-center justify-between mb-1">
            <div className="flex items-center gap-2">
              <MessageSquare className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
              <p className="text-xs font-semibold">Backup channel</p>
            </div>
            {channelEnv && (channelEnv.telegram || channelEnv.whatsapp) ? (
              <span className="text-[10px] text-primary">server channel active</span>
            ) : null}
          </div>
          <p className="text-[11px] text-muted-foreground leading-snug mb-2">
            When no subscribed device can be reached, threshold alerts fall back to Telegram or WhatsApp. Sign in to save yours.
          </p>
          {user ? (
            <>
              {(channels?.length ?? 0) > 0 && (
                <div className="mb-2 space-y-1">
                  {(channels ?? []).map((c) => (
                    <div key={c.id} className="flex items-center justify-between rounded-md border px-2 py-1 text-xs">
                      <span className="capitalize">{c.kind} · <span className="mono">{c.masked}</span></span>
                      <button
                        className="text-muted-foreground hover:text-destructive"
                        onClick={async () => {
                          await fetch(`/api/channels?id=${c.id}`, { method: 'DELETE' })
                          void loadChannels()
                          toast.success(`${c.kind === 'telegram' ? 'Telegram' : 'WhatsApp'} channel removed.`)
                        }}
                        aria-label={`Remove ${c.kind} channel`}
                      >
                        remove
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <select
                  value={channelKind}
                  onChange={(e) => setChannelKind(e.target.value as 'telegram' | 'whatsapp')}
                  className="h-7 rounded-md border bg-background px-1.5 text-xs"
                  aria-label="Backup channel type"
                >
                  <option value="telegram">Telegram</option>
                  <option value="whatsapp">WhatsApp</option>
                </select>
                <Input
                  value={channelTarget}
                  onChange={(e) => setChannelTarget(e.target.value)}
                  placeholder={channelKind === 'telegram' ? 'chat id' : 'phone with +country'}
                  className="h-7 flex-1 text-xs mono"
                  inputMode="text"
                />
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={channelBusy || !channelTarget.trim()}
                  onClick={saveChannel}
                >
                  Save
                </Button>
              </div>
            </>
          ) : (
            <p className="text-[11px] text-muted-foreground">Sign in to attach a Telegram chat or WhatsApp number.</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
