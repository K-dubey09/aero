'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { toast } from 'sonner'
import { BadgeAlert, Bot, BrainCircuit, CircleStop, Loader2, Mic, MicOff, RefreshCw, Send, Settings2, Sparkles, Wrench } from 'lucide-react'
import type { MemberProfile } from '@/lib/health'
import type { AirQualityData } from '@/lib/airq-types'

export interface ChatMessage { role: 'user' | 'assistant'; content: string }

type BrainMode = 'auto' | 'nlp'

interface Props {
  open: boolean
  onOpenChange: (o: boolean) => void
  data: AirQualityData | null
  members: MemberProfile[]
}

/**
 * Smart prompt chips — adapt to what the app knows RIGHT NOW instead of a
 * static list: the user's live location, the current AQI band (so a
 * "cross tonight" question is actually answerable) and their real family
 * member names. Contextual understanding without extra UI complexity.
 */
function contextualPrompts(data: AirQualityData | null, members: MemberProfile[]): string[] {
  const city = data?.city.name
  const aqi = data?.aqi
  const target = aqi == null ? 200 : aqi < 250 ? 200 : 300
  const kid = members.find((m) => m.ageGroup === 'child')?.name
  return [
    kid ? `Is the air safe for ${kid} today?` : 'Can my kids play outside today?',
    city ? `What mask do I need in ${city} right now?` : 'What mask do I need today?',
    city ? `Will AQI cross ${target} tonight in ${city}?` : 'Will AQI cross 200 tonight?',
    'Compare Delhi and Mumbai air right now',
    'Set my alert threshold to 150',
  ]
}

const BRAIN_OPTIONS: Array<{ id: BrainMode; label: string; hint: string }> = [
  { id: 'auto', label: 'AERO Local', hint: 'On-device SLM · zero quota' },
  { id: 'nlp', label: 'NLP', hint: 'Instant deterministic' },
]

interface StreamMeta {
  provider?: string
  model?: string
  live?: boolean
  engine?: 'agent' | 'nlp' | 'local-slm'
  mode?: string
  tools?: boolean
}

