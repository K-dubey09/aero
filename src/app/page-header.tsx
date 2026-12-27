'use client'

/**
 * Sticky header of the AeroGuard home page — brand lockup, live AQI badge,
 * location picker, alerts + account menus, the refresh/share/theme action
 * cluster (which collapses into an overflow menu on phones) and the animated
 * view tabs. Pure presentation: state and handlers come from page.tsx.
 */

import { motion } from 'framer-motion'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { BrandLockup } from '@/components/airq/logo'
import LocationPicker from '@/components/airq/location-picker'
import AlertsMenu from '@/components/airq/alerts-menu'
import UserMenu from '@/components/airq/user-menu'
import { textOnCategory } from '@/lib/aqi'
import type { AlertConfig } from '@/lib/airq-client'
import type { AirQualityData, LocationSel } from '@/lib/airq-types'
import type { SavedPlace, SessionUser } from '@/lib/auth-client'
import type { MemberProfile } from '@/lib/health'
import {
  Bot, Compass, Gauge, HeartPulse, LineChart, MoreVertical, Moon, RefreshCw,
  Share2, Sparkles, Sun, Users, Zap,
} from 'lucide-react'
import type { View } from './page-helpers'

const TABS: Array<{ key: View; label: string; icon: React.ReactNode }> = [
  { key: 'dashboard', label: 'Dashboard', icon: <Gauge className="h-4 w-4" aria-hidden /> },
  { key: 'forecast', label: 'Forecast', icon: <LineChart className="h-4 w-4" aria-hidden /> },
  { key: 'compare', label: 'Compare', icon: <Compass className="h-4 w-4" aria-hidden /> },
  { key: 'health', label: 'Health', icon: <HeartPulse className="h-4 w-4" aria-hidden /> },
  { key: 'insights', label: 'Insights', icon: <Sparkles className="h-4 w-4" aria-hidden /> },
]

interface Props {
  data: AirQualityData | null
  loc: LocationSel
  savedPlaces: SavedPlace[]
  members: MemberProfile[]
  alertCfg: AlertConfig
  loading: boolean
  hardBusy: boolean
  user: SessionUser | null
  theme: string | undefined
  view: View
  familyBanner: string | null
  changeLocation: (l: LocationSel) => void
  onAlertCfgChange: (cfg: AlertConfig) => void
  onSignOut: () => void
  onOpenSignIn: () => void
  onOpenChat: () => void
  onShare: () => void
  onSoftRefresh: () => void
  onHardRefresh: () => void
  onToggleTheme: () => void
  onViewChange: (v: View) => void
}

