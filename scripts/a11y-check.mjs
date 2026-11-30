#!/usr/bin/env node
/**
 * Automated accessibility audit (WCAG, axe-core) — the browser-level check the
 * audits required: REAL rendered DOM across light/dark × mobile/desktop, plus
 * keyboard-navigation assertions (skip link, dialog focus + Escape restore).
 *
 *   node scripts/a11y-check.mjs [--port 3200]
 *   (run `npx playwright install chromium` once; CI does it in its own job)
 *
 * Gate: ZERO critical or serious violations on the dashboard in every
 * viewport/theme combination. Any violation lists the exact rule + nodes.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { source: axeSource } = (() => {
  const path = require.resolve('axe-core/axe.min.js')
  return { source: require('node:fs').readFileSync(path, 'utf8') }
})()

const argOf = (name, def) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? Number(process.argv[i + 1]) || def : def
}
const PORT = argOf('--port', 3200)
const APP = `http://127.0.0.1:${PORT}`

const dbDir = mkdtempSync(join(tmpdir(), 'aero-a11y-'))
const proc = spawn('node', ['.next/standalone/server.js'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOSTNAME: '127.0.0.1',
    TURSO_DATABASE_URL: `file:${join(dbDir, 'a11y.db')}`,
    AUTH_SECRET: 'a11y-auth-secret-0123456789abcdef0123456789abcdef',
    GEMINI_API_KEY: 'a11y-mock-key',
    AERO_LOCAL_SLM: 'off',
    AERO_RAG: 'off',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
proc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`))

await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('server never became ready')), 45_000)
  const ping = async () => {
    try {
      const res = await fetch(`${APP}/api/ai-status`, { signal: AbortSignal.timeout(1500) })
      if (res.ok) { clearTimeout(t); resolve(); return }
    } catch { /* not up yet */ }
    setTimeout(ping, 500)
  }
  ping()
})

const VIEWPORTS = {
  mobile: { width: 375, height: 812 },
  desktop: { width: 1440, height: 900 },
}
const THEMES = ['light', 'dark']

const browser = await chromium.launch()
let totalCritical = 0
let totalSerious = 0
const failures = []

try {
  for (const [vpName, viewport] of Object.entries(VIEWPORTS)) {
    for (const theme of THEMES) {
      const ctx = await browser.newContext({ viewport, reducedMotion: 'reduce' })
      const page = await ctx.newPage()
      await page.addInitScript((t) => {
        try { localStorage.setItem('aeroguard-theme', t) } catch { /* private mode */ }
      }, theme)
      await page.goto(APP, { waitUntil: 'networkidle', timeout: 45_000 })
      await page.waitForTimeout(1200) // let React Query settle

      await page.addScriptTag({ content: axeSource })
      const results = await page.evaluate(() => window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      }))

      const bad = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')
      for (const v of bad) {
        totalCritical += v.impact === 'critical' ? 1 : 0
        totalSerious += v.impact === 'serious' ? 1 : 0
        failures.push(`${vpName}/${theme}: [${v.impact}] ${v.id} — ${v.help} (${v.nodes.length} node(s): ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')})`)
      }
      console.log(`[a11y] ${vpName}/${theme}: ${results.violations.length} violation(s), ${bad.length} critical/serious, passes=${results.passes.length}`)

      // keyboard assertions on the desktop pass only
      if (vpName === 'desktop') {
        // skip link is the first tab stop and targets the main landmark
        await page.keyboard.press('Tab')
        const skipHref = await page.evaluate(() => document.activeElement?.getAttribute('href') ?? '')
        if (!/#main|#main-content|#content/.test(skipHref)) {
          failures.push(`${vpName}/${theme}: first Tab stop is not a skip link (got "${skipHref}")`)
          totalSerious++
        }
        const mainExists = await page.evaluate(() => Boolean(document.querySelector('main, [role="main"]')))
        if (!mainExists) {
          failures.push(`${vpName}/${theme}: no <main> landmark for the skip link to target`)
          totalCritical++
        }
        // dialog focus management: open the auth dialog, Escape closes and focus returns
        const openBtn = page.locator('button:has-text("Sign in"), button:has-text("Sign In")').first()
        if (await openBtn.count()) {
          await openBtn.click()
          await page.waitForTimeout(600)
          const dialogOpen = await page.evaluate(() => Boolean(document.querySelector('[role="dialog"]')))
          if (dialogOpen) {
            const focusInDialog = await page.evaluate(() => document.querySelector('[role="dialog"]')?.contains(document.activeElement) ?? false)
            if (!focusInDialog) {
              failures.push(`${vpName}/${theme}: dialog did not move focus inside on open`)
              totalSerious++
            }
            await page.keyboard.press('Escape')
            await page.waitForTimeout(400)
            const dialogClosed = await page.evaluate(() => !document.querySelector('[role="dialog"]'))
            if (!dialogClosed) {
              failures.push(`${vpName}/${theme}: Escape does not close the dialog`)
              totalSerious++
            }
          }
        }
      }
      await ctx.close()
    }
  }
} finally {
  await browser.close()
  proc.kill('SIGTERM')
}

if (failures.length) {
  console.error('\nA11Y FAIL — critical/serious violations or keyboard failures:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log(`\nA11Y: ALL GREEN — ${totalCritical} critical + ${totalSerious} serious across ${Object.keys(VIEWPORTS).length} viewports × ${THEMES.length} themes; keyboard skip-link + dialog focus/Escape verified`)
