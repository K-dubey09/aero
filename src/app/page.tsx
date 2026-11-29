'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { useTheme } from 'next-themes'
import { toast } from 'sonner'
import { BrandLockup } from '@/components/airq/logo'
import LocationPicker from '@/components/airq/location-picker'
import AlertsMenu from '@/components/airq/alerts-menu'
import ShareDialog from '@/components/airq/share-dialog'
import ChatPanel from '@/components/airq/chat-panel'
import AuthDialog from '@/components/airq/auth-dialog'
import UserMenu from '@/components/airq/user-menu'
import Dashboard from '@/components/airq/dashboard'
import ForecastView from '@/components/airq/forecast-view'
import CompareView from '@/components/airq/compare-view'
import HealthView from '@/components/airq/health-view'
import InsightsView from '@/components/airq/insights-view'
import { BriefingInput } from '@/components/airq/brief-card'
import { CITIES, textOnCategory } from '@/lib/aqi'
import { locationKey, locationParams, type AirQualityData, type LocationSel, type MemberProfileInput } from '@/lib/airq-types'
import { assessFamily, type MemberProfile } from '@/lib/health'
import { fetchSession, fetchSavedPlaces, logout, savePlace, type SavedPlace, type SessionUser } from '@/lib/auth-client'
import {
  AlertConfig, loadAlertConfig, loadLastAlertStamp, loadLocation, saveAlertConfig,
  saveLastAlertStamp, saveLocation, timeAgo, useNow,
} from '@/lib/airq-client'
import {
  AlertTriangle, Bot, Compass, Gauge, HeartPulse, LineChart, Moon, MoreVertical, RefreshCw,
  Share2, Sparkles, Sun, TriangleAlert, Users, Zap,
} from 'lucide-react'

type View = 'dashboard' | 'forecast' | 'compare' | 'health' | 'insights'

const TABS: Array<{ key: View; label: string; icon: React.ReactNode }> = [
  { key: 'dashboard', label: 'Dashboard', icon: <Gauge className="h-4 w-4" aria-hidden /> },
  { key: 'forecast', label: 'Forecast', icon: <LineChart className="h-4 w-4" aria-hidden /> },
  { key: 'compare', label: 'Compare', icon: <Compass className="h-4 w-4" aria-hidden /> },
  { key: 'health', label: 'Health', icon: <HeartPulse className="h-4 w-4" aria-hidden /> },
  { key: 'insights', label: 'Insights', icon: <Sparkles className="h-4 w-4" aria-hidden /> },
]

const REFRESH_MS = 10 * 60 * 1000

