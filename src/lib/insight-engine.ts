/**
 * Insight engine — cached AI suggestions for every page (dashboard, health,
 * compare, insights), shared by the /api/ai-insights route AND the cron
 * prefetch (which pre-warms the compare-page verdicts before peak hours).
 *
 * mode=situation — Insights page: what the atmosphere is doing
 * mode=health    — Health page: personalised, per-member actions
 * mode=compare   — Compare page: what the city ranking means for the reader
 *
 * Every answer is cached 2.5-3 h (subtle per-key jitter) against a 3-hour
 * time bucket, with a stale-while-error safety net — the model is hit about
 * once per AI refresh period per place, never per page load.
 */
import { cached, subtleTtlMs, aiTimeBucket } from './ai-cache'
import { writeAiEntry } from './ai-store'

export interface MemberInsightCtx {
  name: string
  ageGroup: string
  conditions: string
  outdoorHours?: number
  location?: string
  aqi?: number
  risk?: string
}

export interface CompareCtx {
  rank?: number
  total?: number
  myAqi?: number
  dirtiest?: { name: string; aqi: number }
  cleanest?: { name: string; aqi: number }
}

export interface InsightBody {
  mode: 'situation' | 'health' | 'compare'
  location?: string
  aqi?: number
  category?: string
  dominant?: string
  readings?: string
  weather?: string
  dispersion?: string
  trend?: string
  bestWindow?: string | null
  weekly?: string
  whoNote?: string
  cigarettes?: number | null
  activities?: string
  members?: MemberInsightCtx[]
  compare?: CompareCtx
  /** uid of the signed-in asker (v4.11) — health insights embed family names,
   *  so their persisted copy + RAG chunk are OWNER-SCOPED and can never be
   *  read back by another account. Omitted/undefined for guests. */
  ownerUid?: string | null
}

export interface InsightResult {
  headline: string
  points: string[]
  actions: string[]
  watch: string | null
  degraded?: boolean
  cached?: boolean
  model?: string
  /** human-readable reason the deterministic fallback was used (diagnostics) */
  reason?: string
}


/* ---------------- deterministic fallback (model unavailable) ---------------- */

function fallback(b: InsightBody): InsightResult {
  const aqi = b.aqi ?? 0
  const worsening = /worsen/i.test(b.trend ?? '')
  const loc = b.location ?? 'your location'
  const cat = b.category ?? 'air'

  if (b.mode === 'health') {
    const members = b.members ?? []
    const names = members.map((m) => m.name)
    return {
      headline: aqi >= 201 ? 'Unhealthy air — protect the sensitive members today' : aqi >= 101 ? 'Take care outdoors today' : 'Air is manageable today',
      points: [
        `${loc} is at AQI ${aqi} (${cat}); ${worsening ? 'and trending worse in the next hours' : 'trend is stable or improving'}.`,
        names.length
          ? `${names.slice(0, 3).join(', ')}${members.length > 3 ? ' and others' : ''} ${aqi >= 101 ? 'should shorten outdoor time.' : 'can follow normal routines.'}`
          : 'Add family members in the Health tab for per-person risk guidance.',
        b.bestWindow ? `The cleanest window today is ${b.bestWindow} — schedule outdoor chores there.` : 'Check the cleanest window before planning outdoor time.',
      ],
      actions: [
        aqi >= 201 ? 'N95/FFP2 masks for everyone outdoors.' : aqi >= 101 ? 'Masks near traffic; keep outdoor exertion light.' : 'No special precautions needed.',
        aqi >= 101 ? 'Keep windows closed in peak hours; ventilate only in the cleanest window.' : 'Good day to ventilate the home naturally.',
        'Run a HEPA purifier if anyone has asthma or a lung condition.',
      ],
      watch: 'Watch for coughing, breathlessness or chest discomfort after outdoor time.',
      degraded: true,
    }
  }

  if (b.mode === 'compare') {
    const c = b.compare
    return {
      headline: c?.rank
        ? `#${c.rank} of ${c.total} cities — ${c.rank === 1 ? 'the dirtiest reading right now' : c.rank <= 10 ? 'among the most polluted' : c.rank <= 30 ? 'moderately polluted' : 'on the cleaner side'}`
        : `${loc} vs the city network`,
      points: [
        c?.rank
          ? `Your location ranks #${c.rank} of ${c.total} monitored cities${c.rank === 1 ? ' — every city in the network reads cleaner than your air right now' : ''}.`
          : 'City-network snapshot: official CPCB monitors plus model estimates.',
        c?.dirtiest
          ? (c.rank === 1
              ? `Your ${c.myAqi ?? aqi} tops the snapshot — the dirtiest city, ${c.dirtiest.name}, reads ${c.dirtiest.aqi}.${c.cleanest ? ` Cleanest: ${c.cleanest.name} (AQI ${c.cleanest.aqi}).` : ''}`
              : `Dirtiest now: ${c.dirtiest.name} (AQI ${c.dirtiest.aqi})${c.cleanest ? ` · cleanest: ${c.cleanest.name} (AQI ${c.cleanest.aqi})` : ''}.`)
          : `Your pinpoint AQI is ${c?.myAqi ?? aqi}.`,
        `The delta column shows which cities breathe dirtier or cleaner air than your ${c?.myAqi ?? aqi}.`,
      ],
      actions: [aqi >= 201 ? 'Your air is unhealthy — mask up outdoors.' : aqi >= 101 ? 'Sensitive members should limit outdoor exertion.' : 'Air is acceptable for normal activity.'],
      watch: null,
      degraded: true,
    }
  }

  return {
    headline: aqi >= 201 ? 'Unhealthy air is dominating the day' : aqi >= 101 ? 'Moderate-to-poor air needs light planning' : 'Clean air day',
    points: [
      `${loc} sits at AQI ${aqi} (${cat})${b.dominant ? `, driven by ${b.dominant}` : ''}.`,
      worsening ? 'The next hours trend worse — tighten outdoor plans through the day.' : 'Trend is stable or improving — normal routines are fine.',
      b.weekly ?? 'Check the weekly rhythm chart for the daily peak pattern.',
    ],
    actions: [
      b.bestWindow ? `Use the ${b.bestWindow} window for errands and ventilation.` : 'Recheck the dashboard before evening plans.',
      aqi >= 201 ? 'Masks outdoors and purifiers indoors today.' : aqi >= 101 ? 'Keep intense workouts indoors.' : 'Enjoy the clean air.',
    ],
    watch: null,
    degraded: true,
  }
}

