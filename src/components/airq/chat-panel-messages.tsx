'use client'

/**
 * Conversation surface of the AERO chat panel. Renders the empty state with
 * context-aware prompt chips when no messages exist, otherwise the scrolling
 * message log with the animated "thinking" indicator and auto-scroll anchor.
 * Pure presentation — messages, busy state and the send handler come from the
 * ChatPanel facade via props.
 */

import type { RefObject } from 'react'
import { Sparkles } from 'lucide-react'
import type { MemberProfile } from '@/lib/health'
import type { AirQualityData } from '@/lib/airq-types'
import type { ChatMessage } from './chat-panel-context'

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

interface Props {
  messages: ChatMessage[]
  busy: boolean
  data: AirQualityData | null
  members: MemberProfile[]
  send: (q: string) => void
  bottomRef: RefObject<HTMLDivElement | null>
}

export function ChatPanelLog({ messages, busy, data, members, send, bottomRef }: Props) {
  return (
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
  )
}
