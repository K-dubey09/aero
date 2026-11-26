import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assessFamily, parseConditions, type MemberProfile } from '../../src/lib/health'

const childAsthma: MemberProfile = {
  id: 'm1', name: 'Aarav', ageGroup: 'child', conditions: 'asthma', outdoorHabits: 'plays outside', outdoorHours: 4,
}
const seniorHeart: MemberProfile = {
  id: 'm2', name: 'Daadi', ageGroup: 'senior', conditions: 'heart', outdoorHabits: '', outdoorHours: 1,
}
const healthyAdult: MemberProfile = {
  id: 'm3', name: 'Ravi', ageGroup: 'adult', conditions: 'none', outdoorHabits: '', outdoorHours: 2,
}

test('parseConditions normalises empty to "none"', () => {
  assert.deepEqual(parseConditions(''), ['none'])
  assert.deepEqual(parseConditions('asthma,heart'), ['asthma', 'heart'])
})

test('worse AQI ⇒ equal or higher risk for the same member', () => {
  const low = assessFamily([childAsthma], 60).members[0]
  const mid = assessFamily([childAsthma], 180).members[0]
  const high = assessFamily([childAsthma], 320).members[0]
  const order = { low: 0, moderate: 1, high: 2, very_high: 3 } as const
  assert.ok(order[low.riskLevel] <= order[mid.riskLevel])
  assert.ok(order[mid.riskLevel] <= order[high.riskLevel])
})

test('severe air flags vulnerable members and mandates N95 guidance', () => {
  const a = assessFamily([childAsthma, seniorHeart], 320)
  assert.ok(a.atRiskNames.includes('Aarav'))
  assert.ok(a.atRiskNames.includes('Daadi'))
  assert.ok(a.members.some((g) => g.tips.some((t) => /N95/i.test(t))))
  assert.ok(a.maskAdvice.includes('N95'))
  assert.equal(a.maxRadar, Math.max(...a.members.map((g) => g.radar)))
})

test('clean air keeps healthy adults at low risk', () => {
  const a = assessFamily([healthyAdult], 40)
  assert.equal(a.members[0].riskLevel, 'low')
  assert.equal(a.atRiskNames.length, 0)
  assert.ok(a.banner.length > 0)
})

test('cigarette exposure scales with outdoor hours and pm25', () => {
  const a = assessFamily([childAsthma, healthyAdult], 180, null, { pm25: 120 })
  const kid = a.members.find((g) => g.memberId === 'm1')!
  const adult = a.members.find((g) => g.memberId === 'm3')!
  assert.ok(kid.exposureCigarettes != null && adult.exposureCigarettes != null)
  assert.ok(kid.exposureCigarettes! > adult.exposureCigarettes!, '4h outdoors > 2h outdoors at the same PM2.5')
})

test('family banner lists at-risk members by name', () => {
  const a = assessFamily([healthyAdult, childAsthma], 300, '15:00–18:00, Thu, 26 Nov', { worsening: true })
  assert.ok(a.banner.includes('Aarav'))
  assert.ok(a.ventilationAdvice.includes('15:00–18:00'))
  assert.ok(a.banner.toLowerCase().includes('worsening'))
})
