'use client'

import { useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'

/** Animated count-up hook. */
export function useCountUp(target: number, durationMs = 900): number {
  const [value, setValue] = useState(target)
  const prev = useRef(target)
  useEffect(() => {
    const from = prev.current
    const to = target
    prev.current = target
    if (from === to) return
    let raf = 0
    const start = performance.now()
    const tick = (t: number) => {
      const p = Math.min(1, (t - start) / durationMs)
      const eased = 1 - Math.pow(1 - p, 3)
      setValue(Math.round(from + (to - from) * eased))
      if (p < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [target, durationMs])
  return value
}

const MAX = 500
const START_ANGLE = -220
const END_ANGLE = 40

function polar(cx: number, cy: number, r: number, deg: number) {
  const rad = (deg * Math.PI) / 180
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) }
}

function arcPath(cx: number, cy: number, r: number, a0: number, a1: number): string {
  const s = polar(cx, cy, r, a0)
  const e = polar(cx, cy, r, a1)
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0
  return `M ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)}`
}

interface Props {
  /** null = no valid readings — the gauge greys out instead of implying "Good" */
  aqi: number | null
  hex: string
  glow: string // "r,g,b"
  size?: number
}

/**
 * Mission-control radial AQI gauge: 0-500 CPCB sweep, glowing progress arc,
 * animated count-up and category ticks.
 */
export default function AqiGauge({ aqi, hex, glow, size = 300 }: Props) {
  const noData = aqi == null
  const display = useCountUp(noData ? 0 : aqi)
  const pct = noData ? 0.004 : Math.max(0.005, Math.min(1, aqi / MAX))
  const cx = size / 2
  const cy = size / 2
  const r = size / 2 - 34

  const ticks = [0, 100, 200, 300, 400, 500]
  const cat = {
    0: 'Good', 100: 'Satisfactory', 200: 'Moderate', 300: 'Poor', 400: 'Very Poor', 500: 'Severe',
  }

  return (
    <div
      className="relative w-full mx-auto"
      style={{ maxWidth: size, aspectRatio: '1 / 1' }}
      role="img"
      aria-label={noData ? 'AQI unavailable — no readings' : `AQI ${aqi} on CPCB scale`}
    >
      {/* ambient glow */}
      <div
        className="pointer-events-none absolute inset-0 rounded-full"
        style={{ background: `radial-gradient(circle at 50% 45%, rgb(${glow} / 0.16) 0%, transparent 62%)` }}
        aria-hidden
      />
      {/* viewBox-scaled SVG — the gauge shrinks fluidly with its container
          instead of overflowing narrow phones */}
      <svg viewBox={`0 0 ${size} ${size}`} className="relative w-full h-full" preserveAspectRatio="xMidYMid meet">
        <defs>
          <linearGradient id={`gauge-grad-${glow.replace(/,/g, '-')}`} x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={hex} stopOpacity="0.75" />
            <stop offset="100%" stopColor={hex} />
          </linearGradient>
        </defs>

        {/* track */}
        <path
          d={arcPath(cx, cy, r, START_ANGLE, END_ANGLE)}
          stroke="currentColor"
          className="text-foreground"
          strokeOpacity={0.08}
          strokeWidth={16}
          fill="none"
          strokeLinecap="round"
        />

        {/* progress */}
        <motion.path
          key={`${hex}-${noData ? 'nd' : Math.round((aqi as number) / 10)}`}
          d={arcPath(cx, cy, r, START_ANGLE, START_ANGLE + (END_ANGLE - START_ANGLE) * pct)}
          stroke={`url(#gauge-grad-${glow.replace(/,/g, '-')})`}
          strokeWidth={16}
          fill="none"
          strokeLinecap="round"
          className="glow-ring"
          style={{ ['--glow-rgb' as string]: glow }}
          initial={{ pathLength: 0, opacity: 0.4 }}
          animate={{ pathLength: 1, opacity: 1 }}
          transition={{ duration: 1.1, ease: 'easeOut' }}
        />

        {/* ticks */}
        {ticks.map((t) => {
          const deg = START_ANGLE + (END_ANGLE - START_ANGLE) * (t / MAX)
          const p1 = polar(cx, cy, r - 11, deg)
          const p2 = polar(cx, cy, r + 11, deg)
          const labelPos = polar(cx, cy, r + 21, deg)
          return (
            <g key={t}>
              <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke="currentColor" strokeOpacity={0.25} strokeWidth={1.5} />
              <text
                x={labelPos.x} y={labelPos.y}
                textAnchor="middle" dominantBaseline="middle"
                fontSize={10} fill="currentColor" opacity={0.45} className="mono"
              >
                {t}
              </text>
            </g>
          )
        })}

        {/* sweep radar */}
        <g className="radar-sweep" style={{ transformOrigin: `${cx}px ${cy}px`, opacity: 0.5 }} aria-hidden>
          <line x1={cx} y1={cy} x2={polar(cx, cy, r - 26, START_ANGLE + (END_ANGLE - START_ANGLE) * pct).x} y2={polar(cx, cy, r - 26, START_ANGLE + (END_ANGLE - START_ANGLE) * pct).y} stroke={hex} strokeOpacity={0.55} strokeWidth={1.5} />
        </g>
        <circle cx={cx} cy={cy} r={r - 26} stroke="currentColor" strokeOpacity={0.1} strokeWidth={1} fill="none" />
        <circle cx={cx} cy={cy} r={r - 46} stroke="currentColor" strokeOpacity={0.07} strokeWidth={1} fill="none" />

        {/* center readout */}
        <text x={cx} y={cy - 8} textAnchor="middle" fontSize={64} fontWeight={700} fill={hex} className="mono text-glow" style={{ ['--glow-rgb' as string]: glow }}>
          {display}
        </text>
        <text x={cx} y={cy + 26} textAnchor="middle" fontSize={12} fill="currentColor" opacity={0.6} className="mono uppercase tracking-widest">
          CPCB AQI
        </text>
      </svg>

      {/* tick labels sr-only */}
      <span className="sr-only">{ticks.map((t) => `${t} ${cat[t as 0 | 100 | 200 | 300 | 400 | 500]}`).join(', ')}</span>
    </div>
  )
}
