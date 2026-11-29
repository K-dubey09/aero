'use client'

/**
 * Agent control-plane section of the AERO chat panel — brain-mode selector
 * (on-device SLM vs deterministic NLP) and the agent-tools switch, synced
 * with the Telegram bot. Purely presentational: every change is delegated to
 * onBrainMode / onTools, which the facade persists via /api/settings.
 */

import { BrainCircuit, Wrench } from 'lucide-react'
import { Switch } from '@/components/ui/switch'
import { BRAIN_OPTIONS, type BrainMode } from './chat-panel-context'

interface Props {
  brainMode: BrainMode
  toolsEnabled: boolean
  savingSettings: boolean
  onBrainMode: (mode: BrainMode) => void
  onTools: (on: boolean) => void
}

export function ChatPanelSettings({ brainMode, toolsEnabled, savingSettings, onBrainMode, onTools }: Props) {
  return (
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
                onClick={() => { if (!active) onBrainMode(o.id) }}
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
          onCheckedChange={onTools}
          aria-label="Toggle agent tools"
        />
      </label>
      {!toolsEnabled && (
        <p className="text-[10px] leading-snug text-muted-foreground">
          Conversation-only mode: no live fetches, no writes. Alerts commands and the bell menu keep working.
        </p>
      )}
    </div>
  )
}
