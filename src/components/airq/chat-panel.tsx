'use client'

/**
 * Ask AERO chat panel (Sheet) — the assistant UI facade. Owns conversation
 * state, the streaming/JSON reply pipeline against /api/chat (typewriter
 * reveal + abort) and the agent control-plane settings; message log, settings
 * section, composer and voice capture live in the sibling chat-panel-* files.
 * Public contract (default ChatPanel export, Props, ChatMessage) unchanged.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { toast } from 'sonner'
import { Bot, Settings2, Wrench } from 'lucide-react'
import type { MemberProfile } from '@/lib/health'
import { apiGet, apiPost, ApiError, requestRaw } from '@/lib/api/client'
import { endpoints } from '@/lib/api/endpoints'
import type { AirQualityData } from '@/lib/airq-types'
import { buildChatContext, type BrainMode, type ChatMessage, type StreamMeta } from './chat-panel-context'
import { useVoiceRecorder } from './chat-panel-voice'
import { ChatPanelSettings } from './chat-panel-settings'
import { ChatPanelLog } from './chat-panel-messages'
import { ChatPanelComposer } from './chat-panel-composer'

export type { ChatMessage } from './chat-panel-context'

interface Props {
  open: boolean
  onOpenChange: (o: boolean) => void
  data: AirQualityData | null
  members: MemberProfile[]
}

export default function ChatPanel({ open, onOpenChange, data, members }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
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
  const abortRef = useRef<AbortController | null>(null)
  const revealTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, busy])

  useEffect(() => () => {
    // cleanup on unmount
    if (revealTimer.current) clearInterval(revealTimer.current)
    abortRef.current?.abort()
  }, [])

  /** load the shared control-plane settings when the panel opens */
  useEffect(() => {
    if (!open || settingsLoaded) return
    let alive = true
    apiGet<{ brainMode?: BrainMode; toolsEnabled?: boolean }>(endpoints.settings())
      .catch(() => null)
      .then((j) => {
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
      const json = await apiPost<{ ok?: boolean; brainMode?: BrainMode; toolsEnabled?: boolean; persisted?: boolean; error?: string }>(
        endpoints.settings(),
        patch,
      ).catch((e): { ok?: boolean; brainMode?: BrainMode; toolsEnabled?: boolean; persisted?: boolean; error?: string } | null =>
        e instanceof ApiError ? { ok: false, error: e.detail ?? undefined } : null)
      if (!json?.ok) {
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

  const buildContext = useCallback(() => buildChatContext(data, members), [data, members])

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
      // SSE streaming — requestRaw() hands back the Response so the reader
      // below works unchanged; the endpoint path lives in endpoints.ts
      const res = await requestRaw(endpoints.chat(), {
        method: 'POST',
        body: { messages: next.slice(-14), context: buildContext() },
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

  // voice capture (mic button in the composer) — transcripts are sent as messages
  const { recording, transcribing, startRecording, stopRecording } = useVoiceRecorder((text) => send(text))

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
          <ChatPanelSettings
            brainMode={brainMode}
            toolsEnabled={toolsEnabled}
            savingSettings={savingSettings}
            onBrainMode={(mode) => void saveSettings({ brainMode: mode })}
            onTools={(on) => void saveSettings({ toolsEnabled: on })}
          />
        )}

        <ChatPanelLog
          messages={messages}
          busy={busy}
          data={data}
          members={members}
          send={send}
          bottomRef={bottomRef}
        />

        <ChatPanelComposer
          hasMessages={messages.length > 0}
          busy={busy}
          transcribing={transcribing}
          recording={recording}
          input={input}
          setInput={setInput}
          send={send}
          stop={stop}
          reset={reset}
          startRecording={startRecording}
          stopRecording={stopRecording}
        />
      </SheetContent>
    </Sheet>
  )
}
