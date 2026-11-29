'use client'

import { useMemo } from 'react'
import { motion } from 'framer-motion'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import BriefCard from './brief-card'
import AiInsightCard from './ai-insight-card'
import type { AirQualityData } from '@/lib/airq-types'
import type { BriefingInput } from './brief-card'
import {
  BrainCircuit, CloudSun, Droplet, Gauge, History, LineChart, Moon, Sun, Sunrise, Sunset, Wind,
} from 'lucide-react'
import { fmtWind } from '@/lib/airq-client'
import { categoryFor } from '@/lib/aqi'

interface Props {
  data: AirQualityData
  briefingInput: BriefingInput | null
  onOpenChat: () => void
}

function Stat({ icon, label, value, hint }: { icon: React.ReactNode; label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border bg-background/40 p-3.5">
      <p className="text-[11px] text-muted-foreground flex items-center gap-1.5">{icon}{label}</p>
      <p className="mt-1 text-xl font-semibold mono leading-none">{value}</p>
      {hint && <p className="mt-1 text-[10px] text-muted-foreground">{hint}</p>}
    </div>
  )
}

export default function InsightsView({ data, briefingInput, onOpenChat }: Props) {
  const w = data.weather
  const past24 = data.hourly.slice(Math.max(0, data.nowIndex - 24), data.nowIndex + 1).filter((h) => h.aqi != null)
  const next24 = data.hourly.slice(data.nowIndex + 1, data.nowIndex + 25).filter((h) => h.aqi != null)
  const pastMean = past24.length ? Math.round(past24.reduce((s, h) => s + (h.aqi as number), 0) / past24.length) : null
  const nextMean = next24.length ? Math.round(next24.reduce((s, h) => s + (h.aqi as number), 0) / next24.length) : null
  const nextMax = next24.length ? Math.max(...next24.map((h) => h.aqi as number)) : null
  const nextMin = next24.length ? Math.min(...next24.map((h) => h.aqi as number)) : null
  const nextPeak = next24.length ? next24.reduce((mx, h) => ((h.aqi as number) > (mx.aqi as number) ? h : mx), next24[0]) : null

  const sunrise = w.sunrise?.slice(11, 16) ?? null
  const sunset = w.sunset?.slice(11, 16) ?? null

  // AI situation analysis — cached server-side 30 min, client-memoised across tab switches
  const situationBody = useMemo(() => {
    const worstWho = data.analysis.who.filter((x) => x.ratio != null).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0))[0]
    return {
      location: `${data.city.name}${data.city.region ? `, ${data.city.region}` : ''}`,
      aqi: data.aqi,
      category: data.category.label,
      dominant: data.dominant?.name,
      weather: [
        w.temperature != null ? `${Math.round(w.temperature)}°C` : null,
        w.humidity != null ? `${w.humidity}% RH` : null,
        w.windSpeed != null ? `wind ${w.windSpeed.toFixed(1)} km/h` : null,
        w.precipitation != null && w.precipitation > 0 ? 'rain' : 'no rain',
      ].filter(Boolean).join(', '),
      dispersion: data.analysis.dispersion.note,
      trend: `${data.trend.direction} (${data.trend.deltaPct > 0 ? '+' : ''}${data.trend.deltaPct}% vs past 6h)`,
      bestWindow: data.bestWindow?.pretty ?? null,
      weekly: data.analysis.weekly.peakNote,
      whoNote: worstWho && worstWho.ratio != null ? `${worstWho.name} at ${worstWho.ratio.toFixed(1)}× WHO guideline` : undefined,
      activities: data.analysis.activities.map((a) => `${a.key} ${a.verdictLabel}`).join(', '),
    }
  }, [data, w])

  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="flex flex-col gap-4"
    >
      <BriefCard input={briefingInput} />

      {/* AI situation analysis (cached) */}
      <AiInsightCard
        mode="situation"
        title="AI situation analysis"
        subtitle="AERO reads the full telemetry picture · cached 30 min"
        body={situationBody}
      />

      {/* situation grid */}
      <div className="glass rounded-2xl p-5">
        <p className="text-sm font-semibold flex items-center gap-2 mb-1">
          <BrainCircuit className="h-4 w-4 text-primary" aria-hidden /> Situation room
        </p>
        <p className="text-[11px] text-muted-foreground mb-3">
          All telemetry feeding AERO&apos;s analysis for {data.city.name}{data.city.region ? ` · ${data.city.region}` : ''}
        </p>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
          <Stat icon={<Gauge className="h-3 w-3" />} label="Now AQI" value={data.aqi != null ? String(data.aqi) : '–'} hint={data.category.label} />
          <Stat icon={<History className="h-3 w-3" />} label="Past 24h avg" value={pastMean != null ? String(pastMean) : '–'} hint="hourly mean" />
          <Stat icon={<LineChart className="h-3 w-3" />} label="Next 24h avg" value={nextMean != null ? String(nextMean) : '–'} hint={data.trend.direction} />
          <Stat icon={<Sun className="h-3 w-3" />} label="Temp / RH" value={w.temperature != null ? `${Math.round(w.temperature)}°C` : '–'} hint={w.humidity != null ? `${w.humidity}% humidity` : undefined} />
          <Stat icon={<Wind className="h-3 w-3" />} label="Wind" value={w.windSpeed != null ? `${w.windSpeed.toFixed(1)} km/h` : '–'} hint={fmtWind(w.windDirection)} />
          <Stat icon={<Droplet className="h-3 w-3" />} label="Rain" value={w.precipitation != null ? `${w.precipitation.toFixed(1)} mm` : '–'} hint={w.precipitation && w.precipitation >= 0.5 ? 'wet scrubbing active' : 'no washout'} />
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {sunrise && <Badge variant="outline" className="gap-1.5 text-xs"><Sunrise className="h-3 w-3 text-primary" aria-hidden /> sunrise {sunrise}</Badge>}
          {sunset && <Badge variant="outline" className="gap-1.5 text-xs"><Sunset className="h-3 w-3 text-amber-400" aria-hidden /> sunset {sunset}</Badge>}
          <Badge variant="outline" className="gap-1.5 text-xs"><CloudSun className="h-3 w-3 text-primary" aria-hidden /> dispersal {data.analysis.dispersion.label}</Badge>
          {data.analysis.dispersion.stagnant && (
            <Badge variant="outline" className="gap-1.5 text-xs border-amber-500/50 text-amber-500">
              <Moon className="h-3 w-3" aria-hidden /> stagnant atmosphere — pollutants accumulating
            </Badge>
          )}
        </div>
      </div>

      {/* next 24h narrative */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="glass rounded-2xl p-5">
          <p className="text-sm font-semibold mb-2">Next 24 hours, decoded</p>
          <div className="grid grid-cols-3 gap-3 mb-3">
            <Stat icon={<Gauge className="h-3 w-3" />} label="Mean" value={nextMean != null ? String(nextMean) : '–'} />
            <Stat icon={<LineChart className="h-3 w-3" />} label="Peak" value={nextMax != null ? String(nextMax) : '–'} hint={nextPeak ? `around ${nextPeak.time.slice(11, 16)}` : undefined} />
            <Stat icon={<Gauge className="h-3 w-3" />} label="Cleanest" value={nextMin != null ? String(nextMin) : '–'} />
          </div>
          <p className="text-sm leading-relaxed text-foreground/90">
            {nextMean != null && nextMax != null && nextMin != null ? (
              <>
                Air is expected to average <span className="font-semibold mono">{nextMean}</span> with a dip to{' '}
                <span className="font-semibold mono">{nextMin}</span> and a crest of{' '}
                <span className="font-semibold mono">{nextMax}</span>
                {nextPeak ? <> around <span className="mono">{nextPeak.time.slice(11, 16)}</span></> : null}.
                {' '}{data.trend.direction === 'worsening'
                  ? `The ${data.trend.deltaPct}% climb vs the past 6 hours means tightening outdoor plans through the day.`
                  : data.trend.direction === 'improving'
                    ? `A ${Math.abs(data.trend.deltaPct)}% improvement vs the past 6 hours — good moment to ventilate once the window matches.`
                    : 'Conditions hold roughly steady — keep routines but recheck before evening.'}
              </>
            ) : (
              'Forecast series unavailable for this location right now.'
            )}
          </p>
        </div>

        <div className="glass rounded-2xl p-5 flex flex-col">
          <p className="text-sm font-semibold mb-2">Pollution signature this week</p>
          <div className="grid grid-cols-2 gap-3 mb-3">
            <Stat icon={<Sunrise className="h-3 w-3" />} label="Morning peak (06–10h)" value={data.analysis.weekly.morningPeak != null ? String(data.analysis.weekly.morningPeak) : '–'} hint={`day color: ${data.analysis.weekly.bestDay?.label ?? '–'} is cleanest`} />
            <Stat icon={<Moon className="h-3 w-3" />} label="Evening peak (18–23h)" value={data.analysis.weekly.eveningPeak != null ? String(data.analysis.weekly.eveningPeak) : '–'} hint={`worst day: ${data.analysis.weekly.worstDay?.label ?? '–'}`} />
          </div>
          <p className="text-sm leading-relaxed text-foreground/90 flex-1">{data.analysis.weekly.peakNote}</p>
          <Button variant="outline" size="sm" className="mt-3 self-start" onClick={onOpenChat}>
            Ask AERO about this pattern
          </Button>
        </div>
      </div>

      {/* category legend */}
      <div className="glass rounded-2xl p-5">
        <p className="text-sm font-semibold mb-1">CPCB index cheat-sheet</p>
        <p className="text-[11px] text-muted-foreground mb-3">How India&apos;s official scale maps to health impact</p>
        <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {data.daily && [50, 100, 200, 300, 400, 500].map((v) => {
            const cat = categoryFor(v)
            return (
              <div key={v} className="rounded-lg border p-2.5" style={{ borderColor: `${cat.hex}44` }}>
                <div className="h-1.5 w-10 rounded-full mb-1.5" style={{ background: cat.hex }} aria-hidden />
                <p className="text-xs font-semibold" style={{ color: cat.hex }}>{cat.label}</p>
                <p className="text-[10px] text-muted-foreground mono">{cat.min}–{cat.max}</p>
              </div>
            )
          })}
        </div>
      </div>
    </motion.div>
  )
}
