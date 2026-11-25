export function BrandMark({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden focusable="false">
      <defs>
        <linearGradient id="ag-shield" x1="8" y1="4" x2="40" y2="44" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#2dd4a7" />
          <stop offset="1" stopColor="#0d9488" />
        </linearGradient>
      </defs>
      {/* shield */}
      <path
        d="M24 3.5 41 10v13.2C41 33.6 33.8 41.6 24 44.5 14.2 41.6 7 33.6 7 23.2V10L24 3.5Z"
        fill="url(#ag-shield)"
        fillOpacity="0.16"
        stroke="url(#ag-shield)"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
      {/* airflow lines */}
      <path d="M13 19.5h13.5a4 4 0 1 0-3.9-4.9" stroke="#2dd4a7" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M13 25.5h18a4 4 0 1 1-3.9 4.9" stroke="#5eead4" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M13 31.5h8.5" stroke="#2dd4a7" strokeWidth="2.4" strokeLinecap="round" opacity="0.7" />
    </svg>
  )
}

export function BrandLockup({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex items-center gap-2.5 shrink-0">
      <BrandMark size={compact ? 30 : 36} />
      <div className="leading-tight hidden min-[430px]:block">
        <p className="font-semibold tracking-tight whitespace-nowrap">
          AeroGuard <span className="text-primary">AI</span>
        </p>
        {!compact && (
          <p className="text-[11px] text-muted-foreground hidden sm:block whitespace-nowrap">
            Air Quality Command Center
          </p>
        )}
      </div>
    </div>
  )
}
