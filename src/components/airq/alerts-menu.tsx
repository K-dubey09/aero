'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { Bell, BellRing, Smartphone } from 'lucide-react'
import { toast } from 'sonner'
import { categoryFor } from '@/lib/aqi'
import { enablePush, disablePush, pushStatus, testPush, type PushStatus } from '@/lib/push-client'
import type { AlertConfig } from '@/lib/airq-client'

interface Props {
  config: AlertConfig
  onChange: (cfg: AlertConfig) => void
  currentAqi: number | null
  locationName: string
}

export default function AlertsMenu({ config, onChange, currentAqi, locationName }: Props) {
  const [threshold, setThreshold] = useState(String(config.threshold))
  const [push, setPush] = useState<PushStatus | null>(null)
  const [pushBusy, setPushBusy] = useState(false)
  const cat = categoryFor(config.threshold)

  const loadStatus = async () => {
    try {
      setPush(await pushStatus())
    } catch {
      setPush(null)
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
    <Popover onOpenChange={(open) => open && void loadStatus()}>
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
      </PopoverContent>
    </Popover>
  )
}
