'use client'

/**
 * @module dashboard
 * Dashboard view facade — assembles the mission-control layout from its
 * section modules (hero + pollutant grid + report cards + 24 h strip) and adds
 * the daily briefing card plus the weekly-rhythm summary. The data always
 * comes from the one shared read path (/api/air-quality → data-store), so the
 * gauge, the compare page and AERO's answers tell the same story.
 */
import BriefCard, { type BriefingInput } from './brief-card'
import { categoryFor } from '@/lib/aqi'
import { useNow } from '@/lib/airq-client'
import type { AirQualityData, MemberProfile } from '@/lib/airq-types'
import { TrendingDown } from 'lucide-react'
import { Hero } from './dashboard-hero'
import { PollutantGrid, ReportCards } from './dashboard-reports'
import { DayStrip } from './dashboard-daystrip'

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
