'use client'

/**
 * @module dashboard-reports
 * Pollutant telemetry grid (per-pollutant sub-AQI + WHO exceedance) and the
 * three report cards: WHO guideline check, indoor-air simulator and the
 * encrypted per-account family shield banner. Pure presentation over the
 * AirQualityData payload and the signed-in member list.
 */
import { useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { indoorEstimate } from '@/lib/analytics'
import { categoryFor } from '@/lib/aqi'
import { useNow } from '@/lib/airq-client'
import type { AirQualityData, MemberProfile } from '@/lib/airq-types'
import { assessFamily } from '@/lib/health'
import {
  ArrowRight, HeartPulse, Home, UserRound, Users,
} from 'lucide-react'

/* ------------------------------------------------------------------ pollutant grid */

export function PollutantGrid({ data }: { data: AirQualityData }) {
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
                    {p.value == null && <p className="mt-1 text-[10px] text-muted-foreground/70">not reported by the source</p>}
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

export function ReportCards({ data, members, user, onOpenSignIn }: { data: AirQualityData; members: MemberProfile[]; user: boolean; onOpenSignIn: () => void }) {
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
