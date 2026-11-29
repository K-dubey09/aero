'use client'

/**
 * Sticky bottom footer of the AeroGuard home page — data-source attribution
 * (Open-Meteo/CAMS, CPCB National AQI, WHO 2021) and the PromptWars
 * submission mark. Static presentational component, no props.
 */

import { TriangleAlert } from 'lucide-react'

export function AppFooter() {
  return (
    <footer className="mt-auto border-t bg-background/60">
      <div className="mx-auto w-full max-w-7xl px-4 py-4 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
          <p className="leading-snug max-w-[560px]">
            Live model data: Open-Meteo (CAMS) · Index: CPCB National AQI · WHO 2021 guidelines.
            Guidance is informational, not medical advice. Readings are model-grid estimates — for regulatory decisions refer CPCB/SPCB monitors.
          </p>
          <p className="flex items-center gap-1.5 sm:whitespace-nowrap">
            <TriangleAlert className="h-3.5 w-3.5 text-primary" aria-hidden />
            AeroGuard AI — PromptWars submission · Air Quality Copilot
          </p>
        </div>
      </div>
    </footer>
  )
}
