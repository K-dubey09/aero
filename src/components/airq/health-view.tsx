'use client'

import { useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { toast } from 'sonner'
import { CONDITION_META, AGE_GROUP_META, assessFamily, type AgeGroup, type Condition, type MemberProfile } from '@/lib/health'
import { ACTIVITY_META, type ActivityKey } from '@/lib/analytics'
import type { AirQualityData, MemberProfileInput } from '@/lib/airq-types'
import type { SessionUser } from '@/lib/auth-client'
import AiInsightCard from './ai-insight-card'
import {
  Activity, Baby, Bike, Clock3, Crosshair, EyeOff, Footprints, GraduationCap, Heart,
  HeartPulse, Home, Loader2, Lock, MapPin, Pencil, PersonStanding, Plus, Search, ShieldCheck,
  Trash2, Tent, UserRound, Wind, X,
} from 'lucide-react'

const AGE_ORDER: AgeGroup[] = ['child', 'teen', 'adult', 'senior']
const AGE_ICON: Record<AgeGroup, React.ReactNode> = {
  child: <Baby className="h-3.5 w-3.5" aria-hidden />,
  teen: <GraduationCap className="h-3.5 w-3.5" aria-hidden />,
  adult: <UserRound className="h-3.5 w-3.5" aria-hidden />,
  senior: <PersonStanding className="h-3.5 w-3.5" aria-hidden />,
}
const CONDITIONS: Condition[] = ['asthma', 'lung', 'heart', 'pregnancy', 'allergy']
const ACTIVITY_ICON: Record<ActivityKey, React.ReactNode> = {
  run: <PersonStanding className="h-4 w-4" aria-hidden />,
  walk: <Footprints className="h-4 w-4" aria-hidden />,
  cycle: <Bike className="h-4 w-4" aria-hidden />,
  kids: <Baby className="h-4 w-4" aria-hidden />,
  sport: <Tent className="h-4 w-4" aria-hidden />,
  senior: <PersonStanding className="h-4 w-4" aria-hidden />,
}

interface Draft {
  id?: string
  name: string
  ageGroup: AgeGroup
  conditions: Condition[]
  outdoorHours: number
  outdoorHabits: string
  locLabel: string
  locLat: number | null
  locLon: number | null
  alertThreshold: number | null
}

const emptyDraft: Draft = { name: '', ageGroup: 'adult', conditions: [], outdoorHours: 2, outdoorHabits: '', locLabel: '', locLat: null, locLon: null, alertThreshold: null }

interface GeoResult { id: string; name: string; region: string; country: string; lat: number; lon: number }

/** Location editor inside the member dialog: search any place, GPS, or clear. */
function MemberLocationPicker({ draft, setLocal }: { draft: Draft; setLocal: (fn: (d: Draft) => Draft) => void }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<GeoResult[]>([])
  const [searching, setSearching] = useState(false)
  const [gpsBusy, setGpsBusy] = useState(false)
  const [openList, setOpenList] = useState(false)

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) { setResults([]); return }
    setSearching(true)
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`)
        const json = (await res.json()) as { results?: GeoResult[] }
        setResults(Array.isArray(json.results) ? json.results.slice(0, 6) : [])
        setOpenList(true)
      } catch {
        setResults([])
      } finally {
        setSearching(false)
      }
    }, 400)
    return () => clearTimeout(t)
  }, [query])

  const useGps = () => {
    if (!('geolocation' in navigator)) { toast.error('Geolocation is not available in this browser.'); return }
    setGpsBusy(true)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocal((d) => ({ ...d, locLabel: 'My location', locLat: Number(pos.coords.latitude.toFixed(4)), locLon: Number(pos.coords.longitude.toFixed(4)) }))
        setGpsBusy(false)
        toast.success('Location locked — the server will resolve the exact locality')
      },
      () => { setGpsBusy(false); toast.error('Location permission denied — search for the place instead') },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 300000 },
    )
  }

  const hasLocation = draft.locLat != null && draft.locLon != null

  return (
    <div>
      <p className="text-sm font-medium mb-1.5">
        Member&apos;s location <span className="text-muted-foreground font-normal">(optional — unlocks advice for the air THEY breathe)</span>
      </p>
      {hasLocation ? (
        <div className="flex items-center gap-2 rounded-lg border border-primary/40 bg-primary/5 px-3 py-2">
          <MapPin className="h-4 w-4 shrink-0 text-primary" aria-hidden />
          <span className="text-sm truncate flex-1">
            {draft.locLabel === 'My location' ? 'My location (resolved on save)' : draft.locLabel}
            <span className="ml-2 text-[11px] text-muted-foreground mono">{draft.locLat?.toFixed(3)}, {draft.locLon?.toFixed(3)}</span>
          </span>
          <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => setLocal((d) => ({ ...d, locLabel: '', locLat: null, locLon: null }))} aria-label="Clear member location">
            <X className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </div>
      ) : (
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onFocus={() => { if (results.length) setOpenList(true) }}
            onBlur={() => setTimeout(() => setOpenList(false), 180)}
            placeholder="Search their city / locality…"
            className="pl-8 h-9"
            aria-label="Search member location"
          />
          {openList && (results.length > 0 || searching) && (
            <div className="absolute z-20 mt-1 w-full rounded-lg border bg-popover shadow-lg overflow-hidden">
              {searching && <p className="px-3 py-2 text-xs text-muted-foreground">Searching…</p>}
              {results.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setLocal((d) => ({ ...d, locLabel: [g.name, g.region].filter(Boolean).join(', '), locLat: g.lat, locLon: g.lon }))
                    setOpenList(false)
                    setQuery('')
                    setResults([])
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent"
                >
                  <MapPin className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden />
                  <span className="truncate">{g.name}</span>
                  <span className="ml-auto text-[11px] text-muted-foreground truncate">{g.region || g.country}</span>
                </button>
              ))}
            </div>
          )}
          <Button type="button" variant="secondary" size="sm" onClick={useGps} disabled={gpsBusy} className="mt-2 w-full gap-2">
            {gpsBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Crosshair className="h-4 w-4 text-primary" aria-hidden />}
            Use this device&apos;s location
          </Button>
        </div>
      )}
    </div>
  )
}

function MemberDialog({
  open, draft, onClose, onSubmit,
}: {
  open: boolean
  draft: Draft
  onClose: () => void
  onSubmit: (d: Draft) => Promise<void>
}) {
  const [saving, setSaving] = useState(false)
  const [local, setLocal] = useState<Draft>(draft)

  // re-sync when reopened for a different member
  const [lastOpen, setLastOpen] = useState(false)
  if (open !== lastOpen) {
    setLastOpen(open)
    if (open) setLocal(draft)
  }

  const submit = async () => {
    if (!local.name.trim()) {
      toast.error('Please give the member a name.')
      return
    }
    setSaving(true)
    await onSubmit(local)
    setSaving(false)
    onClose()
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="glass-strong sm:max-w-md max-h-[90svh] overflow-y-auto scroll-slim">
        <DialogHeader>
          <DialogTitle>{draft.id ? 'Edit family member' : 'Add family member'}</DialogTitle>
          <DialogDescription>
            AeroGuard personalises risk, masks and timing for each member — encrypted and visible only to you.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-1">
          <div>
            <label className="text-sm font-medium" htmlFor="member-name">Name</label>
            <Input
              id="member-name"
              value={local.name}
              onChange={(e) => setLocal((d) => ({ ...d, name: e.target.value }))}
              placeholder="e.g. Aarav, Mom, Daadi"
              maxLength={40}
              className="mt-1.5"
            />
          </div>

          <div>
            <p className="text-sm font-medium mb-1.5">Age group</p>
            <div className="grid grid-cols-4 gap-1.5">
              {AGE_ORDER.map((g) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => setLocal((d) => ({ ...d, ageGroup: g }))}
                  className={`flex flex-col items-center gap-1 rounded-lg border px-2 py-2 text-[11px] transition-colors ${local.ageGroup === g ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-accent'}`}
                  aria-pressed={local.ageGroup === g}
                >
                  {AGE_ICON[g]}
                  <span>{AGE_GROUP_META[g].label.split(' ')[0]}</span>
                </button>
              ))}
            </div>
          </div>

          <div>
            <p className="text-sm font-medium mb-1.5">Health conditions</p>
            <div className="flex flex-wrap gap-1.5">
              {CONDITIONS.map((c) => {
                const on = local.conditions.includes(c)
                return (
                  <button
                    key={c}
                    type="button"
                    onClick={() =>
                      setLocal((d) => ({
                        ...d,
                        conditions: on ? d.conditions.filter((x) => x !== c) : [...d.conditions, c],
                      }))
                    }
                    className={`rounded-full border px-3 py-1.5 text-xs transition-colors ${on ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-accent'}`}
                    aria-pressed={on}
                  >
                    {CONDITION_META[c].label}
                  </button>
                )
              })}
              {local.conditions.length === 0 && (
                <p className="text-[11px] text-muted-foreground">None selected — treated as “No conditions”.</p>
              )}
            </div>
          </div>

          <div>
            <p className="text-sm font-medium mb-1 flex items-center justify-between">
              <span>Time outdoors daily</span>
              <span className="mono text-primary">{local.outdoorHours} h</span>
            </p>
            <Slider
              value={[local.outdoorHours]}
              min={0}
              max={8}
              step={1}
              onValueChange={([v]) => setLocal((d) => ({ ...d, outdoorHours: v }))}
              aria-label="Outdoor hours per day"
            />
          </div>

          <div>
            <label className="text-sm font-medium" htmlFor="member-habits">Outdoor habits (optional)</label>
            <Input
              id="member-habits"
              value={local.outdoorHabits}
              onChange={(e) => setLocal((d) => ({ ...d, outdoorHabits: e.target.value }))}
              placeholder="e.g. morning walker, cycles to school"
              maxLength={120}
              className="mt-1.5"
            />
          </div>

          <MemberLocationPicker draft={local} setLocal={setLocal} />

          <div>
            <p className="text-sm font-medium mb-1 flex items-center justify-between">
              <span>Push alert threshold</span>
              {local.alertThreshold != null && (
                <span className="mono text-primary">AQI {local.alertThreshold}</span>
              )}
            </p>
            {local.alertThreshold == null ? (
              <button
                type="button"
                onClick={() => setLocal((d) => ({ ...d, alertThreshold: 200 }))}
                className="w-full rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground hover:bg-accent transition-colors"
              >
                Enable PWA push alerts for this member (set their AQI limit)
              </button>
            ) : (
              <div className="space-y-2">
                <Slider
                  value={[local.alertThreshold]}
                  min={50}
                  max={500}
                  step={10}
                  onValueChange={([v]) => setLocal((d) => ({ ...d, alertThreshold: v }))}
                  aria-label="Push alert threshold"
                />
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-muted-foreground">Notify this device when their air crosses the limit</span>
                  <button
                    type="button"
                    onClick={() => setLocal((d) => ({ ...d, alertThreshold: null }))}
                    className="text-[11px] text-muted-foreground underline hover:text-foreground"
                  >
                    Turn off
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={submit} disabled={saving}>
            {saving ? 'Saving…' : draft.id ? 'Save changes' : 'Add member'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface Props {
  data: AirQualityData
  members: MemberProfile[]
  user: SessionUser | null
  onOpenSignIn: () => void
  onAdd: (f: MemberProfileInput) => Promise<void>
  onUpdate: (id: string, f: MemberProfileInput) => Promise<void>
  onDelete: (id: string) => Promise<void>
}

interface MemberAir { aqi: number; label: string; category: string }

export default function HealthView({ data, members, user, onOpenSignIn, onAdd, onUpdate, onDelete }: Props) {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [draft, setDraft] = useState<Draft>(emptyDraft)
  const [memberAir, setMemberAir] = useState<Record<string, MemberAir>>({})

  const pm25 = data.pollutants.find((p) => p.key === 'pm25')?.value ?? null

  // live AQI for each member's own location — advice is computed per place
  useEffect(() => {
    if (!user) { setMemberAir({}); return }
    const targets = members.filter((m) => m.locLat != null && m.locLon != null)
    if (!targets.length) { setMemberAir({}); return }
    let cancelled = false
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 25_000)
    Promise.all(
      targets.map(async (m) => {
        try {
          const p = new URLSearchParams({
            lat: String(m.locLat), lon: String(m.locLon),
            name: m.locLabel || 'Their location', region: '',
          })
          const res = await fetch(`/api/air-quality?${p}`, { signal: ctrl.signal })
          if (!res.ok) return [m.id, null] as const
          const j = (await res.json()) as AirQualityData
          return [m.id, { aqi: j.aqi, label: j.city.name, category: j.category.label }] as const
        } catch {
          return [m.id, null] as const
        }
      }),
    )
      .then((entries) => {
        if (cancelled) return
        const map: Record<string, MemberAir> = {}
        for (const [id, air] of entries) if (air) map[id] = air
        setMemberAir(map)
      })
      .catch(() => { /* aborted or network — keep previous values */ })
      .finally(() => clearTimeout(timer))
    return () => { cancelled = true; ctrl.abort() }
  }, [user, members])

  // guidance per member: members with their own location are assessed against
  // THAT location's live AQI; everyone else against the dashboard location
  const guidanceById = useMemo(() => {
    const global = assessFamily(members, data.aqi, data.bestWindow?.pretty ?? null, {
      worsening: data.trend.direction === 'worsening',
      pm25,
    })
    const map = new Map(global.members.map((g) => [g.memberId, g]))
    if (user) {
      for (const m of members) {
        const air = m.locLat != null && m.locLon != null ? memberAir[m.id] : null
        if (!air) continue
        const local = assessFamily([m], air.aqi, null, {
          worsening: data.trend.direction === 'worsening',
          pm25: null,
        })
        const g = local.members[0]
        if (g) map.set(g.memberId, { ...g, tips: [`Air at ${air.label}: AQI ${air.aqi} (${air.category}).`, ...g.tips].slice(0, 6) })
      }
    }
    return map
  }, [members, data.aqi, data.bestWindow, data.trend.direction, pm25, memberAir, user])

  const assessment = useMemo(
    () => assessFamily(members, data.aqi, data.bestWindow?.pretty ?? null, {
      worsening: data.trend.direction === 'worsening',
      pm25,
    }),
    [members, data.aqi, data.bestWindow, pm25],
  )

  // AI health advisor — personalised when members exist; cached server-side + client-memoised
  const healthBody = useMemo(() => {
    return {
      location: `${data.city.name}${data.city.region ? `, ${data.city.region}` : ''}`,
      aqi: data.aqi,
      category: data.category.label,
      dominant: data.dominant?.name,
      trend: `${data.trend.direction} (${data.trend.deltaPct > 0 ? '+' : ''}${data.trend.deltaPct}% vs past 6h)`,
      bestWindow: data.bestWindow?.pretty ?? null,
      dispersion: data.analysis.dispersion.note,
      members: members.map((m) => {
        const air = m.locLat != null && m.locLon != null ? memberAir[m.id] : undefined
        const g = guidanceById.get(m.id)
        return {
          name: m.name,
          ageGroup: m.ageGroup,
          conditions: m.conditions || 'none',
          outdoorHours: m.outdoorHours ?? 2,
          location: m.locLabel || undefined,
          aqi: air?.aqi,
          risk: g?.riskLabel,
        }
      }),
    }
  }, [data, members, memberAir, guidanceById])

  const openAdd = () => { setDraft(emptyDraft); setDialogOpen(true) }
  const openEdit = (m: MemberProfile) => {
    setDraft({
      id: m.id,
      name: m.name,
      ageGroup: (m.ageGroup as AgeGroup) || 'adult',
      conditions: (m.conditions.split(',').filter(Boolean) as Condition[]) ?? [],
      outdoorHours: m.outdoorHours ?? 2,
      outdoorHabits: m.outdoorHabits ?? '',
      locLabel: m.locLabel ?? '',
      locLat: m.locLat ?? null,
      locLon: m.locLon ?? null,
      alertThreshold: m.alertThreshold ?? null,
    })
    setDialogOpen(true)
  }

  const submit = async (d: Draft) => {
    const payload = {
      name: d.name.trim(),
      ageGroup: d.ageGroup,
      conditions: d.conditions.length ? d.conditions : ['none'],
      outdoorHabits: d.outdoorHabits,
      outdoorHours: d.outdoorHours,
      locLabel: d.locLabel,
      locLat: d.locLat,
      locLon: d.locLon,
      alertThreshold: d.alertThreshold,
    }
    try {
      if (d.id) { await onUpdate(d.id, payload); toast.success(`${payload.name} updated`) }
      else { await onAdd(payload); toast.success(`${payload.name} added to the shield`) }
    } catch {
      toast.error('Could not save member — try again')
    }
  }

  const remove = async (m: MemberProfile) => {
    try {
      await onDelete(m.id)
      toast.success(`${m.name} removed`)
    } catch {
      toast.error('Could not remove member')
    }
  }

  const riskColor = (lvl: string) =>
    lvl === 'very_high' || lvl === 'high' ? '#ef4444' : lvl === 'moderate' ? '#f59e0b' : '#22c55e'

  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="flex flex-col gap-4"
    >
      {/* household guidance (location-based, available to everyone) */}
      <div className="grid gap-4 sm:grid-cols-3">
        {[
          { icon: <EyeOff className="h-4 w-4" aria-hidden />, title: 'Mask protocol', body: assessment.maskAdvice },
          { icon: <Wind className="h-4 w-4" aria-hidden />, title: 'Ventilation plan', body: assessment.ventilationAdvice },
          { icon: <Activity className="h-4 w-4" aria-hidden />, title: 'Outdoor policy', body: assessment.outdoorAdvice },
        ].map((c) => (
          <div key={c.title} className="glass rounded-2xl p-4">
            <p className="text-sm font-semibold flex items-center gap-2 mb-1.5 text-primary">{c.icon}{c.title}</p>
            <p className="text-sm leading-relaxed">{c.body}</p>
          </div>
        ))}
      </div>

      {/* AI health advisor (cached) — personalised when family profiles exist */}
      <AiInsightCard
        mode="health"
        title="AI health advisor"
        subtitle={members.length ? 'Personalised per member · cached 30 min' : 'Household guidance · cached 30 min'}
        body={healthBody}
        accent="244 63 94"
      />

      {/* family risk radar — PRIVATE, requires sign-in */}
      <div className="glass rounded-2xl p-5">
        <div className="flex items-center justify-between gap-3 mb-3">
          <div>
            <p className="text-sm font-semibold flex items-center gap-2">
              <HeartPulse className="h-4 w-4 text-primary" aria-hidden /> Family risk radar
              {user && <Lock className="h-3 w-3 text-muted-foreground" aria-hidden />}
            </p>
            <p className="text-[11px] text-muted-foreground mt-0.5">
              {user
                ? 'Private to your account · per-member locations get their own live AQI & advice'
                : 'Private per account — sign in to add members and unlock personalised advice'}
            </p>
          </div>
          {user && (
            <Button size="sm" onClick={openAdd} className="gap-1.5">
              <Plus className="h-4 w-4" aria-hidden /> Add member
            </Button>
          )}
        </div>

        {!user ? (
          /* ---------- login gate ---------- */
          <div className="rounded-xl border border-primary/30 bg-primary/5 p-8 text-center">
            <ShieldCheck className="mx-auto h-10 w-10 text-primary mb-3" aria-hidden />
            <p className="text-base font-semibold">Your family shield is private</p>
            <p className="text-xs text-muted-foreground mt-1.5 max-w-md mx-auto leading-relaxed">
              Family members, their health conditions and their locations are stored encrypted and
              visible only to your signed-in account — nobody else can see or modify them. Sign in
              (or create a free account) to add members and get advice tuned to each person and the
              air at their own location.
            </p>
            <Button size="sm" onClick={onOpenSignIn} className="mt-4 gap-1.5">
              <UserRound className="h-4 w-4" aria-hidden /> Sign in / Create account
            </Button>
          </div>
        ) : members.length === 0 ? (
          <div className="rounded-xl border border-dashed p-8 text-center">
            <Heart className="mx-auto h-8 w-8 text-primary/40 mb-2" aria-hidden />
            <p className="text-sm font-medium">No members yet</p>
            <p className="text-xs text-muted-foreground mt-1 max-w-sm mx-auto leading-relaxed">
              Add your family — kids, seniors, asthma or heart conditions — and AeroGuard tailors every alert, tip and timing to each person. Give each member their own location for advice on the air they actually breathe.
            </p>
            <Button size="sm" onClick={openAdd} className="mt-3 gap-1.5">
              <Plus className="h-4 w-4" aria-hidden /> Add first member
            </Button>
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {members.map((m) => {
              const g = guidanceById.get(m.id)
              if (!g) return null
              const conds = (m.conditions || '').split(',').filter((c) => c && c !== 'none')
              const air = memberAir[m.id]
              return (
                <div key={m.id} className="rounded-xl border bg-background/40 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-sm font-bold"
                        style={{ background: `${riskColor(g.riskLevel)}1f`, color: riskColor(g.riskLevel) }}
                        aria-hidden
                      >
                        {m.name.slice(0, 2).toUpperCase()}
                      </span>
                      <div className="min-w-0">
                        <p className="font-semibold text-sm leading-tight truncate">{m.name}</p>
                        <p className="text-[11px] text-muted-foreground">{AGE_GROUP_META[(m.ageGroup as AgeGroup)]?.label ?? 'Adult'} · ~{m.outdoorHours ?? 2} h outdoors</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openEdit(m)} aria-label={`Edit ${m.name}`}>
                        <Pencil className="h-3.5 w-3.5" aria-hidden />
                      </Button>
                      <Button variant="ghost" size="icon" className="h-7 w-7 text-muted-foreground hover:text-destructive" onClick={() => remove(m)} aria-label={`Remove ${m.name}`}>
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      </Button>
                    </div>
                  </div>

                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <Badge variant="outline" className="text-[10px]" style={{ color: riskColor(g.riskLevel), borderColor: `${riskColor(g.riskLevel)}55` }}>
                      {g.riskLabel}
                    </Badge>
                    {conds.length
                      ? conds.map((c) => <Badge key={c} variant="secondary" className="text-[10px]">{CONDITION_META[c as Condition]?.label ?? c}</Badge>)
                      : <Badge variant="secondary" className="text-[10px]">No conditions</Badge>}
                    {g.exposureCigarettes != null && g.exposureCigarettes > 0 && (
                      <Badge variant="outline" className="text-[10px] mono">≈ {g.exposureCigarettes} cig/day exposure</Badge>
                    )}
                  </div>

                  {/* member location + live AQI there */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    {m.locLabel && m.locLat != null ? (
                      <Badge variant="outline" className="text-[10px] gap-1 max-w-full">
                        <MapPin className="h-3 w-3 text-primary shrink-0" aria-hidden />
                        <span className="truncate max-w-[220px]" title={m.locLabel}>{m.locLabel === 'My location' ? (air?.label || 'My location') : m.locLabel}</span>
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[10px] gap-1">
                        <MapPin className="h-3 w-3 text-muted-foreground" aria-hidden /> same place as you
                      </Badge>
                    )}
                    {air && (
                      <Badge variant="outline" className="text-[10px] mono">
                        live AQI {air.aqi} · {air.category}
                      </Badge>
                    )}
                  </div>

                  <div className="mt-2.5">
                    <div className="h-1.5 rounded-full bg-muted overflow-hidden" aria-hidden>
                      <div className="h-full rounded-full transition-all duration-700" style={{ width: `${g.radar}%`, background: riskColor(g.riskLevel) }} />
                    </div>
                    <p className="mt-0.5 text-[10px] text-muted-foreground">risk radar {g.radar}/100{air ? ` · at ${air.label}` : ''}</p>
                  </div>

                  <ul className="mt-2.5 space-y-1">
                    {g.tips.map((t, i) => (
                      <li key={i} className="text-xs leading-relaxed flex items-start gap-1.5 text-foreground/90">
                        <span className="mt-1.5 h-1 w-1 rounded-full bg-primary shrink-0" aria-hidden />
                        {t}
                      </li>
                    ))}
                  </ul>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* activity planner */}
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

      <MemberDialog
        open={dialogOpen}
        draft={draft}
        onClose={() => setDialogOpen(false)}
        onSubmit={submit}
      />
    </motion.div>
  )
}