export default function Home() {
  const { theme, setTheme } = useTheme()
  const [loc, setLoc] = useState<LocationSel>({ kind: 'city', id: 'delhi', name: 'Delhi', region: 'Delhi NCT' })
  const [data, setData] = useState<AirQualityData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<View>('dashboard')
  const [members, setMembers] = useState<MemberProfile[]>([])
  const [chatOpen, setChatOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [alertCfg, setAlertCfg] = useState<AlertConfig>({ enabled: false, threshold: 200 })
  const [user, setUser] = useState<SessionUser | null>(null)
  const [savedPlaces, setSavedPlaces] = useState<SavedPlace[]>([])
  const [authOpen, setAuthOpen] = useState(false)
  const loadRef = useRef('')
  const now = useNow(15000)

  /* ---------- session ---------- */
  const refreshFamily = useCallback(async () => {
    try {
      const res = await fetch('/api/family', { cache: 'no-store' })
      if (res.status === 401) { setMembers([]); return }
      const j = await res.json()
      setMembers(j.members ?? [])
    } catch { /* optional */ }
  }, [])

  const loadSavedPlaces = useCallback(async () => {
    setSavedPlaces(await fetchSavedPlaces())
  }, [])

  /* ---------- init ---------- */
  useEffect(() => {
    const savedLoc = loadLocation()
    if (savedLoc) setLoc(savedLoc)
    setAlertCfg(loadAlertConfig())
    fetchSession().then((u) => {
      setUser(u)
      if (u) {
        void refreshFamily()
        void loadSavedPlaces()
      }
    })
  }, [refreshFamily, loadSavedPlaces])

  const onAuthed = useCallback((u: SessionUser) => {
    setUser(u)
    void refreshFamily()
    void loadSavedPlaces()
  }, [refreshFamily, loadSavedPlaces])

  const onSignOut = useCallback(async () => {
    await logout()
    setUser(null)
    setMembers([])
    setSavedPlaces([])
    toast.success('Signed out — your family data is safe and private')
  }, [])

  /* ---------- data loading ---------- */
  /** fetch with a hard client timeout — a stalled response can't hang the UI forever */
  const fetchCapped = async (url: string, ms = 22_000): Promise<Response> => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), ms)
    try {
      return await fetch(url, { signal: ctrl.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  const load = useCallback(async (location: LocationSel, silent = false) => {
    const key = locationKey(location)
    loadRef.current = key
    if (!silent) setLoading(true)
    setError(null)
    try {
      let res = await fetchCapped(`/api/air-quality?${locationParams(location)}`)
      // one silent retry — recovers cold-start / transient 5xx without flashing an error
      if (res.status >= 500) {
        await new Promise((r) => setTimeout(r, 600))
        res = await fetchCapped(`/api/air-quality?${locationParams(location)}`)
      }
      const json = await res.json()
      if (loadRef.current !== key) return
      if (!res.ok || json.error) throw new Error(json.error ?? 'Failed to load air quality')
      setData(json as AirQualityData)
    } catch (e) {
      if (loadRef.current !== key) return
      const msg = e instanceof Error ? e.message : 'Failed to load air quality'
      setError(
        /abort/i.test(msg)
          ? 'The server took too long to respond — tap Retry, it usually works right away.'
          : msg,
      )
      if (!silent) setData(null)
    } finally {
      if (loadRef.current === key) setLoading(false)
    }
  }, [])

  useEffect(() => {
    load(loc)
    const t = setInterval(() => load(loc, true), REFRESH_MS)
    return () => clearInterval(t)
  }, [loc, load])

  /* ---------- refresh / hard refresh (both buttons, both work) ---------- */
  const [hardBusy, setHardBusy] = useState(false)

  /** Refresh — re-ask the BACKEND; the store answers from its cache and
   *  revalidates itself in the background. Never touches the upstream APIs. */
  const softRefresh = useCallback(async () => {
    const key = locationKey(loc)
    loadRef.current = key
    setLoading(true)
    setError(null)
    try {
      const res = await fetchCapped(`/api/air-quality?${locationParams(loc)}&refresh=1`)
      const json = await res.json()
      if (loadRef.current !== key) return
      if (!res.ok || json.error) throw new Error(json.error ?? 'Refresh failed')
      setData(json as AirQualityData)
      toast.success('Served from the backend store — background refresh scheduled')
    } catch (e) {
      if (loadRef.current !== key) return
      toast.error(e instanceof Error ? e.message : 'Refresh failed')
    } finally {
      if (loadRef.current === key) setLoading(false)
    }
  }, [loc])

  /** Hard Refresh — the BACKEND re-pulls the source, updates its own database
   *  for this location, then the frontend shows the freshly stored snapshot. */
  const hardRefresh = useCallback(async () => {
    const key = locationKey(loc)
    loadRef.current = key
    setHardBusy(true)
    setError(null)
    try {
      const res = await fetchCapped(`/api/air-quality?${locationParams(loc)}&refresh=hard`, 30_000)
      const json = await res.json()
      if (loadRef.current !== key) return
      if (!res.ok || json.error) throw new Error(json.error ?? 'Hard refresh failed')
      setData(json as AirQualityData)
      if (json.refreshed === 'hard-fallback') {
        toast.warning(json.refreshNote ?? 'Live fetch failed — serving the stored snapshot while the backend retries')
      } else {
        toast.success('Live data pulled from the source and stored in the backend')
      }
    } catch (e) {
      if (loadRef.current !== key) return
      toast.error(e instanceof Error ? e.message : 'Hard refresh failed')
    } finally {
      if (loadRef.current === key) setHardBusy(false)
    }
  }, [loc])

  const changeLocation = (l: LocationSel) => {
    setLoc(l)
    saveLocation(l)
    toast.success(`Now watching ${l.name}`)
    // signed-in users keep their places in the encrypted DB (private per account)
    if (user) {
      if (l.kind === 'city') {
        const c = CITIES.find((x) => x.id === l.id)
        if (c) void savePlace(l.name, c.lat, c.lon).then(loadSavedPlaces)
      } else {
        void savePlace(l.name, l.lat, l.lon).then(loadSavedPlaces)
      }
    }
  }

  const onAlertCfgChange = (cfg: AlertConfig) => {
    setAlertCfg(cfg)
    saveAlertConfig(cfg)
  }

  /* ---------- threshold alerting ---------- */
  useEffect(() => {
    if (!data || !alertCfg.enabled || data.aqi == null) return // no readings → never alert (no data is not clean air)
    if (data.aqi < alertCfg.threshold) return
    const stamp = `${locationKey(loc)}:${new Date().toISOString().slice(0, 13)}`
    if (loadLastAlertStamp() === stamp) return
    saveLastAlertStamp(stamp)
    const body = `${data.city.name} is at AQI ${data.aqi} (${data.category.label}). Threshold: ${alertCfg.threshold}.`
    if ('Notification' in window && Notification.permission === 'granted') {
      try { new Notification('AeroGuard alert', { body }) } catch { /* noop */ }
    }
    toast.error(body, { duration: 8000 })
  }, [data, alertCfg, loc])

  /* ---------- family handlers ---------- */
  const addMember = async (f: MemberProfileInput) => {
    const res = await fetch('/api/family', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f),
    })
    const j = await res.json()
    if (j.member) setMembers((m) => [...m, j.member])
  }
  const updateMember = async (id: string, f: MemberProfileInput) => {
    const res = await fetch('/api/family', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ...f }),
    })
    const j = await res.json()
    if (j.member) setMembers((m) => m.map((x) => (x.id === id ? j.member : x)))
  }
  const deleteMember = async (id: string) => {
    await fetch(`/api/family?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
    setMembers((m) => m.filter((x) => x.id !== id))
  }

  /* ---------- derived ---------- */
  const familyBanner = useMemo(() => {
    if (!user || !data || members.length === 0) return null
    return assessFamily(members, data.aqi, data.bestWindow?.pretty ?? null, {
      worsening: data.trend.direction === 'worsening',
      pm25: data.pollutants.find((p) => p.key === 'pm25')?.value ?? null,
    }).banner
  }, [user, data, members])

  const briefingInput: BriefingInput | null = useMemo(() => {
    if (!data) return null
    const p = data.pollutants
    return {
      location: `${data.city.name}${data.city.region ? ', ' + data.city.region : ''}`,
      aqi: data.aqi,
      category: data.category.label,
      dominant: data.dominant?.name ?? 'unknown',
      readings: p
        .filter((x): x is typeof x & { value: number } => x.value != null)
        .map((x) => `${x.name} ${x.key === 'co' ? x.value.toFixed(1) : Math.round(x.value)}${x.unit}`)
        .join(', '),
      weather: [
        data.weather.temperature != null ? `${Math.round(data.weather.temperature)}°C` : null,
        data.weather.humidity != null ? `${data.weather.humidity}% RH` : null,
        data.weather.windSpeed != null ? `wind ${data.weather.windSpeed.toFixed(1)} km/h` : null,
        data.weather.precipitation != null && data.weather.precipitation > 0 ? 'rain falling' : 'no rain',
      ].filter(Boolean).join(', '),
      dispersion: data.analysis.dispersion.note,
      trend: `${data.trend.direction} (${data.trend.deltaPct > 0 ? '+' : ''}${data.trend.deltaPct}% vs past 6h)`,
      bestWindow: data.bestWindow?.pretty ?? null,
      past24h: (() => {
        const p = data.hourly.slice(Math.max(0, data.nowIndex - 24), data.nowIndex + 1).filter((h) => h.aqi != null)
        if (!p.length) return 'mean AQI unavailable (no readings)'
        return `mean AQI ${Math.round(p.reduce((s, h) => s + (h.aqi as number), 0) / p.length)}`
      })(),
      next24h: (() => {
        const f = data.hourly.slice(data.nowIndex + 1, data.nowIndex + 25).filter((h) => h.aqi != null)
        if (!f.length) return 'unavailable'
        const mean = Math.round(f.reduce((s, h) => s + (h.aqi as number), 0) / f.length)
        const max = Math.max(...f.map((h) => h.aqi as number))
        return `mean ${mean}, peak ${max}`
      })(),
      weekly: data.analysis.weekly.peakNote,
      whoNote: (() => {
        const w = data.analysis.who.filter((x) => x.ratio != null).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0))[0]
        return w && w.ratio != null ? `${w.name} at ${w.ratio.toFixed(1)}× the WHO guideline` : ''
      })(),
      activities: data.analysis.activities.map((a) => `${a.key} ${a.verdictLabel}`).join(', '),
      members: members.length
        ? members.map((m) => `${m.name} (${m.ageGroup}${m.conditions && m.conditions !== 'none' ? ', ' + m.conditions.split(',').join(', ') : ''}${m.locLabel ? `, at ${m.locLabel === 'My location' ? 'your location' : m.locLabel}` : ''}, ~${m.outdoorHours ?? 2}h outdoors)`).join('; ')
        : undefined,
    }
  }, [data, members])

  /* ---------- render ---------- */
  return (
    <div className="flex min-h-svh flex-col bg-background">
      {/* ambient glow */}
      <div
        className="pointer-events-none fixed inset-x-0 top-0 h-[420px] opacity-60 transition-colors duration-1000"
        style={{
          background: data
            ? `radial-gradient(60% 100% at 50% 0%, ${data.category.hex}14 0%, transparent 70%)`
            : 'radial-gradient(60% 100% at 50% 0%, #2dd4a712 0%, transparent 70%)',
        }}
        aria-hidden
      />

      {/* header */}
      <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur-xl supports-[backdrop-filter]:bg-background/60">
        <div className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-3 min-w-0 shrink-0">
            <BrandLockup />
            {data && (
              <Badge
                className="hidden md:inline-flex border-0 ml-2 mono"
                style={{ background: data.category.hex, color: textOnCategory(data.category.hex) }}
                title={data.category.summary}
              >
                {data.aqi != null ? `AQI ${data.aqi}` : 'No data'} · {data.category.label}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1.5 min-w-0">
            <LocationPicker value={loc} onChange={changeLocation} savedPlaces={savedPlaces} />
            <AlertsMenu config={alertCfg} onChange={onAlertCfgChange} currentAqi={data?.aqi ?? null} locationName={data?.city.name ?? loc.name} user={Boolean(user)} />
            <UserMenu user={user} onOpenSignIn={() => setAuthOpen(true)} onSignOut={onSignOut} />
            {/* secondary actions collapse into an overflow menu on phones so
                the header can never push the page wider than the screen */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon" className="h-9 w-9 sm:hidden shrink-0" aria-label="More actions">
                  <MoreVertical className="h-4 w-4" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuItem onClick={() => setShareOpen(true)} disabled={!data}>
                  <Share2 className="h-4 w-4 mr-2" aria-hidden /> Share AQI card
                </DropdownMenuItem>
                <DropdownMenuItem onClick={softRefresh} disabled={!data}>
                  <RefreshCw className={`h-4 w-4 mr-2 ${loading ? 'animate-spin' : ''}`} aria-hidden /> Refresh
                </DropdownMenuItem>
                <DropdownMenuItem onClick={hardRefresh} disabled={!data || hardBusy}>
                  <Zap className={`h-4 w-4 mr-2 ${hardBusy ? 'animate-pulse' : ''}`} aria-hidden /> Hard refresh
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
                  {theme === 'dark'
                    ? <><Sun className="h-4 w-4 mr-2" aria-hidden /> Light mode</>
                    : <><Moon className="h-4 w-4 mr-2" aria-hidden /> Dark mode</>}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button variant="outline" size="icon" className="hidden h-9 w-9 sm:inline-flex" onClick={() => setShareOpen(true)} aria-label="Share AQI card" disabled={!data}>
              <Share2 className="h-4 w-4" aria-hidden />
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="hidden h-9 w-9 sm:inline-flex"
              onClick={softRefresh}
              aria-label="Refresh from the backend store"
              title="Refresh — re-ask the backend store (upstream untouched)"
              disabled={!data}
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="hidden h-9 w-9 sm:inline-flex"
              onClick={hardRefresh}
              aria-label="Hard refresh — pull live data from the source"
              title="Hard Refresh — the backend re-fetches the source, updates its database, then serves it"
              disabled={!data || hardBusy}
            >
              <Zap className={`h-4 w-4 ${hardBusy ? 'animate-pulse' : ''}`} aria-hidden />
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="hidden h-9 w-9 sm:inline-flex"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              aria-label="Toggle theme"
            >
              <Moon className="h-4 w-4 dark:hidden" aria-hidden />
              <Sun className="hidden h-4 w-4 dark:block" aria-hidden />
            </Button>
            <Button size="sm" onClick={() => setChatOpen(true)} className="gap-1.5 shrink-0" aria-label="Ask AERO">
              <Bot className="h-4 w-4" aria-hidden />
              <span className="hidden sm:inline">Ask AERO</span>
            </Button>
          </div>
        </div>

        {/* nav tabs */}
        <nav className="border-t" aria-label="Views">
          <div className="mx-auto flex w-full max-w-7xl items-center gap-1 overflow-x-auto px-4 sm:px-6 scroll-slim" role="tablist">
            {TABS.map((t) => {
              const active = view === t.key
              return (
                <button
                  key={t.key}
                  role="tab"
                  aria-selected={active}
                  onClick={() => setView(t.key)}
                  className={`relative flex items-center gap-2 px-3 py-2.5 text-sm transition-colors whitespace-nowrap ${active ? 'text-foreground font-semibold' : 'text-muted-foreground hover:text-foreground'}`}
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

      {/* main */}
      <main id="main" tabIndex={-1} className="relative mx-auto w-full max-w-7xl flex-1 px-4 py-5 sm:px-6 sm:py-7 focus:outline-none">
        {error && (
          <div className="mb-5 flex flex-wrap items-center gap-3 rounded-2xl border border-destructive/40 bg-destructive/10 p-4">
            <AlertTriangle className="h-5 w-5 text-destructive" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-destructive">Could not load air quality</p>
              <p className="text-xs text-muted-foreground mt-0.5">{error}</p>
            </div>
            <Button variant="outline" size="sm" onClick={() => load(loc)}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Retry
            </Button>
          </div>
        )}

        {loading && !data ? (
          <div className="grid gap-4 lg:grid-cols-2">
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
                  onOpenChat={() => setChatOpen(true)}
                  onOpenSignIn={() => setAuthOpen(true)}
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
                  onOpenSignIn={() => setAuthOpen(true)}
                  onAdd={addMember}
                  onUpdate={updateMember}
                  onDelete={deleteMember}
                />
              )}
              {view === 'insights' && <InsightsView data={data} briefingInput={briefingInput} onOpenChat={() => setChatOpen(true)} />}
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
              onClick={softRefresh}
              aria-label="Refresh now"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} aria-hidden /> refresh
            </button>
            <button
              className="flex items-center gap-1 hover:text-foreground"
              onClick={hardRefresh}
              aria-label="Hard refresh"
              disabled={hardBusy}
            >
              <Zap className={`h-3 w-3 ${hardBusy ? 'animate-pulse' : ''}`} aria-hidden /> hard refresh
            </button>
          </p>
        )}
      </main>

      {/* footer — sticky bottom */}
      <footer className="mt-auto border-t bg-background/60">
        <div className="mx-auto w-full max-w-7xl px-4 py-4 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
            <p className="leading-snug max-w-[560px]">
              Live model data: Open-Meteo (CAMS) · Index: CPCB National AQI · WHO 2021 guidelines.
              Guidance is informational, not medical advice. Readings are model-grid estimates — for regulatory decisions refer CPCB/SPCB monitors.
            </p>
            <p className="flex items-center gap-1.5 sm:whitespace-nowrap">
              <TriangleAlert className="h-3.5 w-3.5 text-primary" aria-hidden />
              AeroGuard AI — PromptWars submission · Air Quality Copilot
            </p>
          </div>
        </div>
      </footer>

      {/* floating chat button (mobile-friendly) */}
      {!chatOpen && (
        <Button
          size="icon"
          onClick={() => setChatOpen(true)}
          className="fixed bottom-5 right-5 z-40 h-12 w-12 rounded-full shadow-lg blip"
          aria-label="Open AERO chat"
          style={{ ['--glow-rgb' as string]: '45 212 167' }}
        >
          <Bot className="h-5 w-5" aria-hidden />
        </Button>
      )}

      <ChatPanel open={chatOpen} onOpenChange={setChatOpen} data={data} members={members} />
      <ShareDialog open={shareOpen} onOpenChange={setShareOpen} data={data} />
      <AuthDialog open={authOpen} onOpenChange={setAuthOpen} onAuthed={onAuthed} />
    </div>
  )
}
