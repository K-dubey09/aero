/**
 * AeroGuard health engine — turns AQI + weather + a family profile into
 * concrete, personalized guidance for each household member.
 *
 * v2 upgrades over the v1 rule engine:
 *  - refined sensitivity model (age × condition × outdoor-hours exposure)
 *  - per-member exposure budget expressed in cigarette-equivalents
 *  - trend-aware advice (worsening air tightens the guidance)
 *  - risk radar score (0-100) for visualization
 */

export type AgeGroup = 'child' | 'teen' | 'adult' | 'senior'
export type Condition = 'asthma' | 'lung' | 'heart' | 'pregnancy' | 'allergy' | 'none'

export interface MemberProfile {
  id: string
  name: string
  ageGroup: string // AgeGroup
  conditions: string // comma separated Condition values
  outdoorHabits: string
  outdoorHours?: number // 0-8, hours/day typically spent outdoors
  /** member's own place — advice is computed against THIS location's live AQI */
  locLabel?: string
  locLat?: number | null
  locLon?: number | null
  /** PWA push alert fires when AQI at their location crosses this (50-500; null = off) */
  alertThreshold?: number | null
}

/** Payload accepted by the family API / add+edit dialogs (conditions may arrive as a list). */
export type MemberProfileInput = Omit<MemberProfile, 'id' | 'conditions'> & {
  conditions: string | string[]
}

export const AGE_GROUP_META: Record<AgeGroup, { label: string }> = {
  child: { label: 'Child (2-12)' },
  teen: { label: 'Teen (13-17)' },
  adult: { label: 'Adult (18-59)' },
  senior: { label: 'Senior (60+)' },
}

export const CONDITION_META: Record<Condition, { label: string }> = {
  asthma: { label: 'Asthma' },
  lung: { label: 'Lung disease' },
  heart: { label: 'Heart condition' },
  pregnancy: { label: 'Pregnancy' },
  allergy: { label: 'Allergies' },
  none: { label: 'No conditions' },
}

export function parseConditions(conditions: string): Condition[] {
  const list = conditions.split(',').map((c) => c.trim()).filter(Boolean) as Condition[]
  return list.length ? list : ['none']
}

// base sensitivity of each group on a 0-5 scale
const AGE_SENSITIVITY: Record<AgeGroup, number> = { child: 4, teen: 2, adult: 1, senior: 4 }
const CONDITION_SENSITIVITY: Record<Condition, number> = {
  asthma: 5, lung: 5, heart: 4, pregnancy: 3, allergy: 2, none: 0,
}

export interface MemberGuidance {
  memberId: string
  name: string
  riskLevel: 'low' | 'moderate' | 'high' | 'very_high'
  riskLabel: string
  radar: number // 0-100
  tips: string[]
  exposureCigarettes: number | null
}

export interface FamilyAssessment {
  members: MemberGuidance[]
  atRiskNames: string[]
  banner: string
  maskAdvice: string
  ventilationAdvice: string
  outdoorAdvice: string
  maxRadar: number
}

function riskFrom(score: number, aqi: number | null): MemberGuidance['riskLevel'] {
  if (aqi == null) return 'moderate' // unknown air — never pretend it is low risk
  const total = score * aqi
  if (total >= 1600) return 'very_high'
  if (total >= 800) return 'high'
  if (total >= 350) return 'moderate'
  return 'low'
}

const RISK_LABEL: Record<MemberGuidance['riskLevel'], string> = {
  low: 'Low risk',
  moderate: 'Take care',
  high: 'At risk',
  very_high: 'High risk',
}

