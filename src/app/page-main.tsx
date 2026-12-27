'use client'

/**
 * Main content section of the AeroGuard home page — the load-error banner
 * with retry, the skeleton placeholder, the animated view switch between
 * dashboard / forecast / compare / health / insights, and the data-freshness
 * strip. Pure presentation: state slices and handlers come from page.tsx.
 */

import { AnimatePresence, motion } from 'framer-motion'
import dynamic from 'next/dynamic'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import Dashboard from '@/components/airq/dashboard'
import { CITIES } from '@/lib/aqi'
import { timeAgo } from '@/lib/airq-client'
import type { BriefingInput } from '@/components/airq/brief-card'
import type { AirQualityData, MemberProfileInput } from '@/lib/airq-types'
import type { MemberProfile } from '@/lib/health'
import type { SessionUser } from '@/lib/auth-client'
import { AlertTriangle, RefreshCw, Zap } from 'lucide-react'
import type { View } from './page-helpers'

/**
 * View-level code splitting (page-redesigner skill, performance.md §2): the
 * dashboard ships with the initial bundle; the other views load on first
 * visit, each behind a same-shape skeleton so nothing shifts. forecast-view
 * pulls recharts — the heaviest dependency in the app — so this keeps it off
 * the first-load JS entirely.
 */
function viewSkeleton() {
  return (
    <div className="grid gap-4 lg:grid-cols-2" role="status" aria-label="Loading view">
      <Skeleton className="h-[360px] rounded-2xl" />
      <Skeleton className="h-[200px] rounded-2xl" />
      <Skeleton className="h-[200px] rounded-2xl" />
    </div>
  )
}

const ForecastView = dynamic(() => import('@/components/airq/forecast-view'), { loading: viewSkeleton })
const CompareView = dynamic(() => import('@/components/airq/compare-view'), { loading: viewSkeleton })
const HealthView = dynamic(() => import('@/components/airq/health-view'), { loading: viewSkeleton })
const InsightsView = dynamic(() => import('@/components/airq/insights-view'), { loading: viewSkeleton })

interface Props {
  error: string | null
  loading: boolean
  data: AirQualityData | null
  view: View
  members: MemberProfile[]
  user: SessionUser | null
  briefingInput: BriefingInput | null
  hardBusy: boolean
  now: Date
  onRetry: () => void
  onOpenChat: () => void
  onOpenSignIn: () => void
  addMember: (f: MemberProfileInput) => Promise<void>
  updateMember: (id: string, f: MemberProfileInput) => Promise<void>
  deleteMember: (id: string) => Promise<void>
  onSoftRefresh: () => void
  onHardRefresh: () => void
}

export function AppMain({
  error, loading, data, view, members, user, briefingInput, hardBusy, now,
  onRetry, onOpenChat, onOpenSignIn, addMember, updateMember, deleteMember,
  onSoftRefresh, onHardRefresh,
}: Props) {
  return (
    <main id="main" tabIndex={-1} className="relative mx-auto w-full max-w-7xl flex-1 px-4 py-5 sm:px-6 sm:py-7 focus:outline-none">
      {error && (
        <div className="mb-5" role="alert">
          <div className="mx-auto max-w-xl rounded-2xl border border-destructive/40 bg-destructive/10 p-6 text-center">
            <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-destructive/15" aria-hidden>
              <AlertTriangle className="h-6 w-6 text-destructive" />
            </span>
            <p className="mt-3 text-base font-semibold text-destructive">Could not load air quality</p>
            <p className="mt-1 text-sm text-muted-foreground">{error}</p>
            <ul className="mx-auto mt-4 w-fit list-disc space-y-1 text-left text-xs leading-relaxed text-muted-foreground">
              <li>The data source may be unreachable or rate-limited right now.</li>
              <li>Saved places and settings are safe — only the live readings are affected.</li>
              <li>Auto-refresh keeps retrying every 10 minutes in the background.</li>
            </ul>
            <Button variant="outline" size="sm" className="mt-4" onClick={onRetry}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Retry now
            </Button>
          </div>
        </div>
      )}

      {loading && !data ? (
        <div className="grid gap-4 lg:grid-cols-2" role="status" aria-label="Loading air quality">
          <Skeleton className="h-[360px] rounded-2xl" />
          <Skeleton className="h-[360px] rounded-2xl" />
          <Skeleton className="h-[200px] rounded-2xl" />
          <Skeleton className="h-[200px] rounded-2xl" />
        </div>
      ) : data ? (
        <AnimatePresence mode="wait">
          <motion.div
            key={view}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.22 }}
          >
            {view === 'dashboard' && (
              <Dashboard
                data={data}
                members={members}
                briefingInput={briefingInput}
                onOpenChat={onOpenChat}
                onOpenSignIn={onOpenSignIn}
                signedIn={Boolean(user)}
              />
            )}
            {view === 'forecast' && <ForecastView data={data} />}
            {view === 'compare' && <CompareView data={data} />}
            {view === 'health' && (
              <HealthView
                data={data}
                members={members}
                user={user}
                onOpenSignIn={onOpenSignIn}
                onAdd={addMember}
                onUpdate={updateMember}
                onDelete={deleteMember}
              />
            )}
            {view === 'insights' && <InsightsView data={data} briefingInput={briefingInput} onOpenChat={onOpenChat} />}
          </motion.div>
        </AnimatePresence>
      ) : null}

      {/* data freshness strip */}
      {data && (
        <p className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-primary breathe" aria-hidden />
            live · {data.city.isCustom ? 'pinpoint grid' : 'city grid'} · updated {timeAgo(data.updatedAt, now)}
          </span>
          <span>backend auto-refresh every 10-15 min</span>
          <span>{CITIES.length} monitored cities + unlimited pinpoint locations</span>
          <button
            className="ml-auto flex items-center gap-1 hover:text-foreground"
            onClick={onSoftRefresh}
            aria-label="Refresh now"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} aria-hidden /> refresh
          </button>
          <button
            className="flex items-center gap-1 hover:text-foreground"
            onClick={onHardRefresh}
            aria-label="Hard refresh"
            disabled={hardBusy}
          >
            <Zap className={`h-3 w-3 ${hardBusy ? 'animate-pulse' : ''}`} aria-hidden /> hard refresh
          </button>
        </p>
      )}
    </main>
  )
}
