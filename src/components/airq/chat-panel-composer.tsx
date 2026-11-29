'use client'

/**
 * Composer footer of the AERO chat panel — the "new chat" reset, the message
 * form with voice-record / stop-generating / send controls, and the guidance
 * disclaimer. Pure presentation: text state and all handlers come from the
 * ChatPanel facade via props.
 */

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { BadgeAlert, CircleStop, Loader2, Mic, MicOff, RefreshCw, Send } from 'lucide-react'

interface Props {
  hasMessages: boolean
  busy: boolean
  transcribing: boolean
  recording: boolean
  input: string
  setInput: (v: string) => void
  send: (raw: string) => void
  stop: () => void
  reset: () => void
  startRecording: () => void
  stopRecording: () => void
}

export function ChatPanelComposer({
  hasMessages, busy, transcribing, recording, input, setInput,
  send, stop, reset, startRecording, stopRecording,
}: Props) {
  return (
    <div className="border-t p-3">
      {hasMessages && (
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
            aria-label={transcribing ? 'Transcribing voice…' : recording ? 'Stop recording' : 'Record voice question'}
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
  )
}
