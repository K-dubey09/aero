'use client'


import { useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import AqiGauge from './aqi-gauge'
import BriefCard, { type BriefingInput } from './brief-card'
import { indoorEstimate, ACTIVITY_META, type ActivityKey } from '@/lib/analytics'
import { categoryFor, categoryForNullable, textOnCategory } from '@/lib/aqi'
import { fmtWind, istClock, timeAgo, useNow } from '@/lib/airq-client'
import type { AirQualityData, MemberProfile } from '@/lib/airq-types'
import { assessFamily } from '@/lib/health'
import {
  Activity, ArrowRight,
  Clock, Cigarette, Droplets, Flame, Gauge, HeartPulse, Home, Info, Minus,
  RadioTower, Satellite, ShieldCheck, Thermometer, TrendingDown, TrendingUp, UserRound, Users, Wind,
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

function Hero({ data, now }: { data: AirQualityData; now: Date }) {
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
          <p className="mt-1 text-[11px] font-medium text-amber-600 dark:text-amber-400" role="status">
            Partial readings — {data.availablePollutants?.length ?? 0} of 7 pollutant sub-indices reported
            {data.missingPollutants?.length ? ` (missing: ${data.missingPollutants.join(', ')})` : ''}.
          </p>
        )}
        {data.dataStatus === 'stale' && (
          <p className="mt-1 text-[11px] font-medium text-amber-600 dark:text-amber-400" role="status">
            Reading is {data.dataAgeMinutes ?? '?'} minutes old — above the 90-minute freshness window.
          </p>
        )}
        {data.dataStatus === 'no-data' && (
          <p className="mt-1 text-[11px] font-medium text-muted-foreground" role="status">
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

/* ------------------------------------------------------------------ pollutant grid */

function PollutantGrid({ data }: { data: AirQualityData }) {
  return (
    <motion.section
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, delay: 0.08 }}
      className="glass rounded-2xl p-5"
      aria-label="Pollutant levels"
    >
      <p className="text-sm font-semibold mb-3">Live pollutant telemetry</p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7">
        {data.pollutants.map((p) => {
          const cat = p.subIndex != null ? categoryFor(p.subIndex) : null
          const overWho = p.who != null && p.value != null && p.value > p.who
          return (
            <TooltipProvider key={p.key} delayDuration={200}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <div className="rounded-lg border bg-background/40 p-3" title={p.full}>
                    <div className="flex items-baseline justify-between gap-1">
                      <span className="text-xs font-medium text-muted-foreground">{p.name}</span>
                      <span className="text-[9px] text-muted-foreground/70">{p.unit}</span>
                    </div>
                    <p className="mt-1 text-xl font-semibold leading-none mono">{p.value == null ? '–' : p.key === 'co' ? p.value.toFixed(1) : Math.round(p.value)}</p>
                    {cat && p.subIndex != null && (
                      <div className="mt-2">
                        <Progress value={Math.min(100, p.subIndex / 5)} className="h-1" style={{ ['--glow-rgb' as string]: cat.glow }} aria-hidden />
                        <p className="mt-1 text-[10px] text-muted-foreground mono">
                          sub-AQI {p.subIndex}
                          {overWho && <span className="ml-1 text-destructive">· {p.who && p.value != null ? `${(p.value / p.who).toFixed(1)}× WHO` : ''}</span>}
                        </p>
                      </div>
                    )}
                  </div>
                </TooltipTrigger>
                <TooltipContent className="max-w-[200px] text-xs">
                  {p.full}{p.who ? ` — WHO guideline ${p.who} ${p.unit}` : ' — no WHO guideline'}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )
        })}
      </div>
    </motion.section>
  )
}

/* ------------------------------------------------------------------ WHO + indoor + family banner */

function ReportCards({ data, members, user, onOpenSignIn }: { data: AirQualityData; members: MemberProfile[]; user: boolean; onOpenSignIn: () => void }) {
  const [windowsClosed, setWindowsClosed] = useState(true)
  const [purifier, setPurifier] = useState(false)
  const [exhaust, setExhaust] = useState(false)
  const now = useNow()

  const pm25Reading = data.pollutants.find((p) => p.key === 'pm25')?.value ?? null
  const indoor = useMemo(
    () => indoorEstimate(pm25Reading, { windowsClosed, purifier, exhaust }),
    [pm25Reading, windowsClosed, purifier, exhaust],
  )

  const worstWho = useMemo(
    () => data.analysis.who.filter((w) => w.ratio != null).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0))[0] ?? null,
    [data.analysis.who],
  )

  const assessment = useMemo(() => {
    if (!members.length) return null
    return assessFamily(members, data.aqi, data.bestWindow?.pretty ?? null, {
      worsening: data.trend.direction === 'worsening',
      pm25: pm25Reading,
    })
  }, [members, data.aqi, data.bestWindow, data.trend.direction, pm25Reading])

  const outdoorPct = pm25Reading != null && worstWho?.who ? Math.round((pm25Reading / worstWho.who) * 100) : null

  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, delay: 0.14 }}
      className="grid gap-4 lg:grid-cols-3"
    >
      {/* WHO */}
      <div className="glass rounded-2xl p-5">
        <p className="text-sm font-semibold flex items-center gap-2 mb-1">
          <HeartPulse className="h-4 w-4 text-primary" aria-hidden /> WHO guideline check
        </p>
        <p className="text-[11px] text-muted-foreground mb-3">World Health Organization 2021 limits</p>
        {worstWho && worstWho.ratio != null ? (
          <>
            <p className="text-3xl font-bold mono" style={{ color: worstWho.ratio > 1 ? '#ef4444' : '#22c55e' }}>
              {worstWho.ratio >= 1 ? `${worstWho.ratio.toFixed(1)}×` : `${Math.round(worstWho.ratio * 100)}%`}
              <span className="text-xs font-normal text-muted-foreground ml-2">of WHO limit</span>
            </p>
            <p className="text-sm mt-1 text-foreground/90">
              {worstWho.name} at {worstWho.value != null ? Math.round(worstWho.value) : '–'} {worstWho.unit} — WHO daily guideline is {worstWho.who} {worstWho.unit}.
              {outdoorPct != null && outdoorPct > 100 && ' Every breath right now exceeds the safe daily dose.'}
            </p>
            <div className="mt-3 space-y-1.5">
              {data.analysis.who.filter((w) => w.value != null).slice(0, 4).map((w) => (
                <div key={w.key} className="flex items-center gap-2">
                  <span className="text-[11px] w-12 text-muted-foreground mono">{w.name}</span>
                  <div className="flex-1 h-1.5 rounded-full bg-muted overflow-hidden">
                    <div
                      className="h-full rounded-full"
                      style={{ width: `${Math.min(100, (w.ratio ?? 0) * 100)}%`, background: (w.ratio ?? 0) > 1 ? '#ef4444' : '#22c55e' }}
                      aria-hidden
                    />
                  </div>
                  <span className="text-[10px] text-muted-foreground mono w-10 text-right">
                    {w.ratio != null ? `${w.ratio.toFixed(1)}×` : '–'}
                  </span>
                </div>
              ))}
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Readings unavailable for comparison right now.</p>
        )}
      </div>

      {/* indoor estimator */}
      <div className="glass rounded-2xl p-5">
        <p className="text-sm font-semibold flex items-center gap-2 mb-1">
          <Home className="h-4 w-4 text-primary" aria-hidden /> Indoor air simulator
        </p>
        <p className="text-[11px] text-muted-foreground mb-3">Estimate the air inside your home</p>
        {indoor ? (
          <>
            <div className="flex items-end gap-3 mb-3">
              <p className="text-4xl font-bold mono leading-none" style={{ color: indoor.category.hex }}>{indoor.aqi}</p>
              <div className="pb-1">
                <p className="text-xs font-semibold" style={{ color: indoor.category.hex }}>{indoor.category.label}</p>
                <p className="text-[11px] text-muted-foreground">est. indoor PM2.5 {indoor.pm25} µg/m³</p>
              </div>
              <span className="ml-auto rounded-md bg-primary px-2 py-1 text-xs font-semibold text-primary-foreground mono">
                −{indoor.reductionPct}%
              </span>
            </div>
            <div className="space-y-2">
              <label className="flex items-center justify-between text-sm">
                <span className="text-foreground/90">Windows closed</span>
                <Switch checked={windowsClosed} onCheckedChange={setWindowsClosed} aria-label="Toggle windows closed" />
              </label>
              <label className="flex items-center justify-between text-sm">
                <span className="text-foreground/90">HEPA purifier on</span>
                <Switch checked={purifier} onCheckedChange={setPurifier} aria-label="Toggle purifier" />
              </label>
              <label className="flex items-center justify-between text-sm">
                <span className="text-foreground/90">Kitchen exhaust</span>
                <Switch checked={exhaust} onCheckedChange={setExhaust} aria-label="Toggle exhaust" />
              </label>
            </div>
            <p className="mt-2.5 text-[11px] leading-snug text-muted-foreground">{indoor.note}</p>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">No PM2.5 reading to simulate from.</p>
        )}
      </div>

      {/* family banner */}
      <div className="glass rounded-2xl p-5 relative overflow-hidden">
        <p className="text-sm font-semibold flex items-center gap-2 mb-1">
          <Users className="h-4 w-4 text-primary" aria-hidden /> Family shield
        </p>
        <p className="text-[11px] text-muted-foreground mb-3">
          {members.length
            ? `${members.length} member${members.length > 1 ? 's' : ''} protected`
            : user
              ? 'Add your family to unlock personal guidance'
              : 'Private per account — sign in to protect your family'}
        </p>
        {assessment ? (
          <>
            <p className="text-sm leading-relaxed mb-3">{assessment.banner}</p>
            <div className="space-y-1.5 max-h-[150px] overflow-y-auto scroll-slim pr-1">
              {assessment.members.map((g) => (
                <div key={g.memberId} className="flex items-center gap-2 text-sm">
                  <span className="w-16 text-xs truncate">{g.name}</span>
                  <div className="flex-1 h-1.5 rounded-full bg-muted overflow-hidden" aria-hidden>
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${g.radar}%`,
                        background: g.riskLevel === 'very_high' || g.riskLevel === 'high' ? '#ef4444' : g.riskLevel === 'moderate' ? '#f59e0b' : '#22c55e',
                      }}
                    />
                  </div>
                  <span className="text-[10px] text-muted-foreground w-14 text-right">{g.riskLabel}</span>
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-muted-foreground">Full risk radar & tips in the Health tab <ArrowRight className="inline h-3 w-3" aria-hidden /></p>
          </>
        ) : (
          <div>
            <p className="text-sm text-muted-foreground leading-relaxed">
              {user
                ? 'AeroGuard tailors mask, ventilation and activity guidance per member — age, conditions and daily outdoor hours.'
                : 'Family members and their health details stay encrypted and visible only to your account. Sign in to add members and unlock personalised, per-person guidance.'}
            </p>
            {!user && (
              <Button size="sm" variant="outline" onClick={onOpenSignIn} className="mt-3 gap-1.5">
                <UserRound className="h-4 w-4" aria-hidden /> Sign in
              </Button>
            )}
          </div>
        )}
        <p className="mt-2 text-[10px] text-muted-foreground/70">Assessed {now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} · guidance is informational, not medical advice</p>
      </div>
    </motion.div>
  )
}

/* ------------------------------------------------------------------ 24h strip + activities */

function DayStrip({ data }: { data: AirQualityData }) {
  const next24 = data.hourly.slice(data.nowIndex, data.nowIndex + 25)
  return (
    <motion.section
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, delay: 0.2 }}
      className="glass rounded-2xl p-5"
      aria-label="Next 24 hours colour strip"
    >
      <div className="flex items-center justify-between gap-2 mb-3">
        <p className="text-sm font-semibold">Next 24 hours at a glance</p>
        <p className="text-[11px] text-muted-foreground">every cell = 1 hour · colour = AQI category</p>
      </div>
      <div className="flex gap-[3px] overflow-x-auto pb-1 scroll-slim" tabIndex={0} role="group" aria-label="Next 24 hours, one hour per cell — horizontally scrollable">
        {next24.map((h, i) => {
          const cat = categoryForNullable(h.aqi)
          return (
            <TooltipProvider key={h.time} delayDuration={150}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <div
                    className="h-11 w-full min-w-[14px] rounded-md relative"
                    style={{ background: cat.hex, opacity: 0.9 }}
                  >
                    <span className="sr-only">{`${h.time.slice(11, 16)} AQI ${h.aqi} (${cat.label})`}</span>
                    {i === 0 && <span className="absolute inset-x-0 -top-1 mx-auto h-1.5 w-1.5 rounded-full bg-foreground breathe" aria-hidden />}
                  </div>
                </TooltipTrigger>
                <TooltipContent className="text-xs">
                  <p className="font-medium mono">{i === 0 ? 'Now' : h.time.slice(11, 16)}</p>
                  <p>AQI {h.aqi} · {cat.label}</p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )
        })}
      </div>

      {/* activity verdicts */}
      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {data.analysis.activities.map((a) => {
          const meta = ACTIVITY_META[a.key as ActivityKey]
          const verdictText = a.verdict === 'good' ? 'text-emerald-600 dark:text-emerald-400' : a.verdict === 'ok' ? 'text-amber-600 dark:text-amber-400' : 'text-red-600 dark:text-red-400'
          const color = a.verdict === 'good' ? '#22c55e' : a.verdict === 'ok' ? '#f59e0b' : '#ef4444'
          return (
            <div key={a.key} className="rounded-lg border bg-background/40 p-2.5">
              <div className="flex items-center justify-between gap-1">
                <p className="text-xs font-medium truncate">{meta.label}</p>
                <span className="h-2 w-2 rounded-full shrink-0" style={{ background: color }} aria-hidden />
              </div>
              <p className={`text-[11px] font-semibold mt-1 mono ${verdictText}`}>{a.verdictLabel}</p>
              {a.bestStart && (
                <p className="text-[10px] text-muted-foreground mt-0.5">
                  best {a.bestDay} {a.bestStart}–{a.bestEnd}
                </p>
              )}
            </div>
          )
        })}
      </div>
    </motion.section>
  )
}

/* ------------------------------------------------------------------ dashboard */

interface Props {
  data: AirQualityData
  members: MemberProfile[]
  briefingInput: BriefingInput | null
  onOpenChat: () => void
  onOpenSignIn: () => void
  signedIn: boolean
}

export default function Dashboard({ data, members, briefingInput, onOpenSignIn, signedIn }: Props) {
  return (
    <div className="flex flex-col gap-4">
      <Hero data={data} now={useNow()} />
      <PollutantGrid data={data} />
      <ReportCards data={data} members={members} user={signedIn} onOpenSignIn={onOpenSignIn} />
      <DayStrip data={data} />
      <div className="grid gap-4 lg:grid-cols-2">
        <BriefCard input={briefingInput} compact />
        {/* weekly quick look */}
        <div className="glass rounded-2xl p-5">
          <p className="text-sm font-semibold mb-1 flex items-center gap-2">
            <TrendingDown className="h-4 w-4 text-primary" aria-hidden /> This week&apos;s rhythm
          </p>
          <p className="text-[11px] text-muted-foreground mb-3">7-day hourly averages at your location</p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[
              { label: 'Morning peak', value: data.analysis.weekly.morningPeak, hint: '06–10h' },
              { label: 'Evening peak', value: data.analysis.weekly.eveningPeak, hint: '18–23h' },
              { label: 'Afternoon low', value: data.analysis.weekly.afternoonAvg, hint: '12–16h' },
              { label: 'Night avg', value: data.analysis.weekly.nightAvg, hint: '00–05h' },
            ].map((s) => {
              const cat = s.value != null ? categoryFor(s.value) : null
              return (
                <div key={s.label} className="rounded-lg border bg-background/40 p-2.5 text-center">
                  <p className="text-[10px] text-muted-foreground">{s.label}</p>
                  <p className="text-xl font-semibold mono mt-0.5" style={{ color: cat?.hex }}>{s.value ?? '–'}</p>
                  <p className="text-[10px] text-muted-foreground">{s.hint}</p>
                </div>
              )
            })}
          </div>
          <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{data.analysis.weekly.peakNote}</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Typical cleanest hour: <span className="text-foreground mono">{String(data.analysis.weekly.bestHour?.hour ?? 0).padStart(2, '0')}:00 (AQI ≈ {data.analysis.weekly.bestHour?.aqi ?? '–'})</span>
            {' · '}worst: <span className="text-foreground mono">{String(data.analysis.weekly.worstHour?.hour ?? 0).padStart(2, '0')}:00 (AQI ≈ {data.analysis.weekly.worstHour?.aqi ?? '–'})</span>
          </p>
        </div>
      </div>
    </div>
  )
}
