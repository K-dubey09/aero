'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Separator } from '@/components/ui/separator'
import { toast } from 'sonner'
import { CITIES } from '@/lib/aqi'
import { apiGet } from '@/lib/api/client'
import { endpoints } from '@/lib/api/endpoints'
import { locationKey, type LocationSel } from '@/lib/airq-types'
import { loadRecents } from '@/lib/airq-client'
import type { SavedPlace } from '@/lib/auth-client'
import {
  Bookmark, Command, Crosshair, History, Loader2, MapPin, Search, Star,
} from 'lucide-react'

interface GeoResult {
  id: string
  name: string
  region: string
  country: string
  lat: number
  lon: number
  population: number
  kind: string
}

interface Props {
  value: LocationSel
  onChange: (loc: LocationSel) => void
  /** the signed-in user's server-persisted places (empty for guests) */
  savedPlaces?: SavedPlace[]
}

export default function LocationPicker({ value, onChange, savedPlaces = [] }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [geoResults, setGeoResults] = useState<GeoResult[]>([])
  const [searching, setSearching] = useState(false)
  const [gpsBusy, setGpsBusy] = useState(false)
  const [recents, setRecents] = useState<LocationSel[]>([])
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (open) setRecents(loadRecents())
  }, [open])

  const runSearch = useCallback(async (q: string) => {
    if (!q.trim()) { setGeoResults([]); setSearching(false); return }
    setSearching(true)
    try {
      const data = await apiGet<{ results?: GeoResult[] }>(endpoints.geocode(q.trim())).catch(() => null)
      setGeoResults(Array.isArray(data?.results) ? data.results : [])
    } catch {
      setGeoResults([])
    } finally {
      setSearching(false)
    }
  }, [])

  const onQueryChange = (q: string) => {
    setQuery(q)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => runSearch(q), 450)
  }

  const localMatches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return CITIES.slice(0, 8)
    return CITIES.filter((c) => `${c.name} ${c.region}`.toLowerCase().includes(q)).slice(0, 8)
  }, [query])

  const select = (loc: LocationSel) => {
    onChange(loc)
    setOpen(false)
    setQuery('')
    setGeoResults([])
  }

  const useGps = () => {
    if (!('geolocation' in navigator)) {
      toast.error('Geolocation is not available in this browser.')
      return
    }
    setGpsBusy(true)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords
        // send an unnamed point — the server reverse-geocodes it to the actual
        // locality ("Vaishali, Uttar Pradesh"), far more precise than the old
        // client-side "near Delhi" guess
        select({
          kind: 'custom',
          lat: Number(latitude.toFixed(4)),
          lon: Number(longitude.toFixed(4)),
          name: 'My location',
          region: '',
        })
        setGpsBusy(false)
        toast.success(`Pinpoint location locked (${latitude.toFixed(3)}, ${longitude.toFixed(3)})`)
      },
      () => {
        setGpsBusy(false)
        toast.error('Location permission denied. Search for your area instead.')
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 300000 },
    )
  }

  const label =
    value.kind === 'city' ? value.name
      : value.name === 'My location' || value.name.includes('(my location)') ? value.name
        : value.name

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="gap-2 max-w-[126px] sm:max-w-[240px] font-mono"
          aria-label={`Change location — ${label}`}
        >
          <MapPin className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
          <span className="truncate">{label}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[340px] sm:w-[380px] max-w-[calc(100vw-2rem)] p-0 glass-strong">
        <div className="p-3 pb-2">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden />
            <Input
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="Any city, district, locality… e.g. Vasant Kunj"
              className="pl-8 h-9"
              aria-label="Search location"
            />
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={useGps}
            disabled={gpsBusy}
            className="mt-2 w-full gap-2"
            aria-label="Use my precise location"
          >
            {gpsBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Crosshair className="h-4 w-4 text-primary" aria-hidden />}
            Use my precise location (GPS)
          </Button>
        </div>
        <Separator />
        <ScrollArea className="max-h-[320px]" data-scroll-slim>
          <div className="p-2">
            {/* server-saved places — private per account */}
            {savedPlaces.length > 0 && !query && (
              <>
                <p className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <Bookmark className="h-3 w-3" aria-hidden /> Saved places · private to you
                </p>
                {savedPlaces.map((p) => (
                  <button
                    key={p.id}
                    onClick={() => select({ kind: 'custom', lat: p.lat, lon: p.lon, name: p.label, region: '' })}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent transition-colors"
                  >
                    <Bookmark className="h-3.5 w-3.5 text-primary" aria-hidden />
                    <span className="truncate">{p.label}</span>
                    <span className="ml-auto text-[11px] text-muted-foreground mono">{p.lat.toFixed(2)}, {p.lon.toFixed(2)}</span>
                  </button>
                ))}
                <Separator className="my-2" />
              </>
            )}

            {/* recents */}
            {recents.length > 0 && !query && (
              <>
                <p className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <History className="h-3 w-3" aria-hidden /> Recent
                </p>
                {recents.map((loc) => (
                  <button
                    key={locationKey(loc)}
                    onClick={() => select(loc)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent transition-colors"
                  >
                    <History className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                    <span className="truncate">{loc.name}</span>
                    <span className="ml-auto text-[11px] text-muted-foreground truncate">{loc.region}</span>
                  </button>
                ))}
                <Separator className="my-2" />
              </>
            )}

            {/* local cities */}
            <p className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
              <Star className="h-3 w-3" aria-hidden /> Monitored cities
            </p>
            {localMatches.map((c) => (
              <button
                key={c.id}
                onClick={() => select({ kind: 'city', id: c.id, name: c.name, region: c.region })}
                className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent transition-colors"
              >
                <MapPin className="h-3.5 w-3.5 text-primary" aria-hidden />
                <span className="truncate">{c.name}</span>
                <span className="ml-auto text-[11px] text-muted-foreground truncate">{c.region}</span>
              </button>
            ))}

            {/* remote results */}
            {(query.trim() !== '') && (
              <>
                <Separator className="my-2" />
                <p className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <Command className="h-3 w-3" aria-hidden /> Any location in India
                </p>
                {searching && (
                  <p className="flex items-center gap-2 px-2 py-2 text-sm text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> Searching places…
                  </p>
                )}
                {!searching && geoResults.length === 0 && query.trim().length > 1 && (
                  <p className="px-2 py-2 text-sm text-muted-foreground">
                    No places found for “{query.trim()}”.
                  </p>
                )}
                {geoResults.map((g) => (
                  <button
                    key={g.id}
                    onClick={() =>
                      select({
                        kind: 'custom',
                        lat: g.lat,
                        lon: g.lon,
                        name: g.name,
                        region: [g.region, g.country !== 'India' ? g.country : ''].filter(Boolean).join(', '),
                      })
                    }
                    className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent transition-colors"
                  >
                    <Crosshair className="h-3.5 w-3.5 text-primary" aria-hidden />
                    <span className="truncate">{g.name}</span>
                    <span className="ml-auto text-[11px] text-muted-foreground truncate">{g.region || g.country}</span>
                  </button>
                ))}
              </>
            )}
          </div>
        </ScrollArea>
        <Separator />
        <p className="px-3 py-2 text-[11px] leading-snug text-muted-foreground">
          Pinpoint mode reads the model grid at your exact coordinates — more precise than city averages.
        </p>
      </PopoverContent>
    </Popover>
  )
}
