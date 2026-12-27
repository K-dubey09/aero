'use client'

import { useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Line, Pie, PieChart,
  ReferenceLine, ResponsiveContainer, Tooltip as RTooltip, XAxis, YAxis,
} from 'recharts'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { CATEGORIES, categoryFor, categoryForNullable } from '@/lib/aqi'
import type { AirQualityData, HourlyPoint } from '@/lib/airq-types'
import { AlertTriangle, AreaChart as AreaIcon, BarChart3, ChartPie, History, Sparkle } from 'lucide-react'

const hhmm = (iso: string) => iso.slice(11, 16)
const dayShort = (iso: string) => new Date(iso + ':00').toLocaleDateString('en-IN', { weekday: 'short' })

function ChartTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload: HourlyPoint }> }) {
  if (!active || !payload?.length) return null
  const p = payload[0].payload
  const cat = categoryForNullable(p.aqi)
  return (
    <div className="rounded-lg border bg-popover text-popover-foreground shadow-md px-3 py-2 text-xs max-w-[240px]">
      <p className="font-medium mono">{dayShort(p.time)} {hhmm(p.time)}</p>
      <p className="mt-1 flex items-center gap-1.5">
        <span className="inline-block h-2 w-2 rounded-full" style={{ background: cat.hex }} aria-hidden />
        <span className="font-semibold mono">{p.aqi != null ? `AQI ${p.aqi}` : 'No data'}</span>
        <span className="text-muted-foreground">{cat.label}</span>
      </p>
      <p className="mt-1 text-muted-foreground mono">PM2.5 {p.pm25 != null ? Math.round(p.pm25) : '–'} · PM10 {p.pm10 != null ? Math.round(p.pm10) : '–'} · O₃ {p.o3 != null ? Math.round(p.o3) : '–'}</p>
    </div>
  )
}

/* ------------------------------------------------------------------ 72h forecast */

