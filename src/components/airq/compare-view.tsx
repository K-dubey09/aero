'use client'

import { useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { CITIES, rankFor, categoryForNullable } from '@/lib/aqi'
import { istClock } from '@/lib/airq-client'
import type { AirQualityData, CompareSnapshot } from '@/lib/airq-types'
import { apiGet } from '@/lib/api/client'
import { endpoints } from '@/lib/api/endpoints'
import AiInsightCard from './ai-insight-card'
import { AlertTriangle, ArrowDown, ArrowUp, Crown, RefreshCw, Swords, Trophy } from 'lucide-react'

export default function CompareView({ data }: { data: AirQualityData }) {
  const [snap, setSnap] = useState<CompareSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      // the user's exact point travels with the request so the server can
      // rank it against the SAME snapshot the list comes from (path built in
      // endpoints.ts — single-point API layer)
      const json = await apiGet<CompareSnapshot & { error?: string }>(
        endpoints.compare({ userLat: data.city.lat, userLon: data.city.lon }),
      )
      if (json.error) throw new Error(json.error)
      setSnap(json as CompareSnapshot)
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.city.lat, data.city.lon])

  const rows = snap?.cities ?? null

  const sorted = useMemo(() => {
    // cities with NO valid readings sort last (never mistaken for the cleanest)
    const list = (rows ?? []).slice().sort((a, b) => (b.aqi ?? -1) - (a.aqi ?? -1))
    return filter.trim()
      ? list.filter((r) => `${r.name} ${r.region}`.toLowerCase().includes(filter.trim().toLowerCase()))
      : list
  }, [rows, filter])

  // ranked cities (valid readings only) — the basis for superlatives and bars
  const ranked = useMemo(() => sorted.filter((r) => r.aqi != null), [sorted])

  const myRow = rows?.find((r) => r.id === data.city.id && !data.city.isCustom) ?? null
  const myCityRow = rows?.find((r) => r.id === (snap?.you?.cityId ?? data.city.id)) ?? null
  // ONE value for "your AQI": the server's snapshot reading — the very same
  // cached payload the dashboard gauge shows — with the dashboard value as a
  // graceful fallback while the snapshot loads or if it fails. The rank
  // fallback must NOT fire while the snapshot rows are still loading:
  // rankFor() over an empty list yields a false "#1 of undefined" (observed
  // live on a cold serverless in the v4.8.1 audit) — a real claim about air
  // quality must never be a loading artefact. No rows → no rank.
  const myAqi = snap?.you ? snap.you.aqi : data.aqi
  const myRank = snap?.you ? snap.you.rank : rows ? rankFor(myAqi, rows) : null
  const maxAqi = Math.max(1, ...ranked.map((r) => r.aqi ?? 0))
  const cleanest = ranked.length ? ranked[ranked.length - 1] : null
  const dirtiest = ranked.length ? ranked[0] : null
  const snapshotClock = istClock(snap?.observedAt)
  const snapshotSub =
    'Official CPCB ground monitors where available · CAMS model estimates elsewhere' +
    (snapshotClock ? ` · snapshot ${snapshotClock} IST` : '')

  // AI compare insight — re-memoised only when the ranking meaningfully changes
  const compareBody = useMemo(() => {
    if (!rows || !rows.length) return null
    return {
      location: `${data.city.name}${data.city.region ? `, ${data.city.region}` : ''}`,
      aqi: myAqi,
      category: data.category.label,
      trend: `${data.trend.direction} (${data.trend.deltaPct}% vs past 6h)${snapshotClock ? ` · snapshot ${snapshotClock} IST` : ''}`,
      compare: {
        rank: myRank ?? undefined,
        total: rows.length,
        myAqi: myAqi ?? undefined,
        dirtiest: dirtiest && dirtiest.id !== data.city.id ? { name: dirtiest.name, aqi: dirtiest.aqi as number } : undefined,
        cleanest: cleanest ? { name: cleanest.name, aqi: cleanest.aqi as number } : undefined,
      },
    }
  }, [rows, data.city.id, data.city.name, data.city.region, data.category.label, data.trend, myRank, myAqi, dirtiest, cleanest, snapshotClock])

  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="flex flex-col gap-4 min-w-0"
    >
      {/* summary cards */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="glass rounded-2xl p-4 min-w-0">
          <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Crown className="h-3.5 w-3.5 text-amber-400" aria-hidden /> Most polluted right now</p>
          {dirtiest ? (
            <p className="mt-1.5 text-base sm:text-lg font-semibold flex items-baseline gap-2 min-w-0">
              <span className="truncate">{dirtiest.name}</span>
              <span className="mono text-destructive shrink-0">{dirtiest.aqi}</span>
            </p>
          ) : <Skeleton className="mt-2 h-6 w-32" />}
        </div>
        <div className="glass rounded-2xl p-4 min-w-0">
          <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Trophy className="h-3.5 w-3.5 text-primary" aria-hidden /> Cleanest right now</p>
          {cleanest ? (
            <p className="mt-1.5 text-base sm:text-lg font-semibold flex items-baseline gap-2 min-w-0">
              <span className="truncate">{cleanest.name}</span>
              <span className="mono text-primary shrink-0">{cleanest.aqi}</span>
            </p>
          ) : <Skeleton className="mt-2 h-6 w-32" />}
        </div>
        <div className="glass rounded-2xl p-4 min-w-0">
          <p className="text-xs text-muted-foreground flex items-center gap-1.5"><Swords className="h-3.5 w-3.5 text-primary" aria-hidden /> Your location vs network</p>
          <p className="mt-1.5 text-base sm:text-lg font-semibold truncate">
            {myRank ? `#${myRank} of ${rows?.length ?? CITIES.length}` : myAqi == null ? 'No reading' : 'Pinpoint reading'}{' '}
            <span className="mono" style={{ color: categoryForNullable(myAqi).hex }}>{myAqi ?? '–'}</span>
          </p>
          {myAqi != null && snapshotClock && (
            <p className="text-[11px] text-muted-foreground mt-0.5">Your reading: {snapshotClock} IST · {snap?.you?.source === 'cpcb-ground' ? 'CPCB monitor' : 'model estimate'}</p>
          )}
          {myCityRow && myCityRow.id !== data.city.id && myCityRow.aqi != null && myAqi != null && myCityRow.aqi !== myAqi && (
            <p className="text-[11px] text-muted-foreground mt-0.5">
              City network ({myCityRow.name}) reads {myCityRow.aqi} from {myCityRow.aqiSource === 'cpcb-ground' ? 'official monitors' : 'model estimates'} — yours is {snap?.you?.source === 'cpcb-ground' ? 'a nearby monitor' : 'a hyperlocal grid estimate'}
            </p>
          )}
          {myRow && myRow.aqi != null && myAqi != null && (
            <p className="text-[11px] text-muted-foreground mt-0.5">
              {myRow.aqi === myAqi ? 'Matches the city network reading' : `City network reads ${myRow.aqi} — yours is a hyperlocal reading`}
            </p>
          )}
        </div>
      </div>

      {/* AI verdict on the ranking */}
      <AiInsightCard
        mode="compare"
        title="What your rank means today"
        subtitle="AERO · cached ranking analysis"
        body={compareBody}
        accent="56 189 248"
      />

      {/* ranking */}
      <div className="glass rounded-2xl p-4 sm:p-5 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="min-w-0">
            <p className="text-sm font-semibold">City ranking — CPCB National AQI across {CITIES.length} cities</p>
            <p className="text-[11px] text-muted-foreground mt-0.5">{snapshotSub}</p>
          </div>
          <div className="flex items-center gap-2">
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter cities…"
              className="h-8 w-[130px] sm:w-[200px]"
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
        ) : error ? (
          /* a failed grid is NOT an empty filter result — say so and offer the retry */
          <p className="text-sm text-muted-foreground p-3">
            The live grid is unavailable right now (your reading above still works — it is served
            from the backend&apos;s pre-calculated snapshots). Tap the refresh icon to try again.
          </p>
        ) : (
          /* native scroll — lighter and fully predictable on mobile browsers */
          <div className="max-h-[540px] overflow-y-auto scroll-slim -mr-2 pr-1" role="list" aria-label="City AQI ranking">
            <div className="space-y-1">
              {sorted.map((r, idx) => {
                const isMine = !data.city.isCustom && r.id === data.city.id
                const delta = isMine || r.aqi == null || myAqi == null ? null : r.aqi - myAqi
                const sourceTitle = r.aqiSource === 'cpcb-ground'
                  ? 'Official CPCB ground monitor value'
                  : r.aqiSource === 'model'
                    ? 'CAMS model estimate for this city (no official monitor value available right now)'
                    : undefined
                return (
                  <div
                    key={r.id}
                    role="listitem"
                    className={`flex items-center gap-2 sm:gap-3 rounded-lg px-2 sm:px-3 py-2 transition-colors min-w-0 ${isMine ? 'bg-secondary border border-primary/30' : 'hover:bg-accent/50 border border-transparent'}`}
                  >
                    <span className="w-6 shrink-0 text-right text-xs text-muted-foreground mono">{idx + 1}</span>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium truncate leading-tight">
                        {r.name}
                        {isMine && <span className="ml-1.5 rounded bg-primary px-1 text-[10px] font-semibold text-primary-foreground">YOU</span>}
                      </p>
                      <p className="text-[10px] text-muted-foreground truncate leading-tight">{r.region}</p>
                    </div>
                    <div className="hidden sm:block sm:flex-1 h-2 rounded-full bg-muted overflow-hidden" aria-hidden>
                      <div
                        className="h-full rounded-full transition-all duration-700"
                        style={{ width: r.aqi != null ? `${Math.max(3, (r.aqi / maxAqi) * 100)}%` : '0%', background: r.category.hex }}
                      />
                    </div>
                    <div className="h-2 w-12 rounded-full bg-muted overflow-hidden sm:hidden" aria-hidden>
                      <div
                        className="h-full rounded-full"
                        style={{ width: r.aqi != null ? `${Math.max(10, (r.aqi / maxAqi) * 100)}%` : '0%', background: r.category.hex }}
                      />
                    </div>
                    <span className="w-9 shrink-0 text-right text-sm font-semibold mono" style={{ color: r.category.hex }} title={sourceTitle}>
                      {r.aqi ?? '–'}
                      {r.aqiSource === 'model' && r.aqi != null && <span className="text-[9px] align-super">≈</span>}
                    </span>
                    <Badge variant="outline" className="hidden sm:inline-flex w-[92px] justify-center text-[10px] border-0 text-white shrink-0" style={{ background: r.category.hex }}>
                      {r.category.label}
                    </Badge>
                    {!isMine && (
                      <span className="hidden md:flex w-16 shrink-0 items-center justify-end gap-1 text-[11px] mono text-muted-foreground">
                        {delta != null && delta > 0 ? <ArrowUp className="h-3 w-3 text-destructive" aria-hidden /> : delta != null && delta < 0 ? <ArrowDown className="h-3 w-3 text-primary" aria-hidden /> : null}
                        {delta != null ? (delta !== 0 ? `${Math.abs(delta)}` : '—') : 'n/a'}
                      </span>
                    )}
                  </div>
                )
              })}
              {sorted.length === 0 && <p className="text-sm text-muted-foreground p-3">No cities match “{filter}”.</p>}
            </div>
          </div>
        )}
        <p className="mt-3 text-[11px] text-muted-foreground leading-snug">
          Δ column compares each city with your current reading ({myAqi ?? 'no data'}) from the same snapshot. Higher = dirtier air than yours. <span className="align-super">≈</span> marks model estimates; all other values are official CPCB ground monitors.
        </p>
      </div>
    </motion.div>
  )
}