export function AppHeader({
  data, loc, savedPlaces, members, alertCfg, loading, hardBusy, user, theme, view, familyBanner,
  changeLocation, onAlertCfgChange, onSignOut, onOpenSignIn, onOpenChat, onShare,
  onSoftRefresh, onHardRefresh, onToggleTheme, onViewChange,
}: Props) {
  return (
    <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur-xl supports-[backdrop-filter]:bg-background/60">
      <div className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
        <div className="flex items-center gap-3 min-w-0 shrink-0">
          <BrandLockup />
          {data && (
            <Badge
              className="hidden md:inline-flex border-0 ml-3 px-3 mono"
              style={{
                background: data.category.hex,
                color: textOnCategory(data.category.hex),
                boxShadow: `0 0 16px ${data.category.hex}59`,
              }}
              title={data.category.summary}
            >
              {data.aqi != null ? `AQI ${data.aqi}` : 'No data'} · {data.category.label}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1.5 min-w-0">
          <LocationPicker value={loc} onChange={changeLocation} savedPlaces={savedPlaces} />
          <AlertsMenu config={alertCfg} onChange={onAlertCfgChange} currentAqi={data?.aqi ?? null} locationName={data?.city.name ?? loc.name} user={Boolean(user)} />
          <UserMenu user={user} onOpenSignIn={onOpenSignIn} onSignOut={onSignOut} />
          {/* secondary actions collapse into an overflow menu on phones so
              the header can never push the page wider than the screen */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" className="h-9 w-9 sm:hidden shrink-0" aria-label="More actions">
                <MoreVertical className="h-4 w-4" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onClick={onShare} disabled={!data}>
                <Share2 className="h-4 w-4 mr-2" aria-hidden /> Share AQI card
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onSoftRefresh} disabled={!data}>
                <RefreshCw className={`h-4 w-4 mr-2 ${loading ? 'animate-spin' : ''}`} aria-hidden /> Refresh
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onHardRefresh} disabled={!data || hardBusy}>
                <Zap className={`h-4 w-4 mr-2 ${hardBusy ? 'animate-pulse' : ''}`} aria-hidden /> Hard refresh
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={onToggleTheme}>
                {theme === 'dark'
                  ? <><Sun className="h-4 w-4 mr-2" aria-hidden /> Light mode</>
                  : <><Moon className="h-4 w-4 mr-2" aria-hidden /> Dark mode</>}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {/* one segmented control instead of four floating ghost buttons —
              secondary actions read as a group (layout-patterns: related
              controls share a container) */}
          <div className="hidden sm:flex items-center shrink-0 rounded-md border overflow-hidden divide-x divide-border bg-background/40">
            <Button variant="ghost" size="icon" className="h-9 w-9 rounded-none border-0" onClick={onShare} aria-label="Share AQI card" disabled={!data}>
              <Share2 className="h-4 w-4" aria-hidden />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 rounded-none border-0"
              onClick={onSoftRefresh}
              aria-label="Refresh from the backend store"
              title="Refresh — re-ask the backend store (upstream untouched)"
              disabled={!data}
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 rounded-none border-0"
              onClick={onHardRefresh}
              aria-label="Hard refresh — pull live data from the source"
              title="Hard Refresh — the backend re-fetches the source, updates its database, then serves it"
              disabled={!data || hardBusy}
            >
              <Zap className={`h-4 w-4 ${hardBusy ? 'animate-pulse' : ''}`} aria-hidden />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 rounded-none border-0"
              onClick={onToggleTheme}
              aria-label="Toggle theme"
            >
              <Moon className="h-4 w-4 dark:hidden" aria-hidden />
              <Sun className="hidden h-4 w-4 dark:block" aria-hidden />
            </Button>
          </div>
          <Button size="sm" onClick={onOpenChat} className="gap-1.5 shrink-0" aria-label="Ask AERO">
            <Bot className="h-4 w-4" aria-hidden />
            <span className="hidden sm:inline">Ask AERO</span>
          </Button>
        </div>
      </div>

      {/* nav tabs */}
      <nav className="border-t" aria-label="Views">
        <div className="mx-auto flex w-full max-w-7xl items-center gap-2 overflow-x-auto px-4 sm:px-6 scroll-slim" role="tablist">
          {TABS.map((t) => {
            const active = view === t.key
            return (
              <button
                key={t.key}
                role="tab"
                aria-selected={active}
                onClick={() => onViewChange(t.key)}
                className={`relative flex items-center gap-2 px-4 py-2 text-sm font-medium transition-colors whitespace-nowrap rounded-lg ${active ? 'text-foreground font-semibold bg-primary/15' : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'}`}
              >
                {t.icon}
                {t.label}
                {active && (
                  <motion.span layoutId="nav-underline" className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-primary" aria-hidden />
                )}
              </button>
            )
          })}
          {data && members.length > 0 && familyBanner && (
            <span className="ml-auto hidden lg:flex items-center gap-2 text-xs text-muted-foreground py-1 whitespace-nowrap">
              <Users className="h-3.5 w-3.5 text-primary" aria-hidden />
              <span className="max-w-[420px] truncate">{familyBanner}</span>
            </span>
          )}
        </div>
      </nav>
    </header>
  )
}
