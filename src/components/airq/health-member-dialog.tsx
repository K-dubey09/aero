'use client'

// Member add/edit dialog for the family health shield — split out of
// health-view.tsx so each file stays single-purpose and reviewable.
// Pure UI: talks to /api/geocode and the device GPS only; persistence is the
// caller's job (health-view passes onSubmit).

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { toast } from 'sonner'
import { AGE_GROUP_META, CONDITION_META, type AgeGroup, type Condition } from '@/lib/health'
import type { ActivityKey } from '@/lib/analytics'
import {
  Baby, Bike, Crosshair, Footprints, GraduationCap, Loader2, MapPin, PersonStanding, Search, Tent, UserRound, X,
} from 'lucide-react'

export const AGE_ORDER: AgeGroup[] = ['child', 'teen', 'adult', 'senior']
const AGE_ICON: Record<AgeGroup, React.ReactNode> = {
  child: <Baby className="h-3.5 w-3.5" aria-hidden />,
  teen: <GraduationCap className="h-3.5 w-3.5" aria-hidden />,
  adult: <UserRound className="h-3.5 w-3.5" aria-hidden />,
  senior: <PersonStanding className="h-3.5 w-3.5" aria-hidden />,
}
const CONDITIONS: Condition[] = ['asthma', 'lung', 'heart', 'pregnancy', 'allergy']
export const ACTIVITY_ICON: Record<ActivityKey, React.ReactNode> = {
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

export const emptyDraft: Draft = { name: '', ageGroup: 'adult', conditions: [], outdoorHours: 2, outdoorHabits: '', locLabel: '', locLat: null, locLon: null, alertThreshold: null }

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

export function MemberDialog({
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
                  className={`flex flex-col items-center gap-1 rounded-lg border px-2 py-2 text-[11px] transition-colors ${local.ageGroup === g ? 'border-primary bg-primary/10 font-medium text-foreground' : 'hover:bg-accent'}`}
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
                    className={`rounded-full border px-3 py-1.5 text-xs transition-colors ${on ? 'border-primary bg-primary/10 font-medium text-foreground' : 'hover:bg-accent'}`}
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
export type { Draft }
