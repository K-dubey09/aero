'use client'

/**
 * @module dashboard-hero
 * Dashboard hero: the AQI gauge card (category badge, trend, data-source chip,
 * data-completeness transparency notes) plus the atmosphere-telemetry,
 * best-outdoor-window and mask-protocol cards. Pure presentation over the
 * AirQualityData payload — including the explicit grey No-Data state.
 */
import { motion } from 'framer-motion'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import AqiGauge from './aqi-gauge'
import { categoryFor, textOnCategory } from '@/lib/aqi'
import { fmtWind, istClock, timeAgo } from '@/lib/airq-client'
import type { AirQualityData } from '@/lib/airq-types'
import {
  Activity, Clock, Cigarette, Droplets, Flame, Gauge, Info, Minus,
  RadioTower, Satellite, ShieldCheck, Thermometer, TrendingDown, TrendingUp, Wind,
} from 'lucide-react'

function Chip({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border bg-background/40 px-2.5 py-1.5">
      <span className="text-primary/80">{icon}</span>
      <div className="leading-tight">
        <p className="text-[10px] text-muted-foreground uppercase tracking-wide">{label}</p>
        <p className="text-xs font-semibold mono">{value}</p>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ source chip */

function SourceChip({ source }: { source: NonNullable<AirQualityData['source']> }) {
  const Icon = source.kind === 'station' ? RadioTower : Satellite
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            className="mt-2 flex max-w-full items-center gap-1.5 rounded-md border bg-background/40 px-2 py-1 text-[10px] text-muted-foreground hover:text-foreground"
            aria-label={`Data source and scale details — ${source.label}`}
          >
            <Icon className="h-3 w-3 shrink-0 text-primary/80" aria-hidden />
            <span className="truncate">{source.label}</span>
            <Info className="h-3 w-3 shrink-0" aria-hidden />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-[320px]">
          <p className="text-xs font-semibold">Scale: {source.scale}</p>
          <ul className="mt-1.5 list-disc space-y-1 pl-3.5 text-[11px] leading-snug text-muted-foreground">
            {source.crossCheck?.map((line, i) => <li key={i}>{line}</li>)}
          </ul>
          {source.beyondIndex && (
            <p className="mt-1.5 text-[11px] leading-snug text-destructive">
              Raw readings exceed the official CPCB range — the index is shown capped at 500 (Severe).
            </p>
          )}
          {source.hourlySource && (
            <p className="mt-1.5 text-[11px] text-muted-foreground">Hourly chart &amp; forecast: {source.hourlySource}</p>
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/* ------------------------------------------------------------------ hero */

export function Hero({ data, now }: { data: AirQualityData; now: Date }) {
  const TrendIcon = data.trend.direction === 'worsening' ? TrendingUp : data.trend.direction === 'improving' ? TrendingDown : Minus
  const trendText = data.trend.direction === 'worsening'
    ? `Worsening (+${data.trend.deltaPct}% next hours)`
    : data.trend.direction === 'improving'
      ? `Improving (${data.trend.deltaPct}% next hours)`
      : 'Stable next hours'

  return (
    <motion.section
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45 }}
      className="grid gap-4 lg:grid-cols-[auto_1fr]"
    >
      {/* gauge card */}
      <div
        className="glass grid-bg rounded-2xl p-5 flex flex-col items-center justify-center relative overflow-hidden w-full min-w-0"
        style={{ ['--glow-rgb' as string]: data.category.glow }}
      >
        {/* ambient category glow — the hero breathes in the current AQI color
            (dynamic-first: the shell visually answers the data state) */}
        <div
          className="pointer-events-none absolute -top-20 left-1/2 -translate-x-1/2 h-64 w-[140%] rounded-full opacity-25 blur-2xl"
          style={{ background: `radial-gradient(closest-side, ${data.category.hex}, transparent)` }}
          aria-hidden
        />
        <div
          className="absolute inset-x-0 top-0 h-[3px]"
          style={{ background: `linear-gradient(to right, transparent, ${data.category.hex}, transparent)` }}
          aria-hidden
        />
        <div className="w-full max-w-[280px] min-w-0">
          <AqiGauge aqi={data.aqi} hex={data.category.hex} glow={data.category.glow} size={280} />
        </div>
        <div className="flex items-center gap-2 -mt-2">
          <Badge
            className="border-0"
            style={{ background: data.category.hex, color: textOnCategory(data.category.hex) }}
          >
            {data.category.label}
          </Badge>
          <span className="text-xs text-muted-foreground flex items-center gap-1">
            <TrendIcon className="h-3.5 w-3.5" aria-hidden /> {trendText}
          </span>
        </div>
        {data.source && (
          <SourceChip source={data.source} />
        )}
        {/* data-completeness transparency (v4.6 audit fix): a partial sub-index
            set or an old reading is announced here — never mistaken for
            full-spectrum safety */}
        {data.dataStatus === 'partial' && (
          <p className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-600 dark:text-amber-400" role="status">
            <span aria-hidden>⚠</span> Partial readings — {data.availablePollutants?.length ?? 0} of 7 pollutant sub-indices reported
            {data.missingPollutants?.length ? ` (missing: ${data.missingPollutants.join(', ')})` : ''}.
          </p>
        )}
        {data.dataStatus === 'stale' && (
          <p className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-600 dark:text-amber-400" role="status">
            <span aria-hidden>⚠</span> Reading is {data.dataAgeMinutes ?? '?'} minutes old — above the 90-minute freshness window.
          </p>
        )}
        {data.dataStatus === 'no-data' && (
          <p className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-[11px] font-medium text-muted-foreground" role="status">
            No pollutant readings for this place right now — the index is unknown, not clean.
          </p>
        )}
        <p className="mt-2 text-[11px] text-muted-foreground">
          {data.city.name}{data.city.region ? ` · ${data.city.region}` : ''} · {istClock(data.source?.observedAt) ? `reading ${istClock(data.source?.observedAt)} IST` : `reading ${data.localTime.slice(11, 16)} IST`} · fetched {timeAgo(data.updatedAt, now)}
        </p>
      </div>

      {/* right column */}
      <div className="flex flex-col gap-4">
        <div className="glass rounded-2xl p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <p className="text-sm font-semibold flex items-center gap-2">
              <Gauge className="h-4 w-4 text-primary" aria-hidden /> Atmosphere telemetry
            </p>
            <span className="text-[11px] text-muted-foreground mono">{data.localTime.slice(11, 16)} local</span>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <Chip icon={<Thermometer className="h-4 w-4" />} label="Temp" value={data.weather.temperature != null ? `${Math.round(data.weather.temperature)}°C` : '–'} />
            <Chip icon={<Droplets className="h-4 w-4" />} label="Humidity" value={data.weather.humidity != null ? `${data.weather.humidity}%` : '–'} />
            <Chip icon={<Wind className="h-4 w-4" />} label="Wind" value={data.weather.windSpeed != null ? `${data.weather.windSpeed.toFixed(1)} km/h ${fmtWind(data.weather.windDirection)}` : '–'} />
            <Chip icon={<Activity className="h-4 w-4" />} label="Dispersal" value={`${data.analysis.dispersion.score}/100 · ${data.analysis.dispersion.label}`} />
            <Chip icon={<Flame className="h-4 w-4" />} label="Dominant" value={data.dominant?.name ?? '–'} />
            <Chip icon={<Cigarette className="h-4 w-4" />} label="PM2.5 equivalent" value={data.analysis.cigarettes != null ? `${data.analysis.cigarettes} cig/day` : '–'} />
          </div>
          <p className="mt-3 text-xs leading-relaxed text-muted-foreground flex items-start gap-1.5">
            <Wind className="h-3.5 w-3.5 mt-0.5 shrink-0 text-primary/70" aria-hidden />
            {data.analysis.dispersion.note}
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Card className="glass">
            <CardContent className="p-4">
              <p className="text-sm font-semibold flex items-center gap-2 mb-1.5">
                <Clock className="h-4 w-4 text-primary" aria-hidden /> Best window outdoors
              </p>
              {data.bestWindow ? (
                <>
                  <p className="text-lg font-semibold mono">{data.bestWindow.pretty}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Window AQI ≈ {data.bestWindow.aqi} ({categoryFor(data.bestWindow.aqi).label})
                  </p>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">Not enough forecast data — check back later.</p>
              )}
            </CardContent>
          </Card>
          <Card className="glass">
            <CardContent className="p-4">
              <p className="text-sm font-semibold flex items-center gap-2 mb-1.5">
                <ShieldCheck className="h-4 w-4 text-primary" aria-hidden /> Mask protocol
              </p>
              <p className="text-sm leading-relaxed">{(data.aqi == null
                ? 'No readings right now — mask guidance is unavailable until the data returns.'
                : data.aqi >= 301 ? 'N95 masks are mandatory outdoors for everyone.' : data.aqi >= 201 ? 'N95/FFP2 masks outdoors — especially for children and seniors.' : data.aqi >= 101 ? 'A surgical mask helps near traffic; not strictly required.' : 'No mask needed today.')}</p>
            </CardContent>
          </Card>
        </div>
      </div>
    </motion.section>
  )
}
