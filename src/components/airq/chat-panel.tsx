'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { toast } from 'sonner'
import { BadgeAlert, Bot, Loader2, Mic, MicOff, RefreshCw, Send, Sparkles } from 'lucide-react'
import type { MemberProfile } from '@/lib/health'
import type { AirQualityData } from '@/lib/airq-types'

export interface ChatMessage { role: 'user' | 'assistant'; content: string }

interface Props {
  open: boolean
  onOpenChange: (o: boolean) => void
  data: AirQualityData | null
  members: MemberProfile[]
}

const QUICK_PROMPTS = [
  'Can my kids play outside today?',
  'Is the evening walk safe for my parents?',
  'How do I set up a clean room at home?',
  'Which mask actually works and when?',
  'Explain today\'s air like I\'m five',
]

export default function ChatPanel({ open, onOpenChange, data, members }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [degraded, setDegraded] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const streamRef = useRef<MediaStream | null>(null)
  const revealTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, busy])

  useEffect(() => () => {
    // cleanup on unmount
    if (revealTimer.current) clearInterval(revealTimer.current)
    streamRef.current?.getTracks().forEach((t) => t.stop())
  }, [])

  const buildContext = useCallback(() => {
    if (!data) return {}
    const p = data.pollutants
    return {
      location: `${data.city.name}${data.city.region ? `, ${data.city.region}` : ''}`,
      aqi: data.aqi,
      category: data.category.label,
      dominant: data.dominant?.full,
      trend: `${data.trend.direction} (${data.trend.deltaPct}% vs past 6h)`,
      bestWindow: data.bestWindow?.pretty ?? null,
      weather: [
        data.weather.temperature != null ? `${Math.round(data.weather.temperature)}°C` : null,
        data.weather.humidity != null ? `${data.weather.humidity}% RH` : null,
        data.weather.windSpeed != null ? `wind ${data.weather.windSpeed.toFixed(1)} km/h` : null,
        data.weather.precipitation != null && data.weather.precipitation > 0 ? 'rain' : 'no rain',
      ].filter(Boolean).join(', '),
      dispersion: data.analysis.dispersion.note,
      pollutants: p.filter((x) => x.value != null).map((x) => `${x.name} ${x.key === 'co' ? x.value!.toFixed(1) : Math.round(x.value!)}${x.unit}`).join(', '),
      whoNote: (() => {
        const w = data.analysis.who.filter((x) => x.ratio != null).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0))[0]
        return w && w.ratio != null ? `${w.name} at ${w.ratio.toFixed(1)}× WHO guideline` : ''
      })(),
      activities: data.analysis.activities.map((a) => `${a.key}: ${a.verdictLabel}${a.bestStart ? ` (best ${a.bestDay} ${a.bestStart})` : ''}`).join('; '),
      members: members.map((m) => ({ name: m.name, ageGroup: m.ageGroup, conditions: m.conditions || 'none', outdoorHours: m.outdoorHours ?? 2, location: m.locLabel || undefined })),
    }
  }, [data, members])

  const send = useCallback(async (raw: string) => {
    const content = raw.trim()
    if (!content || busy) return
    const next: ChatMessage[] = [...messages, { role: 'user', content }]
    setMessages(next)
    setInput('')
    setBusy(true)
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: next.slice(-14), context: buildContext() }),
      })
      const json = await res.json()
      if (!res.ok || !json.reply) throw new Error(json.error ?? 'Assistant unavailable')
      setDegraded(Boolean(json.degraded))
      const full = json.reply as string

      // progressive reveal for a streaming feel
      setMessages((m) => [...m, { role: 'assistant', content: '' }])
      let i = 0
      const step = Math.max(2, Math.round(full.length / 90))
      if (revealTimer.current) clearInterval(revealTimer.current)
      revealTimer.current = setInterval(() => {
        i = Math.min(full.length, i + step)
        setMessages((m) => {
          const copy = [...m]
          copy[copy.length - 1] = { role: 'assistant', content: full.slice(0, i) }
          return copy
        })
        if (i >= full.length) {
          if (revealTimer.current) clearInterval(revealTimer.current)
          setBusy(false)
        }
      }, 16)
    } catch {
      setMessages((m) => [
        ...m,
        { role: 'assistant', content: 'I could not reach my briefing room just now — please try again in a moment.' },
      ])
      setBusy(false)
    }
  }, [messages, busy, buildContext])

  const reset = () => {
    setMessages([])
    setInput('')
    setDegraded(false)
  }

  /* ---------------- voice ---------------- */

  const stopRecording = useCallback(() => {
    recorderRef.current?.stop()
    setRecording(false)
  }, [])

  const startRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      chunksRef.current = []
      const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : ''
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
      rec.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data) }
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        const blob = new Blob(chunksRef.current, { type: mime || 'audio/webm' })
        if (blob.size < 1200) {
          toast.error('No speech captured — try again closer to the mic.')
          return
        }
        setTranscribing(true)
        try {
          const buf = await blob.arrayBuffer()
          let binary = ''
          const bytes = new Uint8Array(buf)
          const chunk = 0x8000
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
          }
          const b64 = btoa(binary)
          const res = await fetch('/api/asr', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audio: b64, mime: blob.type }),
          })
          const json = await res.json()
          if (!res.ok || !json.text) throw new Error(json.error ?? 'Transcription failed')
          toast.success('Voice captured')
          await send(json.text)
        } catch (e) {
          toast.error(e instanceof Error ? e.message : 'Voice recognition unavailable right now')
        } finally {
          setTranscribing(false)
        }
      }
      recorderRef.current = rec
      rec.start()
      setRecording(true)
      // hard cap at 15 s to keep payload small
      setTimeout(() => { if (recorderRef.current?.state === 'recording') stopRecording() }, 15000)
    } catch {
      toast.error('Microphone permission denied — type your question instead.')
    }
  }

  /* ---------------- render ---------------- */

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-md p-0 flex flex-col gap-0 glass-strong">
        <SheetHeader className="border-b px-4 py-3 space-y-0">
          <SheetTitle className="flex items-center gap-2 text-base">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/15 blip" aria-hidden>
              <Bot className="h-4 w-4 text-primary" />
            </span>
            Ask AERO
            {degraded && <span className="ml-auto text-[10px] text-muted-foreground">offline mode</span>}
          </SheetTitle>
          <SheetDescription className="text-xs">
            {data
              ? `Grounded in live data: ${data.city.name} · AQI ${data.aqi} (${data.category.label})`
              : 'Pick a location first for grounded answers.'}
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 overflow-y-auto px-4 py-4 min-h-0 scroll-slim">
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-4 text-center">
              <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10">
                <Sparkles className="h-6 w-6 text-primary" aria-hidden />
              </span>
              <div>
                <p className="text-sm font-medium">Your air copilot is on station</p>
                <p className="mt-1 text-xs text-muted-foreground max-w-[280px]">
                  Hindi / Hinglish bhi chalega. Ask anything about masks, purifiers, timing or this week&apos;s pattern.
                </p>
              </div>
              <div className="flex w-full flex-col gap-2">
                {QUICK_PROMPTS.map((q) => (
                  <button
                    key={q}
                    onClick={() => send(q)}
                    className="rounded-lg border px-3 py-2 text-left text-sm hover:bg-accent transition-colors"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {messages.map((m, i) => (
                <div
                  key={i}
                  className={
                    m.role === 'user'
                      ? 'ml-auto max-w-[85%] rounded-2xl rounded-br-sm bg-primary px-3.5 py-2.5 text-sm text-primary-foreground whitespace-pre-wrap'
                      : 'mr-auto max-w-[90%] rounded-2xl rounded-bl-sm bg-muted px-3.5 py-2.5 text-sm whitespace-pre-wrap leading-relaxed'
                  }
                >
                  {m.content || (busy && i === messages.length - 1 ? '…' : m.content)}
                </div>
              ))}
              <div ref={bottomRef} />
            </div>
          )}
        </div>

        <div className="border-t p-3">
          {messages.length > 0 && (
            <div className="mb-2 flex justify-end">
              <Button variant="ghost" size="sm" onClick={reset} className="h-7 text-xs text-muted-foreground">
                <RefreshCw className="h-3 w-3" aria-hidden /> New chat
              </Button>
            </div>
          )}
          <form
            className="flex gap-2"
            onSubmit={(e) => { e.preventDefault(); send(input) }}
          >
            <Input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about today's air, masks, purifiers…"
              disabled={busy || transcribing}
              maxLength={500}
              aria-label="Message"
            />
            <Button
              type="button"
              size="icon"
              variant={recording ? 'destructive' : 'outline'}
              disabled={busy || transcribing}
              onClick={() => (recording ? stopRecording() : startRecording())}
              aria-label={recording ? 'Stop recording' : 'Record voice question'}
            >
              {transcribing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : recording ? <MicOff className="h-4 w-4" aria-hidden /> : <Mic className="h-4 w-4" aria-hidden />}
            </Button>
            <Button type="submit" size="icon" disabled={busy || transcribing || !input.trim()} aria-label="Send message">
              <Send className="h-4 w-4" aria-hidden />
            </Button>
          </form>
          <p className="mt-2 text-[11px] leading-snug text-muted-foreground flex items-center gap-1">
            <BadgeAlert className="h-3 w-3" aria-hidden />
            Guidance, not diagnosis. Emergencies → doctor. Voice clips are transcribed, not stored.
          </p>
        </div>
      </SheetContent>
    </Sheet>
  )
}
