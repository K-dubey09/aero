'use client'

/**
 * AeroGuard home page — the app shell facade. Owns all client state
 * (location, live air-quality data, session, saved places, family roster,
 * alert config), the loading / soft-refresh / hard-refresh pipelines, the
 * threshold-alert watcher and the family handlers; the header, main section
 * and footer render via the sibling page-header / page-main / page-footer
 * files (pure helpers live in page-helpers.ts). Public contract unchanged:
 * default `Home` export for the Next.js App Router.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useTheme } from 'next-themes'
import { toast } from 'sonner'
import ShareDialog from '@/components/airq/share-dialog'
import ChatPanel from '@/components/airq/chat-panel'
import AuthDialog from '@/components/airq/auth-dialog'
import { CITIES } from '@/lib/aqi'
import { locationKey, type AirQualityData, type LocationSel, type MemberProfileInput } from '@/lib/airq-types'
import { apiDelete, apiGet, apiPost, apiPut, ApiError, requestRaw } from '@/lib/api/client'
import { endpoints } from '@/lib/api/endpoints'
import { assessFamily, type MemberProfile } from '@/lib/health'
import { fetchSession, fetchSavedPlaces, logout, savePlace, type SavedPlace, type SessionUser } from '@/lib/auth-client'
import {
  AlertConfig, loadAlertConfig, loadLastAlertStamp, loadLocation, saveAlertConfig,
  saveLastAlertStamp, saveLocation, useNow,
} from '@/lib/airq-client'
import { Bot } from 'lucide-react'
import { AppHeader } from './page-header'
import { AppMain } from './page-main'
import { AppFooter } from './page-footer'
import { REFRESH_MS, buildBriefingInput, type View } from './page-helpers'
import type { BriefingInput } from '@/components/airq/brief-card'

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
      const j = await apiGet<{ members?: MemberProfile[] }>(endpoints.family())
      setMembers(j?.members ?? [])
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) { setMembers([]); return }
      /* optional */
    }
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
  const load = useCallback(async (location: LocationSel, silent = false) => {
    const key = locationKey(location)
    loadRef.current = key
    if (!silent) setLoading(true)
    setError(null)
    try {
      let res = await requestRaw(endpoints.airQualityForLocation(location))
      // one silent retry — recovers cold-start / transient 5xx without flashing an error
      if (res.status >= 500) {
        await new Promise((r) => setTimeout(r, 600))
        res = await requestRaw(endpoints.airQualityForLocation(location))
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
      const res = await requestRaw(endpoints.airQualityForLocation(loc, '1'))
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
      const res = await requestRaw(endpoints.airQualityForLocation(loc, 'hard'), { timeoutMs: 30_000 })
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
    const j = await apiPost<{ member?: MemberProfile }>(endpoints.family(), f).catch(() => null)
    const created = j?.member
    if (created) setMembers((m) => [...m, created])
  }
  const updateMember = async (id: string, f: MemberProfileInput) => {
    const j = await apiPut<{ member?: MemberProfile }>(endpoints.family(), { id, ...f }).catch(() => null)
    const updated = j?.member
    if (updated) setMembers((m) => m.map((x) => (x.id === id ? updated : x)))
  }
  const deleteMember = async (id: string) => {
    await apiDelete(endpoints.familyDelete(id)).catch(() => { /* roster update is local-first */ })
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

  const briefingInput: BriefingInput | null = useMemo(() => buildBriefingInput(data, members), [data, members])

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

      <AppHeader
        data={data}
        loc={loc}
        savedPlaces={savedPlaces}
        members={members}
        alertCfg={alertCfg}
        loading={loading}
        hardBusy={hardBusy}
        user={user}
        theme={theme}
        view={view}
        familyBanner={familyBanner}
        changeLocation={changeLocation}
        onAlertCfgChange={onAlertCfgChange}
        onSignOut={onSignOut}
        onOpenSignIn={() => setAuthOpen(true)}
        onOpenChat={() => setChatOpen(true)}
        onShare={() => setShareOpen(true)}
        onSoftRefresh={softRefresh}
        onHardRefresh={hardRefresh}
        onToggleTheme={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
        onViewChange={setView}
      />

      <AppMain
        error={error}
        loading={loading}
        data={data}
        view={view}
        members={members}
        user={user}
        briefingInput={briefingInput}
        hardBusy={hardBusy}
        now={now}
        onRetry={() => load(loc)}
        onOpenChat={() => setChatOpen(true)}
        onOpenSignIn={() => setAuthOpen(true)}
        addMember={addMember}
        updateMember={updateMember}
        deleteMember={deleteMember}
        onSoftRefresh={softRefresh}
        onHardRefresh={hardRefresh}
      />

      <AppFooter />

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