export function assessFamily(
  members: MemberProfile[],
  /** null = no readings — the family shield says so instead of implying clean air */
  aqi: number | null,
  bestWindow?: string | null,
  opts?: { worsening?: boolean; pm25?: number | null },
): FamilyAssessment {
  const worsening = opts?.worsening ?? false
  const pm25 = opts?.pm25 ?? null

  const guidances: MemberGuidance[] = members.map((m) => {
    const age = (m.ageGroup in AGE_SENSITIVITY ? m.ageGroup : 'adult') as AgeGroup
    const conds = parseConditions(m.conditions)
    const condScore = Math.max(...conds.map((c) => CONDITION_SENSITIVITY[c] ?? 0), 0)
    const outdoorHours = Math.max(0, Math.min(8, m.outdoorHours ?? 2))
    const exposureBoost = outdoorHours >= 4 ? 1 : outdoorHours >= 2 ? 0.5 : 0
    const score = AGE_SENSITIVITY[age] + condScore + exposureBoost
    const level = riskFrom(score, aqi)

    const tips: string[] = []

    if (aqi == null) tips.push('No live readings for your area right now — guidance resumes when the data returns; keep usual precautions meanwhile.')

    if (aqi != null && aqi > 100) tips.push('Keep windows closed during peak smog hours (early morning & late night).')

    if (conds.includes('asthma') || conds.includes('lung')) {
      tips.push('Keep the reliever inhaler accessible at all times.')
      if (aqi != null && aqi >= 201) tips.push('Use preventer medication as prescribed; consult a doctor if symptoms flare.')
      if (aqi != null && aqi >= 101 && worsening) tips.push('Air is getting worse in the next hours — swap outdoor plans for indoors.')
    }
    if (conds.includes('heart')) {
      if (aqi != null && aqi >= 101) tips.push('Pollution strains the heart — avoid heavy exertion and watch for chest discomfort.')
    }
    if (conds.includes('pregnancy')) {
      if (aqi != null && aqi >= 101) tips.push('Limit outdoor exposure; pollutants cross the placenta at high doses.')
    }
    if (conds.includes('allergy')) {
      if (aqi != null && aqi >= 101) tips.push('Rinse nasal passages with saline after coming home.')
    }

    if (outdoorHours >= 4 && aqi != null && aqi >= 101) {
      tips.push(`With ~${outdoorHours} h outdoors daily, shift routines toward the cleanest window (shown on the dashboard).`)
    }

    if (aqi != null && aqi >= 101) {
      if (age === 'child') tips.push('Shorten outdoor play; prefer indoor games today.')
      if (age === 'senior') tips.push('Shift the morning walk to later in the day or indoors.')
      if (age === 'adult') tips.push('Fine for errands, but skip long outdoor workouts.')
    }

    if (aqi != null && aqi >= 201) {
      tips.push('Wear a well-fitted N95/FFP2 mask outdoors.')
      if (age === 'child') tips.push('Watch for coughing or breathlessness after outdoor time.')
      if (age === 'senior') tips.push('Avoid rush-hour streets; exhaust and dust concentrate at kerbside.')
    }

    if (aqi != null && aqi >= 301) {
      tips.push('Avoid outdoor exertion entirely — indoor light activity is safer.')
      tips.push('Run an air purifier (HEPA) in the bedroom and living room.')
    }

    if (aqi != null && aqi >= 401) {
      tips.push('Keep activity minimal indoors too; consider a sealed “clean room”.')
    }
    if (tips.length === 0 && aqi != null) tips.push('No special precautions needed today — enjoy clean air!')

    const radar = Math.min(100, Math.round(((score * (aqi ?? 0)) / 2200) * 100))
    const cigarettes = pm25 != null
      ? Math.round((pm25 / 22) * (outdoorHours / 4) * 10) / 10
      : null

    return {
      memberId: m.id,
      name: m.name,
      riskLevel: level,
      riskLabel: RISK_LABEL[level],
      radar,
      tips: tips.slice(0, 5),
      exposureCigarettes: cigarettes,
    }
  })

  const atRisk = guidances.filter((g) => g.riskLevel === 'high' || g.riskLevel === 'very_high')
  const atRiskNames = atRisk.map((g) => g.name)

  let banner: string
  const nameList = atRiskNames.length === 1
    ? atRiskNames[0]
    : `${atRiskNames.slice(0, -1).join(', ')} & ${atRiskNames[atRiskNames.length - 1]}`
  if (aqi == null) banner = 'No live readings right now — the family shield cannot assess risk until data returns.'
  else if (aqi >= 401) banner = 'Severe air today — everyone should stay indoors with purified air.'
  else if (atRiskNames.length === 1) banner = `${nameList} needs extra protection today — air is unhealthy for them.`
  else if (atRiskNames.length > 1) banner = `${nameList} need extra protection today — air is unhealthy for them.`
  else if (aqi >= 201) banner = 'Unhealthy air for most people — keep outdoor time short and masked.'
  else if (aqi >= 101) banner = 'Sensitive members should take it easy outdoors today.'
  else banner = 'Air is acceptable today — safe for most family activities.'
  if (worsening && aqi != null && aqi >= 101) banner += ' Trend is worsening — plan around the cleanest window.'

  const maskAdvice =
    aqi == null ? 'Mask guidance is unavailable while there are no readings.'
    : aqi >= 301 ? 'N95 masks are mandatory outdoors for everyone.'
    : aqi >= 201 ? 'N95/FFP2 masks outdoors, especially for children and seniors.'
    : aqi >= 101 ? 'A cloth or surgical mask helps near traffic; not strictly required.'
    : 'No mask needed today.'

  const ventilationAdvice =
    aqi == null
      ? 'Ventilation guidance is unavailable while there are no readings — keep windows shut during visible smog.'
      : bestWindow && aqi >= 101
        ? `Air out the home between ${bestWindow} — that's today's cleanest window. Run purifiers the rest of the day.`
        : aqi >= 101
          ? 'Keep windows shut; rely on purifiers and exhaust fans when cooking.'
          : bestWindow
            ? `Great time to ventilate naturally: ${bestWindow}.`
            : 'Air is clean — open windows freely.'

  const outdoorAdvice =
    aqi == null ? 'Outdoor guidance is unavailable while there are no readings — take usual precautions.'
    : aqi >= 301 ? 'Cancel outdoor sports, walks and events.'
    : aqi >= 201 ? 'Short, essential trips only; no outdoor exercise.'
    : aqi >= 101 ? 'Gentle outdoor activity is fine; skip intense workouts.'
    : 'All outdoor activities are fine.'

  const maxRadar = guidances.reduce((mx, g) => Math.max(mx, g.radar), 0)

  return { members: guidances, atRiskNames, banner, maskAdvice, ventilationAdvice, outdoorAdvice, maxRadar }
}
