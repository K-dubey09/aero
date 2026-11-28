#!/usr/bin/env node
/**
 * Captures AeroGuard screenshots + a walkthrough video for the README and
 * project report. Run with the production server live on localhost:3000.
 *
 *   node scripts/capture-media.mjs
 */
import { chromium } from 'playwright'
import { mkdirSync } from 'fs'

const BASE = process.env.BASE_URL ?? 'http://localhost:3000'
const OUT_SHOTS = new URL('../docs/screenshots/', import.meta.url).pathname
const OUT_MEDIA = new URL('../docs/media/', import.meta.url).pathname
mkdirSync(OUT_SHOTS, { recursive: true })
mkdirSync(OUT_MEDIA, { recursive: true })

const shots = []

async function newPage(browser, { width = 1440, height = 900, record = false } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    recordVideo: record ? { dir: OUT_MEDIA, size: { width: 1280, height: 800 } } : undefined,
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(45000)
  return { ctx, page }
}

async function loadDashboard(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  // wait for the AQI gauge to have real numbers
  await page.waitForFunction(() => document.body.innerText.includes('CPCB'), null, { timeout: 45000 })
  await page.waitForTimeout(2500)
}

async function openTab(page, label) {
  const btn = page.locator('button', { hasText: label }).first()
  await btn.click()
  await page.waitForTimeout(3500)
}

const browser = await chromium.launch({ args: ['--no-sandbox'] })

// ---------------- desktop walkthrough (recorded video) ----------------
const { ctx: videoCtx, page: vp } = await newPage(browser, { record: true })
await loadDashboard(vp)
await openTab(vp, 'Forecast')
await openTab(vp, 'Compare')
await openTab(vp, 'Insights')
await openTab(vp, 'Health')
await vp.waitForTimeout(2500)
const video = vp.video()
await videoCtx.close()

// ---------------- static screenshots ----------------
const { ctx: dctx, page: desk } = await newPage(browser)
await loadDashboard(desk)
await desk.screenshot({ path: `${OUT_SHOTS}dashboard-desktop.png` })
shots.push('dashboard-desktop.png')

await openTab(desk, 'Forecast')
await desk.screenshot({ path: `${OUT_SHOTS}forecast.png` })
shots.push('forecast.png')

await openTab(desk, 'Compare')
await desk.screenshot({ path: `${OUT_SHOTS}compare.png` })
shots.push('compare.png')

await openTab(desk, 'Insights')
await desk.waitForTimeout(2000)
await desk.screenshot({ path: `${OUT_SHOTS}insights.png` })
shots.push('insights.png')

await openTab(desk, 'Health')
await desk.waitForTimeout(1500)
await desk.screenshot({ path: `${OUT_SHOTS}health.png` })
shots.push('health.png')

// ---------------- AERO agent control plane (desktop) ----------------
await loadDashboard(desk)
await desk.locator('button', { hasText: 'Ask AERO' }).first().click()
await desk.waitForTimeout(1200)
await desk.getByRole('button', { name: /Agent settings/ }).click()
await desk.waitForTimeout(700)
await desk.screenshot({ path: `${OUT_SHOTS}chat-agent-settings.png` })
shots.push('chat-agent-settings.png')
await dctx.close()

// ---------------- mobile ----------------
const { ctx: mctx, page: mob } = await newPage(browser, { width: 390, height: 844 })
await loadDashboard(mob)
await mob.screenshot({ path: `${OUT_SHOTS}dashboard-mobile.png` })
shots.push('dashboard-mobile.png')

// fit-to-screen assertion: no horizontal overflow at 390px
const overflow = await mob.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
console.log(`mobile horizontal overflow: ${overflow}px ${overflow <= 0 ? '(fits screen)' : '(OVERFLOW!)'}`)

// mobile AERO chat with the control plane open (phone-perfect check)
await mob.locator('button', { hasText: 'Ask AERO' }).first().click()
await mob.waitForTimeout(1200)
await mob.getByRole('button', { name: /Agent settings/ }).click()
await mob.waitForTimeout(700)
const chatOverflow = await mob.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
console.log(`mobile chat overflow: ${chatOverflow}px ${chatOverflow <= 0 ? '(fits screen)' : '(OVERFLOW!)'}`)
await mob.screenshot({ path: `${OUT_SHOTS}chat-agent-settings-mobile.png` })
shots.push('chat-agent-settings-mobile.png')
await mctx.close()

await browser.close()
console.log('Saved screenshots:', shots.join(', '))
console.log('Video recorded to', OUT_MEDIA)
