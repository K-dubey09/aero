'use client'

import { useState } from 'react'
import { motion } from 'framer-motion'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { toast } from 'sonner'
import { CONDITION_META, AGE_GROUP_META, assessFamily, type AgeGroup, type Condition, type MemberProfile } from '@/lib/health'
import { ACTIVITY_META, type ActivityKey } from '@/lib/analytics'
import type { AirQualityData } from '@/lib/airq-types'
import {
  Activity, Baby, Bike, Clock3, EyeOff, Footprints, GraduationCap, Heart,
  HeartPulse, Home, Pencil, PersonStanding, Plus, Trash2, Tent, UserRound, Wind,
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
}

const emptyDraft: Draft = { name: '', ageGroup: 'adult', conditions: [], outdoorHours: 2, outdoorHabits: '' }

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
      <DialogContent className="glass-strong sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{draft.id ? 'Edit family member' : 'Add family member'}</DialogTitle>
          <DialogDescription>
            AeroGuard personalises risk, masks and timing for each member.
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
  onAdd: (f: Omit<MemberProfile, 'id'>) => Promise<void>
  onUpdate: (id: string, f: Omit<MemberProfile, 'id'>) => Promise<void>
  onDelete: (id: string) => Promise<void>
}

export default function HealthView({ data, members, onAdd, onUpdate, onDelete }: Props) {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [draft, setDraft] = useState<Draft>(emptyDraft)

  const pm25 = data.pollutants.find((p) => p.key === 'pm25')?.value ?? null
  const assessment = assessFamily(members, data.aqi, data.bestWindow?.pretty ?? null, {
    worsening: data.trend.direction === 'worsening',
    pm25,
  })

  const openAdd = () => { setDraft(emptyDraft); setDialogOpen(true) }
  const openEdit = (m: MemberProfile) => {
    setDraft({
      id: m.id,
      name: m.name,
      ageGroup: (m.ageGroup as AgeGroup) || 'adult',
      conditions: (m.conditions.split(',').filter(Boolean) as Condition[]) ?? [],
      outdoorHours: m.outdoorHours ?? 2,
      outdoorHabits: m.outdoorHabits ?? '',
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
      {/* household guidance */}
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

      {/* member cards */}
      <div className="glass rounded-2xl p-5">
        <div className="flex items-center justify-between gap-3 mb-3">
          <div>
            <p className="text-sm font-semibold flex items-center gap-2">
              <HeartPulse className="h-4 w-4 text-primary" aria-hidden /> Family risk radar
            </p>
            <p className="text-[11px] text-muted-foreground mt-0.5">Sensitivity × live AQI × exposure — personalised per member</p>
          </div>
          <Button size="sm" onClick={openAdd} className="gap-1.5">
            <Plus className="h-4 w-4" aria-hidden /> Add member
          </Button>
        </div>

        {members.length === 0 ? (
          <div className="rounded-xl border border-dashed p-8 text-center">
            <Heart className="mx-auto h-8 w-8 text-primary/40 mb-2" aria-hidden />
            <p className="text-sm font-medium">No members yet</p>
            <p className="text-xs text-muted-foreground mt-1 max-w-sm mx-auto leading-relaxed">
              Add your family — kids, seniors, asthma or heart conditions — and AeroGuard tailors every alert, tip and timing to each person.
            </p>
            <Button size="sm" onClick={openAdd} className="mt-3 gap-1.5">
              <Plus className="h-4 w-4" aria-hidden /> Add first member
            </Button>
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {assessment.members.map((g) => {
              const m = members.find((x) => x.id === g.memberId)
              if (!m) return null
              const conds = (m.conditions || '').split(',').filter((c) => c && c !== 'none')
              return (
                <div key={g.memberId} className="rounded-xl border bg-background/40 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <span
                        className="flex h-10 w-10 items-center justify-center rounded-xl text-sm font-bold"
                        style={{ background: `${riskColor(g.riskLevel)}1f`, color: riskColor(g.riskLevel) }}
                        aria-hidden
                      >
                        {m.name.slice(0, 2).toUpperCase()}
                      </span>
                      <div>
                        <p className="font-semibold text-sm leading-tight">{m.name}</p>
                        <p className="text-[11px] text-muted-foreground">{AGE_GROUP_META[(m.ageGroup as AgeGroup)]?.label ?? 'Adult'} · ~{m.outdoorHours ?? 2} h outdoors</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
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

                  <div className="mt-2.5">
                    <div className="h-1.5 rounded-full bg-muted overflow-hidden" aria-hidden>
                      <div className="h-full rounded-full transition-all duration-700" style={{ width: `${g.radar}%`, background: riskColor(g.riskLevel) }} />
                    </div>
                    <p className="mt-0.5 text-[10px] text-muted-foreground">risk radar {g.radar}/100</p>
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