export default function ChatPanel({ open, onOpenChange, data, members }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [degraded, setDegraded] = useState(false)
  const [engine, setEngine] = useState<'agent' | 'nlp' | 'local-slm' | null>(null)
  const [lastToolsUsed, setLastToolsUsed] = useState<string[] | null>(null)
  const [degradeReason, setDegradeReason] = useState<string | null>(null)
  const [meta, setMeta] = useState<StreamMeta | null>(null)
  // control plane: the user's brain + tools choice (shared with Telegram)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [brainMode, setBrainMode] = useState<BrainMode>('auto')
  const [toolsEnabled, setToolsEnabled] = useState(true)
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const streamRef = useRef<MediaStream | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const revealTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, busy])

  useEffect(() => () => {
    // cleanup on unmount
    if (revealTimer.current) clearInterval(revealTimer.current)
    streamRef.current?.getTracks().forEach((t) => t.stop())
    abortRef.current?.abort()
  }, [])

  /** load the shared control-plane settings when the panel opens */
  useEffect(() => {
    if (!open || settingsLoaded) return
    let alive = true
    fetch('/api/settings', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { brainMode?: BrainMode; toolsEnabled?: boolean } | null) => {
        if (!alive || !j) return
        if (j.brainMode === 'auto' || j.brainMode === 'nlp') setBrainMode(j.brainMode)
        if (typeof j.toolsEnabled === 'boolean') setToolsEnabled(j.toolsEnabled)
        setSettingsLoaded(true)
      })
      .catch(() => undefined)
    return () => { alive = false }
  }, [open, settingsLoaded])

  /** persist one control-plane change — shared with the Telegram bot instantly */
  const saveSettings = useCallback(async (patch: { brainMode?: BrainMode; toolsEnabled?: boolean }) => {
    setSavingSettings(true)
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const json = (await res.json().catch(() => null)) as { ok?: boolean; brainMode?: BrainMode; toolsEnabled?: boolean; persisted?: boolean; error?: string } | null
      if (!res.ok || !json?.ok) {
        toast.error(json?.error ?? 'Could not save the setting.')
        return
      }
      if (patch.brainMode) setBrainMode(patch.brainMode)
      if (patch.toolsEnabled !== undefined) setToolsEnabled(patch.toolsEnabled)
      if (json.persisted === false) {
        toast.warning('Applied, but not saved to the database — try again shortly.')
      } else {
        toast.success(
          patch.brainMode
            ? `Brain mode: ${patch.brainMode.toUpperCase()}${patch.brainMode === 'nlp' ? ' — zero quota, instant answers' : ''}`
            : patch.toolsEnabled
              ? 'Agent tools enabled'
              : 'Agent tools off — conversation only',
        )
      }
    } catch {
      toast.error('Could not save the setting.')
    } finally {
      setSavingSettings(false)
    }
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
      pollutants: p
        .filter((x): x is typeof x & { value: number } => x.value != null)
        .map((x) => `${x.name} ${x.key === 'co' ? x.value.toFixed(1) : Math.round(x.value)}${x.unit}`)
        .join(', '),
      whoNote: (() => {
        const w = data.analysis.who.filter((x) => x.ratio != null).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0))[0]
        return w && w.ratio != null ? `${w.name} at ${w.ratio.toFixed(1)}× WHO guideline` : ''
      })(),
      activities: data.analysis.activities.map((a) => `${a.key}: ${a.verdictLabel}${a.bestStart ? ` (best ${a.bestDay} ${a.bestStart})` : ''}`).join('; '),
      members: members.map((m) => ({ name: m.name, ageGroup: m.ageGroup, conditions: m.conditions || 'none', outdoorHours: m.outdoorHours ?? 2, location: m.locLabel || undefined })),
    }
  }, [data, members])

  /** progressive reveal for non-streamed JSON replies (cached answers, fallbacks) */
  const reveal = useCallback((full: string) => {
    setMessages((m) => [...m, { role: 'assistant', content: '' }])
    let i = 0
    const step = Math.max(2, Math.round(full.length / 60))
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
    }, 14)
  }, [])

  const send = useCallback(async (raw: string) => {
    const content = raw.trim()
    if (!content || busy) return
    const next: ChatMessage[] = [...messages, { role: 'user', content }]
    setMessages(next)
    setInput('')
    setBusy(true)
    setDegraded(false)
    setEngine(null)
    setLastToolsUsed(null)
    setDegradeReason(null)

    const ctrl = new AbortController()
    abortRef.current = ctrl

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: next.slice(-14), context: buildContext() }),
        signal: ctrl.signal,
      })

      // error paths (rate limit, bad request, provider outage surfaced as JSON)
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null
        throw new Error(j?.error ?? 'Assistant unavailable')
      }

      const ctype = res.headers.get('content-type') ?? ''

      if (ctype.includes('text/event-stream') && res.body) {
        // real token streaming from Gemini / OpenAI-compatible providers —
        // buffered and flushed on a short interval so the reply always renders
        // smoothly (typewriter), never as one chunk, regardless of how the
        // server delivers the deltas (model stream, NLP fallback, cache)
        setMessages((m) => [...m, { role: 'assistant', content: '' }])
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        let full = ''
        let pending = '' // un-flushed text — drained by the reveal timer
        let done = false
        let drainDone = false
        const flushTimer = revealTimer.current = setInterval(() => {
          if (!pending) {
            if (drainDone) {
              clearInterval(flushTimer)
              setBusy(false)
            }
            return
          }
          // release a few words at a time for a smooth reveal
          const take = pending.slice(0, 14)
          pending = pending.slice(14)
          full += take
          const snapshot = full
          setMessages((m) => {
            const copy = [...m]
            copy[copy.length - 1] = { role: 'assistant', content: snapshot }
            return copy
          })
        }, 16)
        const pushDelta = (text: string) => { pending += text }
        for (;;) {
          const { done: rdDone, value } = await reader.read()
          if (rdDone) break
          buf += decoder.decode(value, { stream: true })
          const frames = buf.split('\n\n')
          buf = frames.pop() ?? ''
          for (const frame of frames) {
            const line = frame.trim()
            if (!line.startsWith('data:')) continue
            let ev: {
              type?: string; text?: string; degraded?: boolean; engine?: string; reason?: string
              provider?: string; model?: string; live?: boolean; mode?: string; tools?: boolean
              toolUsed?: string; toolsUsed?: string[]
            }
            try {
              ev = JSON.parse(line.slice(5))
            } catch { continue }
            if (ev.type === 'meta') {
              setMeta({
                provider: ev.provider,
                model: ev.model,
                live: ev.live,
                engine: ev.engine === 'nlp' ? 'nlp' : ev.engine === 'agent' ? 'agent' : ev.engine === 'local-slm' ? 'local-slm' : undefined,
                mode: ev.mode,
                tools: ev.tools,
              })
              if (ev.engine === 'nlp' || ev.engine === 'agent' || ev.engine === 'local-slm') setEngine(ev.engine)
            } else if (ev.type === 'delta' && typeof ev.text === 'string') {
              pushDelta(ev.text)
            } else if (ev.type === 'done') {
              setDegraded(Boolean(ev.degraded))
              if (ev.engine === 'nlp') setEngine('nlp')
              if (ev.engine === 'agent') setEngine('agent')
              if (ev.engine === 'local-slm') setEngine('local-slm')
              if (Array.isArray(ev.toolsUsed) && ev.toolsUsed.length) setLastToolsUsed(ev.toolsUsed)
              else if (typeof ev.toolUsed === 'string') setLastToolsUsed([ev.toolUsed])
              setDegradeReason(typeof ev.reason === 'string' && ev.reason.trim() ? ev.reason : null)
              done = true
            }
          }
        }
        if (!done && !full.trim() && !pending.trim()) throw new Error('Empty reply')
        if (!full.trim() && !pending.trim()) throw new Error('Empty reply')
        drainDone = true // timer drains the rest, then clears busy
      } else {
        // JSON reply (cached instant answer or compatibility path)
        const json = (await res.json()) as { reply?: string; degraded?: boolean; cached?: boolean; engine?: string; reason?: string }
        if (!json.reply) throw new Error('Assistant unavailable')
        setDegraded(Boolean(json.degraded))
        setDegradeReason(typeof json.reason === 'string' && json.reason.trim() ? json.reason : null)
        if (json.cached) setMeta((m) => ({ ...(m ?? {}), live: m?.live ?? false }))
        reveal(json.reply)
      }
    } catch (e) {
      // stop any in-flight typewriter drain before writing the error bubble —
      // otherwise pending deltas would be appended onto the wrong message
      if (revealTimer.current) {
        clearInterval(revealTimer.current)
        revealTimer.current = null
      }
      if (e instanceof DOMException && e.name === 'AbortError') {
        setBusy(false)
        return
      }
      const msg = e instanceof Error ? e.message : 'Assistant unavailable'
      toast.error(msg, { duration: 6000 })
      setMessages((m) => [
        ...m,
        { role: 'assistant', content: 'I could not reach my briefing room just now — please try again in a moment.' },
      ])
      setBusy(false)
    } finally {
      abortRef.current = null
    }
  }, [messages, busy, buildContext, reveal])

  const stop = useCallback(() => {
    abortRef.current?.abort()
    if (revealTimer.current) clearInterval(revealTimer.current)
    revealTimer.current = null
    setBusy(false)
  }, [])

  const reset = () => {
    stop()
    setMessages([])
    setInput('')
    setDegraded(false)
    setDegradeReason(null)
    setLastToolsUsed(null)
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

  const nlpAnswering = engine === 'nlp'
  const agentAnswering = (engine === 'agent' || engine === 'local-slm') && meta?.model
  const modeChip = meta?.mode ? meta.mode.toUpperCase() : null

  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) stop(); onOpenChange(o) }}>
      <SheetContent className="w-full sm:max-w-md p-0 flex flex-col gap-0 glass-strong">
        <SheetHeader className="border-b px-4 py-3 space-y-1">
          <SheetTitle className="flex items-center gap-2 text-base pr-8">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/15 blip" aria-hidden>
              <Bot className="h-4 w-4 text-primary" />
            </span>
            Ask AERO
            {agentAnswering && (
              <Badge variant="outline" className="ml-1 text-[10px] font-normal text-muted-foreground capitalize" title={engine === 'local-slm' ? 'On-device SLM answering (grounded in our live database)' : 'Live AI agent answering (tool-using)'}>
                {engine === 'local-slm' ? 'On-device' : meta?.provider === 'gemini' ? 'Agent' : meta?.provider} · {meta?.model}
              </Badge>
            )}
            {nlpAnswering && (
              <Badge variant="outline" className="ml-1 text-[10px] font-normal text-muted-foreground" title={degraded ? degradeReason ?? 'AI offline — built-in engine answering' : 'NLP mode selected — offline engine answering'}>
                AERO Lite (NLP){lastToolsUsed?.length ? ' + tool' : ''}
              </Badge>
            )}
            {modeChip && (
              <span className="text-[10px] text-muted-foreground" title="Brain mode from your settings">
                · {modeChip}
              </span>
            )}
          </SheetTitle>
          <div className="flex items-center gap-2">
            <SheetDescription className="text-xs flex-1 min-w-0">
              {data
                ? `Grounded in live data: ${data.city.name} · AQI ${data.aqi} (${data.category.label})`
                : 'Pick a location first for grounded answers.'}
              {lastToolsUsed?.length ? (
                <span className="block text-[10px] text-primary/80" title="Agent tools executed this turn">
                  <Wrench className="mr-1 inline h-3 w-3" aria-hidden />
                  tools: {lastToolsUsed.join(', ')}
                </span>
              ) : null}
            </SheetDescription>
            <button
              onClick={() => setSettingsOpen((o) => !o)}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-accent"
              aria-label="Agent settings (brain mode and tools)"
              aria-expanded={settingsOpen}
              title="Brain mode & tools — synced with Telegram"
            >
              <Settings2 className={`h-4 w-4 ${settingsOpen ? 'text-primary' : 'text-muted-foreground'}`} aria-hidden />
            </button>
          </div>
        </SheetHeader>

        {settingsOpen && (
          <div className="border-b bg-muted/30 px-4 py-3 space-y-3">
            <div>
              <p className="flex items-center gap-1.5 text-xs font-semibold">
                <BrainCircuit className="h-3.5 w-3.5 text-primary" aria-hidden />
                Brain mode
                <span className="ml-auto font-normal text-[10px] text-muted-foreground">synced with Telegram</span>
              </p>
              <div className="mt-2 grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Brain mode">
                {BRAIN_OPTIONS.map((o) => {
                  const active = brainMode === o.id
                  return (
                    <button
                      key={o.id}
                      role="radio"
                      aria-checked={active}
                      disabled={savingSettings}
                      onClick={() => { if (!active) void saveSettings({ brainMode: o.id }) }}
                      className={`rounded-lg border px-2 py-1.5 text-center transition-colors ${
                        active ? 'border-primary bg-primary/10' : 'hover:bg-accent'
                      } ${savingSettings ? 'opacity-60' : ''}`}
                    >
                      <span className={`block text-xs font-medium ${active ? 'font-semibold text-foreground' : ''}`}>{o.label}</span>
                      <span className="mt-0.5 block text-[9px] leading-tight text-muted-foreground">{o.hint}</span>
                    </button>
                  )
                })}
              </div>
              {brainMode === 'auto' && (
                <p className="mt-1.5 text-[10px] leading-snug text-muted-foreground">
                  Answers come from the on-device SLM (SmolLM2, ~135 MB, downloaded once at runtime) grounded in the live AQI database through RAG — no remote AI, no quota.
                </p>
              )}
              {brainMode === 'nlp' && (
                <p className="mt-1.5 text-[10px] leading-snug text-muted-foreground">
                  Offline engine — instant, zero quota, still runs agent tools (settings changes) deterministically.
                </p>
              )}
            </div>
            <label className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5">
                <Wrench className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                <span className="text-xs font-medium">Agent tools</span>
                <span className="text-[10px] text-muted-foreground">live fetches + settings writes</span>
              </span>
              <Switch
                checked={toolsEnabled}
                disabled={savingSettings}
                onCheckedChange={(on) => void saveSettings({ toolsEnabled: on })}
                aria-label="Toggle agent tools"
              />
            </label>
            {!toolsEnabled && (
              <p className="text-[10px] leading-snug text-muted-foreground">
                Conversation-only mode: no live fetches, no writes. Alerts commands and the bell menu keep working.
              </p>
            )}
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-4 py-4 min-h-0 scroll-slim">
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-4 text-center">
              <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10">
                <Sparkles className="h-6 w-6 text-primary" aria-hidden />
              </span>
              <div>
                <p className="text-sm font-medium">Your air copilot is on station</p>
                <p className="mt-1 text-xs text-muted-foreground max-w-[280px]">
                  Hindi / Hinglish bhi chalega. Ask anything — or tap a prompt — masks, purifiers, timing, comparisons, settings.
                </p>
              </div>
              <div className="flex w-full flex-col gap-2">
                {contextualPrompts(data, members).map((q) => (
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
            <div className="flex flex-col gap-3" role="log" aria-live="polite" aria-label="Conversation with AERO">
              {messages.map((m, i) => {
                const isLast = i === messages.length - 1
                const thinking = m.role === 'assistant' && isLast && busy && !m.content
                return (
                  <div
                    key={i}
                    className={
                      m.role === 'user'
                        ? 'ml-auto max-w-[85%] rounded-2xl rounded-br-sm bg-primary px-3.5 py-2.5 text-sm text-primary-foreground whitespace-pre-wrap'
                        : 'mr-auto max-w-[90%] rounded-2xl rounded-bl-sm bg-muted px-3.5 py-2.5 text-sm whitespace-pre-wrap leading-relaxed break-words min-w-0 hi-text'
                    }
                  >
                    {thinking ? (
                      <span className="flex items-center gap-1.5 py-0.5" role="status" aria-label="AERO is thinking">
                        <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/70 breathe" />
                        <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/70 breathe" style={{ animationDelay: '0.2s' }} />
                        <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/70 breathe" style={{ animationDelay: '0.4s' }} />
                      </span>
                    ) : (
                      <span aria-busy={Boolean(busy && isLast)}>{m.content}</span>
                    )}
                  </div>
                )
              })}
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
            {busy ? (
              <Button type="button" size="icon" variant="outline" onClick={stop} aria-label="Stop generating">
                <CircleStop className="h-4 w-4" aria-hidden />
              </Button>
            ) : (
              <Button
                type="button"
                size="icon"
                variant={recording ? 'destructive' : 'outline'}
                disabled={transcribing}
                onClick={() => (recording ? stopRecording() : startRecording())}
                aria-label={recording ? 'Stop recording' : 'Record voice question'}
              >
                {transcribing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : recording ? <MicOff className="h-4 w-4" aria-hidden /> : <Mic className="h-4 w-4" aria-hidden />}
              </Button>
            )}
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
