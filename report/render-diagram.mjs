#!/usr/bin/env node
/** Screenshot the architecture diagram HTML at 2x (print quality) — per pdf skill Scenario B Path B. */
import { chromium } from 'playwright'
import { pathToFileURL } from 'url'

const html = new URL('./architecture.html', import.meta.url).pathname
const out = new URL('./figures/architecture.png', import.meta.url).pathname

const browser = await chromium.launch({ args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1480, height: 1050 }, deviceScaleFactor: 2 })
await page.goto(pathToFileURL(html).href, { waitUntil: 'networkidle' })
await page.waitForTimeout(300)
await page.screenshot({ path: out, fullPage: true })
await browser.close()
console.log('saved', out)
