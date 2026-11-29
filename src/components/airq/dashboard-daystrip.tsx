'use client'

/**
 * @module dashboard-daystrip
 * "Next 24 hours at a glance" colour strip (one cell per hour, screen-reader
 * summary per cell) plus the six activity verdicts (jogging, cycling …) for
 * the coming hours. Pure presentation over the AirQualityData payload.
 */
import { motion } from 'framer-motion'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { ACTIVITY_META, type ActivityKey } from '@/lib/analytics'
import { categoryForNullable } from '@/lib/aqi'
import type { AirQualityData } from '@/lib/airq-types'

export function DayStrip({ data }: { data: AirQualityData }) {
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
