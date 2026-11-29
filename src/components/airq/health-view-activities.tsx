'use client'

/**
 * @module health-view-activities
 * The Health tab's activity planner: verdict now plus the cleanest daylight
 * slot ahead for each tracked activity (jogging, cycling …), rendered from
 * the same shared analysis payload the dashboard uses.
 */
import { ACTIVITY_META, type ActivityKey } from '@/lib/analytics'
import { ACTIVITY_ICON } from './health-member-dialog'
import type { AirQualityData } from '@/lib/airq-types'
import { Clock3, Home } from 'lucide-react'

export function ActivityPlanner({ data }: { data: AirQualityData }) {
  return (
    <div className="glass rounded-2xl p-5">
      <p className="text-sm font-semibold flex items-center gap-2 mb-1">
        <Clock3 className="h-4 w-4 text-primary" aria-hidden /> Activity planner — next 36 hours
      </p>
      <p className="text-[11px] text-muted-foreground mb-3">
        Verdict now + the cleanest daylight slot ahead for each activity
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {data.analysis.activities.map((a) => {
          const meta = ACTIVITY_META[a.key as ActivityKey]
          const color = a.verdict === 'good' ? '#22c55e' : a.verdict === 'ok' ? '#f59e0b' : '#ef4444'
          return (
            <div key={a.key} className="rounded-xl border bg-background/40 p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-medium flex items-center gap-2">{ACTIVITY_ICON[a.key as ActivityKey]}{meta.label}</p>
                <span className="rounded-full px-2 py-0.5 text-[11px] font-semibold" style={{ background: `${color}1f`, color }}>
                  {a.verdictLabel}
                </span>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Home className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                {a.bestStart ? (
                  <p className="text-xs text-muted-foreground">
                    Best slot: <span className="text-foreground mono">{a.bestDay} {a.bestStart}–{a.bestEnd}</span>
                    {a.bestAqi != null && <> · AQI ≈ <span className="mono" style={{ color }}>{a.bestAqi}</span></>}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">No clean slot found in horizon.</p>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
