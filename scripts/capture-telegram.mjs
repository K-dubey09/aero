#!/usr/bin/env node
/** Screenshot the Telegram conversation visual (real tested bot messages). */
import { chromium } from 'playwright'
import { pathToFileURL } from 'url'

const html = new URL('../docs/media/telegram-chat.html', import.meta.url).pathname
const out = new URL('../docs/screenshots/telegram-bot.png', import.meta.url).pathname

const browser = await chromium.launch({ args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1080, height: 980 }, deviceScaleFactor: 2 })
await page.goto(pathToFileURL(html).href, { waitUntil: 'networkidle' })
await page.waitForTimeout(400)
await page.screenshot({ path: out })
await browser.close()
console.log('saved', out)