/* ---------------- cache key ---------------- */

function hashString(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

export function insightCacheKey(body: InsightBody): string {
  return [
    'ins', // NLP-first by design — no provider scope needed; stable across key rotations
    body.mode,
    body.location ?? 'unknown',
    Math.round((body.aqi ?? 0) / 25), // AQI band — small changes don't bust the cache
    hashString(`${body.trend ?? ''}|${body.bestWindow ?? ''}|${JSON.stringify(body.members ?? [])}|${JSON.stringify(body.compare ?? {})}`),
    aiTimeBucket(), // 3-hour AI refresh period
  ].join(':')
}

/** AI refresh period: 2.5 h base + 0-30 min deterministic per-key jitter. */
const TTL_BASE_MS = 150 * 60_000
const TTL_JITTER_MS = 30 * 60_000
const STALE_MS = 24 * 60 * 60_000

export interface ResolvedInsight extends InsightResult {
  cached?: boolean
  stale?: boolean
  source?: string
}

/**
 * Resolve one insight: NLP-FIRST BY DESIGN — summaries must never consume
 * model quota (the deterministic grounded engine answers directly), with the
 * same subtle-TTL caching as before so repeat readers are instant.
 *
 * v4.11: personalised (mode=health with members) results are persisted with
 * the owner's uid — the RAG chunk is private to that account; AND the
 * persisted copy is written only when the value was freshly computed, not on
 * every cache hit (a hit used to cost one DB write per request).
 */
export async function resolveInsight(body: InsightBody): Promise<ResolvedInsight> {
  const key = insightCacheKey(body)
  const ttlMs = subtleTtlMs(key, TTL_BASE_MS, TTL_JITTER_MS)

  const { value, state } = await cached<InsightResult>(key, {
    ttlMs,
    staleMs: STALE_MS,
    fn: async () => {
      const nlp = fallback(body)
      return {
        headline: nlp.headline,
        points: nlp.points,
        actions: nlp.actions,
        watch: nlp.watch,
        model: 'AERO Lite (NLP)',
      }
    },
  })

  // persist for every later reader (other instances, cold starts, cron) —
  // ONLY on a fresh computation; a cache hit must not pay a DB write.
  // Personalised results (family names inside) are OWNER-SCOPED in the store.
  if (state !== 'hit') {
    const ownerUid = body.members?.length ? body.ownerUid ?? null : null
    void writeAiEntry(key, JSON.stringify(value), { model: value.model, ownerUid }).catch(() => undefined)
  }
  return { ...value, cached: state === 'hit', source: state === 'hit' ? 'memory' : 'nlp' }
}
