#!/usr/bin/env node
/**
 * AeroGuard Gemini self-test — verifies a Gemini API key against the live
 * Google Generative Language API, exactly the way the app calls it.
 *
 * Usage:
 *   GEMINI_API_KEY=... node scripts/verify-gemini.mjs
 *   node scripts/verify-gemini.mjs <api-key>
 *
 * Checks:
 *   1. key accepted by ListModels (auth, project, region all validated)
 *   2. ranks text-capable models the same way the app does
 *   3. runs a real generateContent round-trip on the top candidates
 *   4. prints the exact environment variable to set on Vercel
 *
 * Exit code 0 = ready for production, 1 = something needs fixing.
 * The key is never printed; errors are classified with remediation hints.
 */

const KEY = (process.argv[2] || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim()
const BASE = 'https://generativelanguage.googleapis.com/v1beta'

const c = {
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`,
  warn: (s) => `\x1b[33m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
}

function classify(status, detail) {
  if (status === 401 || /API key not valid|API_KEY_INVALID|API key expired/i.test(detail))
    return 'AUTH — the key was rejected. Create a fresh key at https://aistudio.google.com/apikey and set it as GEMINI_API_KEY.'
  if (/location is not supported|user location/i.test(detail))
    return 'REGION — the Gemini API is not served from this machine\'s country. It works from India, the US and most of Europe; run this script from a supported network (or just deploy — Vercel functions run in a supported region).'
  if (/has not been used in project|or it is disabled|SERVICE_DISABLED/i.test(detail))
    return 'DISABLED — the Generative Language API is not enabled for the key\'s Google project. Open https://aistudio.google.com and re-create/enable the key.'
  if (status === 429)
    return 'QUOTA — rate limit or billing restriction on the project. Wait a minute, or check usage in AI Studio.'
  if (status === 403)
    return 'PERMISSION — the key exists but is restricted (HTTP-referrer / app restrictions in Google Cloud). Create an unrestricted key for server use.'
  return `UNKNOWN (HTTP ${status}) — ${detail.slice(0, 220)}`
}

function rank(names) {
  const nonText = /embedding|aqa|imagen|image|tts|audio|live|veo|lyria|robotics|computer-use|native/i
  const usable = names.filter((n) => /^gemini-/i.test(n) && !nonText.test(n))
  const score = (n) => {
    const v = n.match(/gemini-(\d+)(?:\.(\d+))?/i)
    const major = v ? Number(v[1]) : 0
    const minor = v ? Number(v[2] ?? 0) : 0
    let s = major * 1000 + minor * 10
    if (/flash/i.test(n)) s += 5000
    if (/latest/i.test(n)) s += 8
    if (/lite/i.test(n)) s -= 15
    if (/preview|exp/i.test(n)) s -= 3
    if (/thinking/i.test(n)) s -= 40
    return s
  }
  return [...new Set(usable)].sort((a, b) => score(b) - score(a) || a.localeCompare(b))
}

function thinkingCfg(model) {
  const m = model.match(/gemini-(\d+)(?:\.(\d+))?/i)
  if (!m) return { thinkingLevel: 'low' }
  const major = Number(m[1])
  const minor = Number(m[2] ?? 0)
  if (major >= 3) return { thinkingLevel: 'low' }
  if (major === 2 && minor >= 5) return { thinkingBudget: 0 }
  return null
}

async function main() {
  console.log(`\nAeroGuard Gemini self-test  ${c.dim(new Date().toISOString())}\n`)

  if (!KEY) {
    console.log(c.bad('No API key supplied.'))
    console.log('Run:  GEMINI_API_KEY=your-key node scripts/verify-gemini.mjs\n')
    process.exit(1)
  }
  console.log(`Key: ${c.dim(KEY.slice(0, 6) + '…' + KEY.slice(-4))}  ${c.dim('(never printed in full)')}`)

  // ---- 1. ListModels ------------------------------------------------------
  let models = []
  try {
    const res = await fetch(`${BASE}/models?pageSize=1000`, {
      headers: { 'x-goog-api-key': KEY },
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    if (!res.ok) {
      console.log(c.bad(`\n[FAIL] ListModels → HTTP ${res.status}`))
      console.log(c.warn(classify(res.status, text)))
      console.log()
      process.exit(1)
    }
    const json = JSON.parse(text)
    models = (json.models ?? [])
      .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
      .map((m) => (m.name ?? '').replace(/^models\//, ''))
    console.log(c.ok(`\n[PASS] Key accepted — ${models.length} generateContent-capable models visible`))
  } catch (err) {
    console.log(c.bad('\n[FAIL] Network error reaching generativelanguage.googleapis.com'))
    console.log(String(err))
    process.exit(1)
  }

  // ---- 2. rank ------------------------------------------------------------
  const ranked = rank(models)
  if (!ranked.length) {
    console.log(c.bad('\n[FAIL] No text-capable Gemini model on this key.'))
    process.exit(1)
  }
  console.log(c.dim('\nBest candidates (app tries them in this order):'))
  for (const m of ranked.slice(0, 5)) console.log(`  · ${m}`)

  // ---- 3. real generateContent round-trip ---------------------------------
  let winner = null
  for (const model of ranked.slice(0, 3)) {
    const body = {
      contents: [{ role: 'user', parts: [{ text: 'Reply with exactly: AERO LINK OK' }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 512 },
    }
    const tc = thinkingCfg(model)
    if (tc) body.generationConfig.thinkingConfig = tc
    try {
      const res = await fetch(`${BASE}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      })
      const text = await res.text()
      if (!res.ok) {
        console.log(c.warn(`[skip] ${model} → HTTP ${res.status}: ${text.slice(0, 120).replace(/\n/g, ' ')}`))
        continue
      }
      const json = JSON.parse(text)
      const out = (json.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim()
      if (out) {
        winner = model
        console.log(c.ok(`[PASS] ${model} answered: "${out.slice(0, 60)}"`))
        break
      }
      console.log(c.warn(`[skip] ${model} → empty completion`))
    } catch (err) {
      console.log(c.warn(`[skip] ${model} → ${String(err).slice(0, 120)}`))
    }
  }

  if (!winner) {
    console.log(c.bad('\n[FAIL] Key works but no model completed a generation. Check quotas in AI Studio.'))
    process.exit(1)
  }

  // ---- 4. verdict ---------------------------------------------------------
  console.log(`\n${c.ok('READY FOR PRODUCTION.')}`)
  console.log(`Winning model: ${c.ok(winner)}  ${c.dim('(the app negotiates this automatically — no code change needed)')}`)
  console.log(`
On Vercel, set exactly this environment variable (Project → Settings →
Environment Variables), then redeploy:

  ${c.ok('GEMINI_API_KEY')} = <your key>

Aliases also accepted with zero code changes: GOOGLE_API_KEY,
GOOGLE_GENERATIVE_AI_API_KEY. Optional: GEMINI_MODEL pins one model.
Full guide: README.md → "AI provider configuration".\n`)
  process.exit(0)
}

main()
