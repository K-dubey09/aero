'use client'

/**
 * Location editor for a family member inside the MemberDialog — search any
 * place via /api/geocode (debounced), fall back to the device GPS, or clear
 * the selection. Pure UI: results are written into the dialog's Draft via
 * the `setLocal` updater; persistence stays the caller's job.
 */

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { toast } from 'sonner'
import { Crosshair, Loader2, MapPin, Search, X } from 'lucide-react'
import type { Draft } from './health-member-dialog'
import { apiGet } from '@/lib/api/client'
import { endpoints } from '@/lib/api/endpoints'

interface GeoResult { id: string; name: string; region: string; country: string; lat: number; lon: number }

/** Location editor inside the member dialog: search any place, GPS, or clear. */
export function MemberLocationPicker({ draft, setLocal }: { draft: Draft; setLocal: (fn: (d: Draft) => Draft) => void }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<GeoResult[]>([])
  const [searching, setSearching] = useState(false)
  const [gpsBusy, setGpsBusy] = useState(false)
  const [openList, setOpenList] = useState(false)

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) { setResults([]); return }
    setSearching(true)
    const t = setTimeout(async () => {
      try {
        const json = await apiGet<{ results?: GeoResult[] }>(endpoints.geocode(q)).catch(() => null)
        setResults(Array.isArray(json?.results) ? json.results.slice(0, 6) : [])
        setOpenList(true)
      } catch {
        setResults([])
      } finally {
        setSearching(false)
      }
    }, 400)
    return () => clearTimeout(t)
  }, [query])

  const useGps = () => {
    if (!('geolocation' in navigator)) { toast.error('Geolocation is not available in this browser.'); return }
    setGpsBusy(true)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocal((d) => ({ ...d, locLabel: 'My location', locLat: Number(pos.coords.latitude.toFixed(4)), locLon: Number(pos.coords.longitude.toFixed(4)) }))
        setGpsBusy(false)
        toast.success('Location locked — the server will resolve the exact locality')
      },
      () => { setGpsBusy(false); toast.error('Location permission denied — search for the place instead') },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 300000 },
    )
  }

  const hasLocation = draft.locLat != null && draft.locLon != null

  return (
    <div>
      <p className="text-sm font-medium mb-1.5">
        Member&apos;s location <span className="text-muted-foreground font-normal">(optional — unlocks advice for the air THEY breathe)</span>
      </p>
      {hasLocation ? (
        <div className="flex items-center gap-2 rounded-lg border border-primary/40 bg-primary/5 px-3 py-2">
          <MapPin className="h-4 w-4 shrink-0 text-primary" aria-hidden />
          <span className="text-sm truncate flex-1">
            {draft.locLabel === 'My location' ? 'My location (resolved on save)' : draft.locLabel}
            <span className="ml-2 text-[11px] text-muted-foreground mono">{draft.locLat?.toFixed(3)}, {draft.locLon?.toFixed(3)}</span>
          </span>
          <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => setLocal((d) => ({ ...d, locLabel: '', locLat: null, locLon: null }))} aria-label="Clear member location">
            <X className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </div>
      ) : (
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onFocus={() => { if (results.length) setOpenList(true) }}
            onBlur={() => setTimeout(() => setOpenList(false), 180)}
            placeholder="Search their city / locality…"
            className="pl-8 h-9"
            aria-label="Search member location"
          />
          {openList && (results.length > 0 || searching) && (
            <div className="absolute z-20 mt-1 w-full rounded-lg border bg-popover shadow-lg overflow-hidden">
              {searching && <p className="px-3 py-2 text-xs text-muted-foreground">Searching…</p>}
              {results.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setLocal((d) => ({ ...d, locLabel: [g.name, g.region].filter(Boolean).join(', '), locLat: g.lat, locLon: g.lon }))
                    setOpenList(false)
                    setQuery('')
                    setResults([])
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent"
                >
                  <MapPin className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden />
                  <span className="truncate">{g.name}</span>
                  <span className="ml-auto text-[11px] text-muted-foreground truncate">{g.region || g.country}</span>
                </button>
              ))}
            </div>
          )}
          <Button type="button" variant="secondary" size="sm" onClick={useGps} disabled={gpsBusy} className="mt-2 w-full gap-2">
            {gpsBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Crosshair className="h-4 w-4 text-primary" aria-hidden />}
            Use this device&apos;s location
          </Button>
        </div>
      )}
    </div>
  )
}
