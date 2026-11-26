'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { toast } from 'sonner'
import { Bot, Loader2, RefreshCw, Sparkles } from 'lucide-react'

interface BriefingInput {
  location: string
  aqi: number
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

export function useBriefing(input: BriefingInput | null) {
  const [text, setText] = useState<string | null>(null)
  const [degraded, setDegraded] = useState(false)
  const [degradeReason, setDegradeReason] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const key = input ? JSON.stringify(input) : ''
  const lastKey = useRef('')

  const load = useCallback(async (force = false) => {
    if (!input) return
    if (!force && lastKey.current === key) return
    lastKey.current = key
    setBusy(true)
    try {
      const res = await fetch('/api/briefing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
      const data = await res.json()
      if (data.briefing) {
        setText(data.briefing)
        setDegraded(Boolean(data.degraded))
        setDegradeReason(typeof data.reason === 'string' && data.reason.trim() ? data.reason : null)
      }
    } catch {
      // keep previous text; card will simply stay stale
    } finally {
      setBusy(false)
    }
  }, [key, input])

  useEffect(() => {
    const t = setTimeout(() => load(false), 900) // let the dashboard render first
    return () => clearTimeout(t)
  }, [load])

  return { text, degraded, degradeReason, busy, reload: () => load(true) }
}

export default function BriefCard({ input, compact = false }: Props) {
  const { text, degraded, degradeReason, busy, reload } = useBriefing(input)
  const [refreshing, setRefreshing] = useState(false)

  const refresh = async () => {
    setRefreshing(true)
    reload()
    setTimeout(() => setRefreshing(false), 1200)
  }

  if (!input) return null

  const paragraphs = (text ?? '').split(/\n{2,}/).filter(Boolean)

  return (
    <section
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
              title={degradeReason ?? 'AI model unavailable — built-in template used'}
            >
              offline template
            </Badge>
          )}
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={refresh} aria-label="Regenerate briefing" disabled={busy || refreshing}>
            <RefreshCw className={`h-3.5 w-3.5 ${busy || refreshing ? 'animate-spin' : ''}`} aria-hidden />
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
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-3">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Generating briefing…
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
