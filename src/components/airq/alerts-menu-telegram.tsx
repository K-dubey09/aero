'use client'

/**
 * Telegram assistant section of the alerts menu — connect flow (deep link +
 * manual fallback code), linked-chat settings (alerts switch, threshold,
 * home area, test message) and the webhook health note. Pure presentation:
 * the Telegram state, polling and API calls live in the AlertsMenu facade,
 * which supplies everything via props.
 */

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { CheckCircle2, Send } from 'lucide-react'

export interface TgLinked {
  chatIdMasked: string
  username: string | null
  firstName: string | null
  alertsEnabled: boolean
  threshold: number
  locLabel: string | null
}

export interface TgStatus {
  bot: { configured: boolean; username: string | null }
  webhook: { ok: boolean; detail?: string } | null
  linked: TgLinked | null
}

export interface TgConnect {
  url: string
  tgUrl: string
  botUsername: string
  code: string
}

interface Props {
  /** signed-in account (the Telegram link is per-account) */
  user?: boolean
  tg: TgStatus | null
  tgBusy: boolean
  connecting: TgConnect | null
  tgThreshold: string
  onTgThresholdChange: (v: string) => void
  tgLocation: string
  onTgLocationChange: (v: string) => void
  onConnect: () => void
  onTest: () => void
  onPatch: (patch: { alertsEnabled?: boolean; threshold?: number; location?: string }) => void
  onDisconnect: () => void
  onOpenTelegram: (connect: TgConnect) => void
  onCancelConnect: () => void
}

export function AlertsTelegramSection({
  user, tg, tgBusy, connecting, tgThreshold, onTgThresholdChange, tgLocation, onTgLocationChange,
  onConnect, onTest, onPatch, onDisconnect, onOpenTelegram, onCancelConnect,
}: Props) {
  const tgLinked = tg?.linked ?? null
  const botLink = tg?.bot.username ? `https://t.me/${tg.bot.username}` : null

  return (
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
                <p className="text-[11px] leading-snug" role="status">
                  Press <span className="font-semibold">START</span> in the Telegram window that just opened — the link completes automatically.
                </p>
                <div className="rounded-md border px-2 py-1.5 text-center">
                  <p className="text-[10px] text-muted-foreground">manual fallback code</p>
                  <p className="mono text-sm font-semibold tracking-widest select-all">{connecting.code}</p>
                  <p className="text-[10px] text-muted-foreground">send it as /start {connecting.code} to @{connecting.botUsername}</p>
                </div>
                <div className="flex gap-1.5">
                  <Button variant="outline" size="sm" className="h-7 flex-1 text-xs" onClick={() => onOpenTelegram(connecting)}>
                    Open Telegram
                  </Button>
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={onCancelConnect}>
                    Cancel
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                size="sm"
                className="h-8 w-full text-xs"
                onClick={onConnect}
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
            <button className="text-muted-foreground hover:text-destructive underline underline-offset-2" onClick={onDisconnect} disabled={tgBusy}>
              disconnect
            </button>
          </div>

          <label className="flex items-center justify-between text-sm">
            <span>Alerts in Telegram</span>
            <Switch
              checked={tgLinked.alertsEnabled}
              disabled={tgBusy}
              onCheckedChange={(on) => onPatch({ alertsEnabled: on })}
              aria-label="Toggle Telegram alerts"
            />
          </label>

          <div className="flex items-center gap-1.5">
            <div className="flex-1">
              <label className="text-[10px] font-medium text-muted-foreground" htmlFor="tg-threshold">Telegram threshold</label>
              <Input
                id="tg-threshold"
                value={tgThreshold}
                onChange={(e) => onTgThresholdChange(e.target.value.replace(/[^0-9]/g, ''))}
                onBlur={() => {
                  const n = Number(tgThreshold)
                  if (Number.isFinite(n) && n >= 30 && n <= 480 && n !== tgLinked.threshold) onPatch({ threshold: n })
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
                onChange={(e) => onTgLocationChange(e.target.value)}
                placeholder={tgLinked.locLabel ?? 'e.g. Ghaziabad'}
                className="h-7 text-xs"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={tgBusy || !tgLocation.trim() || tgLocation === (tgLinked.locLabel ?? '')}
              onClick={() => onPatch({ location: tgLocation.trim() })}
            >
              Set
            </Button>
          </div>

          <p className="text-[10px] text-muted-foreground leading-snug">
            Changes apply to the chat instantly — and /alerts, /threshold, /location inside Telegram update this panel too.
          </p>
          <Button variant="outline" size="sm" className="h-7 w-full text-xs" onClick={onTest} disabled={tgBusy}>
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
  )
}
