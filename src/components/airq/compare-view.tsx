'use client'

import { useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { CITIES } from '@/lib/aqi'
import type { AirQualityData, CompareRow } from '@/lib/airq-types'
import { AlertTriangle, ArrowDown, ArrowUp, Crown, RefreshCw, Swords, Trophy } from 'lucide-react'

export default function CompareView({ data }: { data: AirQualityData }) {
  const [rows, setRows] = useState<CompareRow[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch('/api/compare')
      const json = await res.json()
      if (!res.ok || json.error) throw new Error(json.error ?? 'Failed to load comparison')
      setRows(json.cities as CompareRow[])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load comparison')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    const t = setInterval(load, 10 * 60 * 1000)
    return () => clearInterval(t)
  }, [])

  const sorted = useMemo(() => {
    const list = (rows ?? []).slice().sort((a, b) => b.aqi - a.aqi)
    return filter.trim()
      ? list.filter((r) => `${r.name} ${r.region}`.toLowerCase().includes(filter.trim().toLowerCase()))
      : list
  }, [rows, filter])

  const myRow = rows?.find((r) => r.id === data.city.id && !data.city.isCustom)
  const myAqi = data.aqi
  const maxAqi = Math.max(1, ...(rows ?? []).map((r) => r.aqi))
  const cleanest = sorted.length ? sorted[sorted.length - 1] : null
  const dirtiest = sorted.length ? sorted[0] : null
  const myRank = rows ? [...rows].sort((a, b) => b.aqi - a.aqi).findIndex((r) => r.id === data.city.id) + 1 : 0

  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="flex flex-col gap-4"
    >
      {/* summary cards */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="glass rounded-2xl p-4">
          <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Crown className="h-3.5 w-3.5 text-amber-400" aria-hidden /> Most polluted right now</p>
          {dirtiest ? (
            <p className="mt-1.5 text-lg font-semibold">
              {dirtiest.name} <span className="mono text-destructive">{dirtiest.aqi}</span>
              <span className="ml-1.5 text-xs text-muted-foreground">{dirtiest.category.label}</span>
            </p>
          ) : <Skeleton className="mt-2 h-6 w-32" />}
        </div>
        <div className="glass rounded-2xl p-4">
          <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Trophy className="h-3.5 w-3.5 text-primary" aria-hidden /> Cleanest right now</p>
          {cleanest ? (
            <p className="mt-1.5 text-lg font-semibold">
              {cleanest.name} <span className="mono text-primary">{cleanest.aqi}</span>
              <span className="ml-1.5 text-xs text-muted-foreground">{cleanest.category.label}</span>
            </p>
          ) : <Skeleton className="mt-2 h-6 w-32" />}
        </div>
        <div className="glass rounded-2xl p-4">
          <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Swords className="h-3.5 w-3.5 text-primary" aria-hidden /> Your location vs network</p>
          <p className="mt-1.5 text-lg font-semibold">
            {myRank ? `#${myRank} of ${rows?.length}` : 'Pinpoint reading'} <span className="mono" style={{ color: data.category.hex }}>{myAqi}</span>
          </p>
          {myRow && (
            <p className="text-[11px] text-muted-foreground mt-0.5">
              {myRow.aqi === myAqi ? 'Matches the city network reading' : `City network reads ${myRow.aqi} — yours is a hyperlocal grid estimate`}
            </p>
          )}
        </div>
      </div>

      {/* ranking */}
      <div className="glass rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div>
            <p className="text-sm font-semibold">City ranking — live CPCB AQI across {CITIES.length} cities</p>
            <p className="text-[11px] text-muted-foreground mt-0.5">One upstream sweep, refreshed every 10 minutes</p>
          </div>
          <div className="flex items-center gap-2">
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter cities…"
              className="h-8 w-[150px] sm:w-[200px]"
              aria-label="Filter cities"
            />
            <button onClick={load} className="text-muted-foreground hover:text-foreground" aria-label="Refresh comparison">
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
            </button>
          </div>
        </div>

        {error && (
          <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            <AlertTriangle className="h-4 w-4" aria-hidden /> {error}
          </div>
        )}

        {loading && !rows ? (
          <div className="space-y-2">
            {Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-9 w-full" />)}
          </div>
        ) : (
          <ScrollArea className="max-h-[520px]" data-scroll-slim>
            <div className="space-y-1 pr-2">
              {sorted.map((r, idx) => {
                const isMine = !data.city.isCustom && r.id === data.city.id
                const delta = isMine ? 0 : r.aqi - myAqi
                return (
                  <div
                    key={r.id}
                    className={`flex items-center gap-3 rounded-lg px-3 py-2 transition-colors ${isMine ? 'bg-primary/10 border border-primary/30' : 'hover:bg-accent/50 border border-transparent'}`}
                  >
                    <span className="w-7 text-right text-xs text-muted-foreground mono">{idx + 1}</span>
                    <div className="w-[130px] sm:w-[170px] shrink-0">
                      <p className="text-sm font-medium truncate">
                        {r.name}
                        {isMine && <span className="ml-1.5 text-[10px] text-primary font-semibold">YOU</span>}
                      </p>
                      <p className="text-[10px] text-muted-foreground truncate">{r.region}</p>
                    </div>
                    <div className="flex-1 h-2 rounded-full bg-muted overflow-hidden" aria-hidden>
                      <div
                        className="h-full rounded-full transition-all duration-700"
                        style={{ width: `${Math.max(3, (r.aqi / maxAqi) * 100)}%`, background: r.category.hex }}
                      />
                    </div>
                    <span className="w-10 text-right text-sm font-semibold mono" style={{ color: r.category.hex }}>{r.aqi}</span>
                    <Badge variant="outline" className="hidden sm:inline-flex w-[92px] justify-center text-[10px] border-0 text-white" style={{ background: r.category.hex }}>
                      {r.category.label}
                    </Badge>
                    {!isMine && (
                      <span className="hidden sm:flex w-16 items-center justify-end gap-1 text-[11px] mono text-muted-foreground">
                        {delta > 0 ? <ArrowUp className="h-3 w-3 text-destructive" aria-hidden /> : delta < 0 ? <ArrowDown className="h-3 w-3 text-primary" aria-hidden /> : null}
                        {delta !== 0 ? `${Math.abs(delta)}` : '—'}
                      </span>
                    )}
                  </div>
                )
              })}
              {sorted.length === 0 && <p className="text-sm text-muted-foreground p-3">No cities match “{filter}”.</p>}
            </div>
          </ScrollArea>
        )}
        <p className="mt-3 text-[11px] text-muted-foreground leading-snug">
          Δ column compares each city with your current location&apos;s AQI ({myAqi}). Higher = dirtier air than yours.
        </p>
      </div>
    </motion.div>
  )
}