function Forecast72({ data }: { data: AirQualityData }) {
  const [showPm, setShowPm] = useState(true)
  const slice = data.hourly.slice(Math.max(0, data.nowIndex - 24), data.nowIndex + 49)
  const chartData = slice.map((h, i) => ({ ...h, isNow: i === 24 }))
  const nowKey = chartData[24]?.time ?? chartData[0]?.time
  const yMax = Math.min(500, Math.max(...chartData.map((d) => d.aqi ?? 0), 200) + 40)
  // screen-reader chart summary + table data (next 6 reading hours)
  const tableRows = chartData.slice(24, 30).filter((d) => d.aqi != null)
  const chartSummary = tableRows.length
    ? `Hourly AQI forecast: ` + tableRows.map((d) => `${d.time.slice(11, 16)} — AQI ${d.aqi} (${categoryForNullable(d.aqi).label})`).join('; ')
    : 'No forecast readings available for the next hours.'

  return (
    <section className="glass rounded-2xl p-5">
      <span className="sr-only">{chartSummary}</span>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div>
          <p className="text-sm font-semibold flex items-center gap-2">
            <AreaIcon className="h-4 w-4 text-primary" aria-hidden /> 72-hour mission forecast
          </p>
          <p className="text-[11px] text-muted-foreground mt-0.5">Past 24 h replayed · next 48 h predicted — plan around the peaks.</p>
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          PM2.5 overlay
          <Switch checked={showPm} onCheckedChange={setShowPm} aria-label="Toggle PM2.5 overlay" />
        </label>
      </div>
      <div className="h-[300px] w-full" role="img" aria-label="72-hour AQI forecast area chart">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={chartData} margin={{ top: 8, right: 8, bottom: 0, left: -14 }}>
            <defs>
              <linearGradient id="aqiFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={data.category.hex} stopOpacity={0.35} />
                <stop offset="100%" stopColor={data.category.hex} stopOpacity={0.03} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="currentColor" opacity={0.08} vertical={false} />
            <XAxis
              dataKey="time"
              ticks={chartData.filter((_, i) => i % 6 === 0).map((d) => d.time)}
              tickFormatter={hhmm}
              tick={{ fontSize: 10, fill: 'currentColor' }}
              opacity={0.6}
              tickLine={false}
              axisLine={false}
            />
            <YAxis domain={[0, yMax]} tick={{ fontSize: 10, fill: 'currentColor' }} opacity={0.6} tickLine={false} axisLine={false} width={40} />
            <RTooltip content={<ChartTooltip />} />
            {CATEGORIES.filter((c) => c.min <= yMax && c.min > 0).map((c) => (
              <ReferenceLine key={c.min} y={c.min} stroke={c.hex} strokeOpacity={0.3} strokeDasharray="5 6" />
            ))}
            <ReferenceLine
              x={nowKey}
              stroke="currentColor"
              strokeOpacity={0.5}
              strokeWidth={1.4}
              label={{ value: 'NOW', fill: 'currentColor', fontSize: 10, position: 'top', opacity: 0.7 }}
            />
            <Area type="monotone" dataKey="aqi" stroke={data.category.hex} strokeWidth={2.5} fill="url(#aqiFill)" dot={false} activeDot={{ r: 4 }} name="AQI" />
            {showPm && (
              <Line type="monotone" dataKey="pm25" stroke="currentColor" strokeOpacity={0.45} strokeWidth={1.4} strokeDasharray="4 5" dot={false} name="PM2.5" />
            )}
          </AreaChart>
        </ResponsiveContainer>
      </div>
      <div className="sr-only">
      <table>
        <caption>Hourly AQI forecast, next reading hours</caption>
        <thead>
          <tr><th scope="col">Time</th><th scope="col">AQI</th><th scope="col">Category</th></tr>
        </thead>
        <tbody>
          {tableRows.map((d) => (
            <tr key={d.time}>
              <th scope="row">{d.time.slice(11, 16)}</th>
              <td>{d.aqi}</td>
              <td>{categoryForNullable(d.aqi).label}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-2 w-2 rounded-full" style={{ background: data.category.hex }} aria-hidden /> AQI ({data.category.label})
        </span>
        <span>Reference lines: CPCB category thresholds</span>
        <span className="ml-auto mono">{dayShort(chartData[0]?.time ?? '')} → +48 h</span>
      </div>
    </section>
  )
}

/* ------------------------------------------------------------------ daily history + forecast bars */

function DailyBars({ data }: { data: AirQualityData }) {
  const chartData = data.daily.map((d) => ({ ...d, short: d.label.split(' ')[0] }))
  return (
    <section className="glass rounded-2xl p-5" aria-label="Daily history and forecast">
      <p className="text-sm font-semibold flex items-center gap-2">
        <BarChart3 className="h-4 w-4 text-primary" aria-hidden /> 12-day daily AQI — history & forecast
      </p>
      <p className="text-[11px] text-muted-foreground mt-0.5 mb-3">Bar = day average · dot = worst hour of that day</p>
      <div className="h-[220px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={chartData} margin={{ top: 8, right: 8, bottom: 0, left: -14 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="currentColor" opacity={0.08} vertical={false} />
            <XAxis dataKey="short" tick={{ fontSize: 10, fill: 'currentColor' }} opacity={0.6} tickLine={false} axisLine={false} />
            <YAxis domain={[0, 500]} tick={{ fontSize: 10, fill: 'currentColor' }} opacity={0.6} tickLine={false} axisLine={false} width={40} />
            <RTooltip
              cursor={{ opacity: 0.15 }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null
                const p = payload[0].payload as (typeof chartData)[number]
                return (
                  <div className="rounded-lg border bg-popover text-popover-foreground shadow-md px-3 py-2 text-xs">
                    <p className="font-medium">{p.label}{p.isPast ? '' : ' (forecast)'}</p>
                    <p className="mono">avg AQI {p.aqi} · peak {p.max}</p>
                    <p className="text-muted-foreground">{p.category}</p>
                  </div>
                )
              }}
            />
            <Bar dataKey="aqi" radius={[5, 5, 0, 0]} maxBarSize={34}>
              {chartData.map((d) => <Cell key={d.date} fill={d.hex} fillOpacity={d.isPast ? 0.45 : 0.95} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      <div className="sr-only">
      <table>
        <caption>Daily AQI averages — history and forecast</caption>
        <thead>
          <tr><th scope="col">Day</th><th scope="col">Average AQI</th><th scope="col">Peak</th><th scope="col">Category</th></tr>
        </thead>
        <tbody>
          {chartData.map((d) => (
            <tr key={d.date}>
              <th scope="row">{d.label}</th>
              <td>{d.aqi ?? 'No data'}</td>
              <td>{d.max ?? '–'}</td>
              <td>{d.category}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <div className="mt-2 flex items-center gap-4 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded bg-muted" aria-hidden /> past (dimmed)</span>
        <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded" style={{ background: data.category.hex }} aria-hidden /> forecast</span>
      </div>
    </section>
  )
}

/* ------------------------------------------------------------------ pollutant donut */

function ContributionDonut({ data }: { data: AirQualityData }) {
  const rows = data.analysis.contributions
  const top = rows[0]
  return (
    <section className="glass rounded-2xl p-5" aria-label="Pollutant contribution">
      <p className="text-sm font-semibold flex items-center gap-2">
        <ChartPie className="h-4 w-4 text-primary" aria-hidden /> Who is polluting right now
      </p>
      <p className="text-[11px] text-muted-foreground mt-0.5 mb-2">Share of total pollution burden (sub-index weighted)</p>
      <div className="flex items-center gap-4">
        <div className="h-[170px] w-[170px] shrink-0">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie data={rows} dataKey="share" nameKey="name" innerRadius={52} outerRadius={80} paddingAngle={3} strokeWidth={0}>
                {rows.map((r) => <Cell key={r.key} fill={r.hex} fillOpacity={0.85} />)}
              </Pie>
              <RTooltip
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null
                  const p = payload[0].payload as (typeof rows)[number]
                  return (
                    <div className="rounded-lg border bg-popover px-2.5 py-1.5 text-xs">
                      <p className="font-medium">{p.name}</p>
                      <p className="mono text-muted-foreground">sub-AQI {p.subIndex} · {p.share}%</p>
                    </div>
                  )
                }}
              />
            </PieChart>
          </ResponsiveContainer>
        </div>
        <div className="flex-1 space-y-1.5 min-w-0">
          {rows.map((r) => (
            <div key={r.key} className="flex items-center gap-2 text-xs">
              <span className="h-2.5 w-2.5 rounded-sm shrink-0" style={{ background: r.hex }} aria-hidden />
              <span className="w-12 shrink-0 mono">{r.name}</span>
              <div className="flex-1 h-1.5 rounded-full bg-muted overflow-hidden" aria-hidden>
                <div className="h-full rounded-full" style={{ width: `${r.share}%`, background: r.hex }} />
              </div>
              <span className="w-9 text-right mono text-muted-foreground">{r.share}%</span>
            </div>
          ))}
        </div>
      </div>
      {top && (
        <p className="mt-2 text-xs text-muted-foreground leading-relaxed">
          <Sparkle className="inline h-3 w-3 mr-1 text-primary" aria-hidden />
          {top.name} drives the index at {top.share}% — controls like masking and kerb-side avoidance target it directly.
        </p>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ typical day curve */

function TypicalDay({ data }: { data: AirQualityData }) {
  const rows = data.analysis.weekly.typicalDay.map((r) => ({ ...r, hh: `${String(r.hour).padStart(2, '0')}h` }))
  return (
    <section className="glass rounded-2xl p-5" aria-label="Typical day curve">
      <p className="text-sm font-semibold flex items-center gap-2">
        <History className="h-4 w-4 text-primary" aria-hidden /> A typical day at {data.city.name}
      </p>
      <p className="text-[11px] text-muted-foreground mt-0.5 mb-3">Average AQI by hour-of-day across the past week</p>
      <div className="h-[210px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: -14 }}>
            <defs>
              <linearGradient id="typFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#2dd4a7" stopOpacity={0.3} />
                <stop offset="100%" stopColor="#2dd4a7" stopOpacity={0.03} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="currentColor" opacity={0.08} vertical={false} />
            <XAxis dataKey="hh" tick={{ fontSize: 10, fill: 'currentColor' }} opacity={0.6} tickLine={false} axisLine={false} interval={2} />
            <YAxis tick={{ fontSize: 10, fill: 'currentColor' }} opacity={0.6} tickLine={false} axisLine={false} width={40} />
            <RTooltip
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null
                const p = payload[0].payload as (typeof rows)[number]
                const cat = categoryFor(p.aqi)
                return (
                  <div className="rounded-lg border bg-popover px-2.5 py-1.5 text-xs">
                    <p className="mono font-medium">{p.hh} — avg AQI {p.aqi}</p>
                    <p className="text-muted-foreground">{cat.label}</p>
                  </div>
                )
              }}
            />
            <Area type="monotone" dataKey="aqi" stroke="#2dd4a7" strokeWidth={2.2} fill="url(#typFill)" dot={false} />
          </AreaChart>
        </ResponsiveContainer>
      </div>
      <div className="sr-only">
      <table>
        <caption>Average AQI by hour of day, past week</caption>
        <thead>
          <tr><th scope="col">Hour</th><th scope="col">Average AQI</th><th scope="col">Category</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.hour}>
              <th scope="row">{r.hh}</th>
              <td>{r.aqi}</td>
              <td>{categoryForNullable(r.aqi).label}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{data.analysis.weekly.peakNote}</p>
    </section>
  )
}

/* ------------------------------------------------------------------ anomaly feed */

function AnomalyFeed({ data }: { data: AirQualityData }) {
  const items = data.analysis.anomalies
  return (
    <section className="glass rounded-2xl p-5" aria-label="Anomaly feed">
      <p className="text-sm font-semibold flex items-center gap-2 mb-3">
        <AlertTriangle className="h-4 w-4 text-primary" aria-hidden /> Anomaly detection feed
      </p>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">No significant anomalies in the last 72 hours — steady conditions.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((a, i) => (
            <li key={i} className="flex items-start gap-2.5 rounded-lg border bg-background/40 p-3">
              <Badge
                variant="outline"
                className={`shrink-0 text-[10px] mono ${a.kind === 'spike' ? 'border-red-500 text-red-600 dark:text-red-400' : a.kind === 'max' ? 'border-amber-500 text-amber-600 dark:text-amber-400' : 'border-emerald-500 text-emerald-600 dark:text-emerald-400'}`}
              >
                {a.kind.toUpperCase()}
              </Badge>
              <p className="text-sm leading-snug">{a.label}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ view */

export default function ForecastView({ data }: { data: AirQualityData }) {
  const daily = useMemo(() => data.daily, [data])
  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="grid gap-4 xl:grid-cols-2"
    >
      <div className="xl:col-span-2"><Forecast72 data={data} /></div>
      <DailyBars data={{ ...data, daily }} />
      <ContributionDonut data={data} />
      <TypicalDay data={data} />
      <AnomalyFeed data={data} />
    </motion.div>
  )
}
