'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { motion } from 'framer-motion'
import { AlertTriangle, CircleCheck, Eye, Loader2, RefreshCw, Sparkles } from 'lucide-react'

/**
 * Cached AI suggestion card — used by the Insights, Health and Compare pages.
 *
 * The server caches every answer 30 min per (mode, location, AQI band) and the
 * client keeps its own 10 min memo so switching tabs never refetches. When the
 * model is unavailable, the server returns a deterministic version flagged
 * `degraded` and the card still renders.
 */

export interface AiInsight {
  headline: string
  points: string[]
  actions?: string[]
  watch?: string | null
  degraded?: boolean
  cached?: boolean
  model?: string
  /** why the deterministic fallback answered (server diagnostics) */
  reason?: string
}

interface Props {
  mode: 'situation' | 'health' | 'compare'
  title: string
  subtitle: string
  /** request body WITHOUT mode — memoised by the parent */
  body: Record<string, unknown> | null
  accent?: string
}

/* client-side memo survives tab switches within the session */
const CLIENT_TTL = 10 * 60_000
const memo = new Map<string, { at: number; data: AiInsight }>()

function cacheKey(mode: string, body: Record<string, unknown> | null): string {
  return `${mode}:${JSON.stringify(body ?? {})}`
}

export default function AiInsightCard({ mode, title, subtitle, body, accent = '45 212 167' }: Props) {
  const [insight, setInsight] = useState<AiInsight | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const lastKey = useRef('')
  const key = cacheKey(mode, body)

  const load = useCallback(
    async (force = false) => {
      if (!body) return
      if (!force) {
        const hit = memo.get(key)
        if (hit && Date.now() - hit.at < CLIENT_TTL) {
          setInsight(hit.data)
          setFailed(false)
          return
        }
        if (lastKey.current === key && insight) return // already loading/loaded this body
      }
      lastKey.current = key
      setBusy(true)
      setFailed(false)
      try {
        const res = await fetch('/api/ai-insights', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode, ...body }),
        })
        if (!res.ok) throw new Error('insights unavailable')
        const json = (await res.json()) as AiInsight
        if (!json.headline) throw new Error('empty insight')
        memo.set(key, { at: Date.now(), data: json })
        setInsight(json)
      } catch {
        setFailed(true)
      } finally {
        setBusy(false)
      }
    },
    // `insight` intentionally excluded — lastKey guards repeat loads
    [body, key, mode, insight],
  )

  useEffect(() => {
    const t = setTimeout(() => load(false), 600) // let the page render first
    return () => clearTimeout(t)
  }, [load])

  if (!body) return null

  return (
    <motion.section
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35 }}
      aria-label={title}
      className="glass rounded-2xl p-5 relative overflow-hidden min-w-0"
    >
      <div
        className="pointer-events-none absolute -top-14 -right-14 h-40 w-40 rounded-full opacity-20"
        style={{ background: `radial-gradient(circle, rgb(${accent} / 0.55) 0%, transparent 70%)` }}
        aria-hidden
      />
      <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg blip"
            style={{ background: `rgb(${accent} / 0.12)`, ['--glow-rgb' as string]: accent }}
            aria-hidden
          >
            <Sparkles className="h-4 w-4" style={{ color: `rgb(${accent})` }} />
          </span>
          <div className="leading-tight min-w-0">
            <p className="text-sm font-semibold truncate">{title}</p>
            <p className="text-[11px] text-muted-foreground">{subtitle}</p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {insight?.model && !insight.degraded && (
            <span className="rounded-md border px-1.5 py-0.5 text-[10px] text-muted-foreground mono capitalize">
              {insight.model}
            </span>
          )}
          {insight?.cached && (
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground" title="Served from cache — saves AI quota">
              cached
            </span>
          )}
          {insight?.degraded && (
            <span
              className="rounded-md border border-amber-500/40 text-amber-500 px-1.5 py-0.5 text-[10px]"
              title={insight.reason ?? 'AI model unavailable — built-in rules used'}
            >
              offline rules
            </span>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => load(true)}
            aria-label={`Regenerate ${title}`}
            disabled={busy}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} aria-hidden />
          </Button>
        </div>
      </div>

      {busy && !insight ? (
        <div className="space-y-2 py-1">
          <div className="h-3.5 w-2/3 rounded bg-muted animate-pulse" />
          <div className="h-3.5 w-full rounded bg-muted animate-pulse" />
          <div className="h-3.5 w-5/6 rounded bg-muted animate-pulse" />
        </div>
      ) : failed && !insight ? (
        <div className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
          <AlertTriangle className="h-4 w-4 text-amber-500" aria-hidden /> AI suggestions unavailable right now.
          <Button variant="outline" size="sm" className="h-7 ml-2" onClick={() => load(true)}>Retry</Button>
        </div>
      ) : insight ? (
        <div className="min-w-0">
          <p className="text-[15px] font-semibold leading-snug break-words">{insight.headline}</p>
          <ul className="mt-2.5 space-y-1.5">
            {insight.points.map((p, i) => (
              <li key={i} className="flex items-start gap-2 text-sm leading-relaxed text-foreground/90">
                <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: `rgb(${accent})` }} aria-hidden />
                <span className="break-words">{p}</span>
              </li>
            ))}
          </ul>
          {insight.actions && insight.actions.length > 0 && (
            <ul className="mt-3 space-y-1.5 border-t pt-3">
              {insight.actions.map((a, i) => (
                <li key={i} className="flex items-start gap-2 text-sm leading-relaxed">
                  <CircleCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: `rgb(${accent})` }} aria-hidden />
                  <span className="break-words">{a}</span>
                </li>
              ))}
            </ul>
          )}
          {insight.watch && (
            <p className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[13px] leading-snug text-amber-600 dark:text-amber-400 break-words">
              <Eye className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden /> {insight.watch}
            </p>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Thinking…
        </div>
      )}
    </motion.section>
  )
}
