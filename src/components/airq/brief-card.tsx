'use client'

import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { toast } from 'sonner'
import { Bot, Loader2, RefreshCw, Sparkles } from 'lucide-react'
import { stableKey, useAiContent, useInView } from '@/lib/ai-scheduler'

interface BriefingInput {
  location: string
  aqi: number | null
  category: string
  dominant: string
  readings: string
  weather: string
  dispersion: string
  trend: string
  bestWindow: string | null
  past24h: string
  next24h: string
  weekly: string
  whoNote: string
  activities: string
  members?: string
}
export type { BriefingInput }

interface Props {
  input: BriefingInput | null
  compact?: boolean
}

const CLIENT_TTL = 30 * 60_000

interface BriefingPayload { briefing?: string; degraded?: boolean; reason?: string }

export default function BriefCard({ input, compact = false }: Props) {
  const { ref, inView } = useInView<HTMLDivElement>()

  const cacheKey = input ? `brief:${stableKey([input])}` : null

  const { data, busy, reload } = useAiContent<BriefingPayload>({
    cacheKey,
    endpoint: '/api/briefing',
    body: input,
    clientTtlMs: CLIENT_TTL,
    enabled: inView,
    select: (json) => {
      const v = json as BriefingPayload
      return typeof v?.briefing === 'string' && v.briefing.trim() ? v : null
    },
  })

  if (!input) return null

  const text = data?.briefing ?? null
  const degraded = Boolean(data?.degraded)
  const paragraphs = (text ?? '').split(/\n{2,}/).filter(Boolean)

  return (
    <section
      ref={ref}
      aria-label="AI daily briefing"
      className="glass rounded-2xl p-5 relative overflow-hidden"
    >
      <div
        className="pointer-events-none absolute -top-16 -right-16 h-44 w-44 rounded-full opacity-25"
        style={{ background: 'radial-gradient(circle, rgb(45 212 167 / 0.5) 0%, transparent 70%)' }}
        aria-hidden
      />
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/15 blip" style={{ ['--glow-rgb' as string]: '45 212 167' }} aria-hidden>
            <Bot className="h-4 w-4 text-primary" />
          </span>
          <div className="leading-tight">
            <p className="text-sm font-semibold">Daily Air Briefing</p>
            <p className="text-[11px] text-muted-foreground">AERO · mission intelligence</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {degraded && (
            <Badge
              variant="outline"
              className="text-[10px]"
              title={data?.reason || 'AI model unavailable — built-in template used'}
            >
              offline template
            </Badge>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => reload(true)}
            aria-label="Regenerate briefing"
            disabled={busy}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} aria-hidden />
          </Button>
        </div>
      </div>

      {busy && !text ? (
        <div className="space-y-2 py-2">
          <div className="h-3.5 w-3/4 rounded bg-muted animate-pulse" />
          <div className="h-3.5 w-full rounded bg-muted animate-pulse" />
          <div className="h-3.5 w-5/6 rounded bg-muted animate-pulse" />
        </div>
      ) : text ? (
        <div className={`space-y-2.5 ${compact ? 'max-h-[180px]' : ''} overflow-y-auto scroll-slim`}>
          {paragraphs.map((p, i) => (
            <p key={i} className="text-sm leading-relaxed text-foreground/90 whitespace-pre-line">
              {i === 0 && <Sparkles className="mr-1.5 inline h-3.5 w-3.5 text-primary" aria-hidden />}
              {p}
            </p>
          ))}
        </div>
      ) : (
        <div className="space-y-2 py-2" role="status">
          <div className="h-3.5 w-3/4 rounded bg-muted animate-pulse" />
          <div className="h-3.5 w-full rounded bg-muted animate-pulse" />
          <p className="flex items-center gap-2 pt-1 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            {inView ? 'Generating your briefing — usually ready within seconds…' : 'Queued — it will generate as soon as this card is on screen.'}
          </p>
        </div>
      )}
      {!compact && (
        <Button
          variant="outline"
          size="sm"
          className="mt-3"
          onClick={() => {
            if (text) {
              navigator.clipboard?.writeText(text).then(() => toast.success('Briefing copied'))
            }
          }}
        >
          Copy briefing
        </Button>
      )}
    </section>
  )
}
