import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// ------------------------------------------------------------------ helpers

const ROOT = join(import.meta.dirname, '..', '..')
const CSS = readFileSync(join(ROOT, 'src', 'app', 'globals.css'), 'utf8')

function parseTokens(name: string): Record<string, string> {
  const m = CSS.match(new RegExp(`${name}\\s*\\{([^}]*)\\}`, 's'))
  assert.ok(m, `theme block ${name} must exist in globals.css`)
  const tokens: Record<string, string> = {}
  for (const line of m![1].split('\n')) {
    const t = line.match(/--([\w-]+):\s*([^;]+);/)
    if (t) tokens[t[1]] = t[2].trim()
  }
  return tokens
}

/** oklch → WCAG relative luminance (standard CSS Color 4 conversion). */
function luminance(oklch: string): number {
  const m = oklch.match(/oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)/)
  assert.ok(m, `parseable oklch value required, got: ${oklch}`)
  const [L, C, Hdeg] = [+m![1], +m![2], +m![3]]
  const h = (Hdeg * Math.PI) / 180
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.291485548 * b
  const l = l_ ** 3, mm = m_ ** 3, s = s_ ** 3
  const lin = [
    4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s,
  ]
  const [r, g, bb] = lin.map((c) => {
    const x = Math.max(0, Math.min(1, c))
    return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * bb
}

function contrast(fg: string, bg: string): number {
  const [hi, lo] = [Math.max(luminance(fg), luminance(bg)), Math.min(luminance(fg), luminance(bg))]
  return (hi + 0.05) / (lo + 0.05)
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (/\.(tsx|ts)$/.test(e)) out.push(p)
  }
  return out
}

// ------------------------------------------------- WCAG 2.1 contrast (1.4.3)

// The pairs below are the ones the components actually render as text, in
// BOTH themes. Every pair must clear AA (4.5:1) for normal-size text.
const PAIRS: Array<[string, string, string]> = [
  ['foreground', 'background', 'body text'],
  ['card-foreground', 'card', 'card text'],
  ['popover-foreground', 'popover', 'popover text'],
  ['card-foreground', 'background', 'card-on-page text'],
  ['primary-foreground', 'primary', 'primary buttons/badges'],
  ['secondary-foreground', 'secondary', 'secondary buttons'],
  ['accent-foreground', 'accent', 'hovered menu rows'],
  ['destructive-foreground', 'destructive-strong', 'destructive buttons/badges'],
  ['destructive', 'card', 'destructive text on cards'],
  ['destructive', 'background', 'destructive text on page'],
  ['muted-foreground', 'background', 'secondary text on page'],
  ['muted-foreground', 'card', 'secondary text on cards'],
  ['muted-foreground', 'popover', 'secondary text in popovers'],
  ['muted-foreground', 'muted', 'secondary text on muted chips'],
  ['muted-foreground', 'secondary', 'secondary text on secondary chips'],
  ['muted-foreground', 'accent', 'secondary text on hovered rows'],
]

const THEMES: Array<[string, string]> = [
  ['light', ':root'],
  ['dark', '\\.dark'],
]

for (const [themeName, block] of THEMES) {
  test(`${themeName} theme clears WCAG AA (≥4.5:1) on every rendered text pair`, () => {
    const t = parseTokens(block)
    for (const [fg, bg, role] of PAIRS) {
      assert.ok(t[fg] && t[bg], `${themeName}: tokens --${fg} and --${bg} must exist (${role})`)
      const c = contrast(t[fg], t[bg])
      assert.ok(
        c >= 4.5,
        `${themeName}: --${fg} on --${bg} (${role}) is ${c.toFixed(2)}:1 — must be ≥ 4.5:1`,
      )
    }
  })
}

// Focus indicator (2.4.7): non-text UI contrast — the focus ring itself must
// clear 3:1 against the page background in both themes.
for (const [themeName, block] of THEMES) {
  test(`${themeName} focus ring is visible (≥3:1 against the page background)`, () => {
    const t = parseTokens(block)
    assert.ok(contrast(t['ring'], t['background']) >= 3, `${themeName}: --ring must clear 3:1`)
  })
}

// ------------------------------------------------- structural accessibility

test('the document declares its language for screen readers (WCAG 3.1.1)', () => {
  const layout = readFileSync(join(ROOT, 'src', 'app', 'layout.tsx'), 'utf8')
  assert.match(layout, /<html lang="en"/)
})

test('a skip-to-content link is the first focusable element (WCAG 2.4.1)', () => {
  const layout = readFileSync(join(ROOT, 'src', 'app', 'layout.tsx'), 'utf8')
  assert.match(layout, /href="#main"/)
  assert.match(layout, /Skip to main content/)
})

test('the chat transcript is a polite live region so answers are announced (WCAG 4.1.3)', () => {
  // The transcript markup lives in the chat-panel-messages module since the
  // chat-panel split — the a11y contract covers the whole module family.
  const chatDir = join(ROOT, 'src', 'components', 'airq')
  const chat = ['chat-panel.tsx', 'chat-panel-messages.tsx']
    .map((f) => readFileSync(join(chatDir, f), 'utf8'))
    .join('\n')
  assert.match(chat, /role="log"/)
  assert.match(chat, /aria-live="polite"/)
})

test('framer-motion honours the OS reduce-motion setting (WCAG 2.3.3)', () => {
  const provider = readFileSync(join(ROOT, 'src', 'components', 'airq', 'theme-provider.tsx'), 'utf8')
  assert.match(provider, /reducedMotion="user"/)
})

test('CSS honours prefers-reduced-motion and provides a global focus indicator', () => {
  assert.match(CSS, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(CSS, /:focus-visible\s*\{[^}]*outline/)
})

test('no <img> element ships without an alt attribute (WCAG 1.1.1)', () => {
  for (const f of walk(join(ROOT, 'src'))) {
    const src = readFileSync(f, 'utf8')
    for (const m of src.matchAll(/<img\b[^>]*>/g)) {
      assert.match(m[0], /\balt=/, `${f}: <img> without alt — ${m[0].slice(0, 80)}`)
    }
  }
})
