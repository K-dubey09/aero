/**
 * @module chat/helpers
 * Small pure helpers for the chat route's reply paths: stripMarkdown (per-
 * delta decoration removal, streaming-safe), fallbackReply (the honest
 * deterministic safety reply when no engine has data) and hashString (the
 * stable djb2-based cache-key component). No runtime dependencies beyond the shared context type.
 */

import type { ChatContext } from './context'

/** strip markdown decorations per delta (streaming-safe: deletes leftovers too) */
export const stripMarkdown = (s: string) => s.replace(/\*\*|__|#{1,6}\s*|`{1,3}/g, '')

export function fallbackReply(ctx: ChatContext): string {
  const aqi = ctx.aqi ?? 0
  const cat = (ctx.category ?? '').toLowerCase()
  return aqi >= 301 || cat.includes('very poor') || cat.includes('severe')
    ? 'Air is at unhealthy levels right now. Keep everyone indoors, run HEPA purifiers, and wear N95 masks if you must step out. If a family member feels breathless or wheezy, contact a doctor.'
    : aqi >= 201 || cat.includes('poor')
      ? 'Air quality is poor today. Shorten outdoor time, use N95 masks outside, and let the family exercise indoors instead.'
      : 'Air quality is manageable today, but sensitive members (children, seniors, asthma) should still limit long outdoor exertion. Check the cleanest window on the dashboard before planning outings.'
}

export function hashString(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}
