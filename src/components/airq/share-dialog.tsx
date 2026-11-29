'use client'

import { useCallback, useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { toast } from 'sonner'
import { Download, Share2 } from 'lucide-react'
import { BrandMark } from './logo'
import { categoryFor } from '@/lib/aqi'
import type { AirQualityData } from '@/lib/airq-types'

interface Props {
  open: boolean
  onOpenChange: (o: boolean) => void
  data: AirQualityData | null
}

function drawCard(canvas: HTMLCanvasElement, data: AirQualityData) {
  const W = 1200
  const H = 630
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const cat = data.category

  // background
  ctx.fillStyle = '#0a1512'
  ctx.fillRect(0, 0, W, H)
  // glow
  const grad = ctx.createRadialGradient(W - 220, 160, 40, W - 220, 160, 480)
  grad.addColorStop(0, `${cat.hex}55`)
  grad.addColorStop(1, '#0a151200')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, W, H)

  // grid dots
  ctx.fillStyle = '#2dd4a712'
  for (let x = 20; x < W; x += 34) {
    for (let y = 20; y < H; y += 34) ctx.fillRect(x, y, 2, 2)
  }

  // header brand
  ctx.fillStyle = '#e7f6f0'
  ctx.font = '600 34px sans-serif'
  ctx.fillText('AeroGuard AI', 64, 88)
  ctx.font = '400 20px sans-serif'
  ctx.fillStyle = '#8fb8ab'
  ctx.fillText('Air Quality Command Center · CPCB scale', 64, 120)

  // location
  ctx.fillStyle = '#e7f6f0'
  ctx.font = '600 30px sans-serif'
  const loc = `${data.city.name}${data.city.region ? ' · ' + data.city.region : ''}`
  ctx.fillText(loc.length > 52 ? loc.slice(0, 52) + '…' : loc, 64, 190)
  ctx.font = '400 18px sans-serif'
  ctx.fillStyle = '#8fb8ab'
  ctx.fillText(new Date(data.updatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }), 64, 222)

  // big AQI
  ctx.fillStyle = cat.hex
  ctx.font = '700 200px sans-serif'
  ctx.fillText(String(data.aqi), 64, 420)
  ctx.font = '600 26px sans-serif'
  ctx.fillText(cat.label.toUpperCase(), 64, 468)

  // stats block right
  const stats: Array<[string, string]> = [
    ['DOMINANT', data.dominant?.name ?? '–'],
    ['PM2.5', (() => { const v = data.pollutants.find((p) => p.key === 'pm25')?.value; return v != null ? `${Math.round(v)} µg/m³` : '–' })()],
    ['TEMP / RH', `${data.weather.temperature != null ? Math.round(data.weather.temperature) + '°C' : '–'} / ${data.weather.humidity != null ? data.weather.humidity + '%' : '–'}`],
    ['WIND', data.weather.windSpeed != null ? `${data.weather.windSpeed.toFixed(1)} km/h` : '–'],
    ['TREND', data.trend.direction.toUpperCase() + (data.trend.deltaPct ? ` ${data.trend.deltaPct > 0 ? '+' : ''}${data.trend.deltaPct}%` : '')],
  ]
  let y = 170
  for (const [k, v] of stats) {
    ctx.fillStyle = '#8fb8ab'
    ctx.font = '600 18px sans-serif'
    ctx.fillText(k, W - 420, y)
    ctx.fillStyle = '#e7f6f0'
    ctx.font = '500 26px sans-serif'
    ctx.fillText(v, W - 420, y + 36)
    y += 78
  }

  // footer
  ctx.fillStyle = '#8fb8ab'
  ctx.font = '400 16px sans-serif'
  ctx.fillText('Pinpoint AQI for any locality in India · AI briefings · family health radar', 64, 560)
  ctx.fillStyle = '#2dd4a7'
  ctx.font = '600 16px sans-serif'
  ctx.fillText('AeroGuard AI — PromptWars submission', 64, 590)
}

export default function ShareDialog({ open, onOpenChange, data }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const render = useCallback(() => {
    if (data && canvasRef.current) {
      canvasRef.current.width = 1200
      canvasRef.current.height = 630
      drawCard(canvasRef.current, data)
    }
  }, [data])

  // draw once the dialog content has actually mounted (Radix mounts lazily)
  useEffect(() => {
    if (!open || !data) return
    let tries = 0
    const t = setInterval(() => {
      tries += 1
      if (canvasRef.current) { render(); clearInterval(t) }
      if (tries > 20) clearInterval(t)
    }, 80)
    return () => clearInterval(t)
  }, [open, data, render])

  const download = () => {
    if (!canvasRef.current || !data) return
    canvasRef.current.toBlob((blob) => {
      if (!blob) return
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `aeroguard-${data.city.name.toLowerCase().replace(/\s+/g, '-')}-aqi${data.aqi}.png`
      a.click()
      URL.revokeObjectURL(url)
      toast.success('Card saved')
    })
  }

  const share = async () => {
    if (!canvasRef.current || !data) return
    canvasRef.current.toBlob(async (blob) => {
      if (!blob) return
      const file = new File([blob], `aeroguard-${data.city.name}-aqi.png`, { type: 'image/png' })
      if ('canShare' in navigator && navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: `AeroGuard — ${data.city.name} AQI ${data.aqi}` })
          return
        } catch { /* user cancelled */ }
      }
      download()
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="glass-strong sm:max-w-[720px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Share2 className="h-4 w-4 text-primary" aria-hidden /> Share AQI card
          </DialogTitle>
          <DialogDescription>A 1200×630 telemetry card — perfect for WhatsApp & social posts.</DialogDescription>
        </DialogHeader>
        <div className="rounded-xl overflow-hidden border">
          <canvas ref={canvasRef} className="w-full h-auto" aria-label="AQI share card preview" />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={download} className="gap-1.5">
            <Download className="h-4 w-4" aria-hidden /> Download PNG
          </Button>
          <Button onClick={share} className="gap-1.5">
            <Share2 className="h-4 w-4" aria-hidden /> Share
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground flex items-center gap-1.5">
          <BrandMark size={14} /> Live data at share time · {data ? (data.aqi != null ? categoryFor(data.aqi).label : 'No data') : ''} conditions
        </p>
      </DialogContent>
    </Dialog>
  )
}
