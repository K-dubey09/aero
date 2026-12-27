/**
 * components/ui/states.tsx — ErrorState / EmptyState / StatusChip.
 * Copy into src/components/ui/. Every async surface composes these instead of
 * improvising (react-architecture.md §4): error names what failed + offers Retry;
 * empty offers the next action; the chip keeps fallback data honest.
 */
import type { ReactNode } from 'react';

export function ErrorState({ title, detail, onRetry, compact }: {
  title: string;
  detail?: string;
  onRetry?: () => void;
  compact?: boolean;
}) {
  return (
    <div role="alert" className={`state state--error${compact ? ' state--compact' : ''}`}>
      <span className="state__icon" aria-hidden>⚠</span>
      <div className="state__body">
        <strong>{title}</strong>
        {detail ? <span className="state__detail">{detail}</span> : null}
      </div>
      {onRetry ? (
        <button type="button" className="btn btn--ghost" onClick={onRetry}>Retry</button>
      ) : null}
    </div>
  );
}

export function EmptyState({ title, hint, action }: {
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className="state">
      <span className="state__icon" aria-hidden>○</span>
      <div className="state__body">
        <strong>{title}</strong>
        {hint ? <span className="state__detail">{hint}</span> : null}
      </div>
      {action}
    </div>
  );
}

export type DataSource = 'live' | 'seed' | 'stale';

/** Shows where the numbers come from — seed fallback is labeled, never silent. */
export function StatusChip({ source, updatedAt }: { source: DataSource; updatedAt?: string }) {
  const map: Record<DataSource, { label: string; tone: string }> = {
    live: { label: 'LIVE', tone: 'good' },
    seed: { label: 'SAMPLE — API OFFLINE', tone: 'warn' },
    stale: { label: 'CACHED', tone: 'faint' },
  };
  const { label, tone } = map[source];
  return (
    <span className={`chip chip--${tone}`}>
      <b className="chip__dot" aria-hidden />
      {label}
      {updatedAt ? <span className="chip__meta"> · {updatedAt}</span> : null}
    </span>
  );
}

/* Matching CSS (design-system stylesheet):
.state { display:flex; gap:12px; align-items:center; padding:16px; border:1px dashed var(--line-2); border-radius: var(--r); background: var(--card); }
.state--error { border-color: color-mix(in srgb, var(--bad) 35%, transparent); }
.state--compact { padding: 10px 12px; }
.state__body { display:flex; flex-direction:column; gap:2px; min-width:0; }
.state__detail { color: var(--muted); font-size: 12.5px; }
.chip__dot { width:6px; height:6px; border-radius:99px; background: currentColor; }
.chip--good .chip__dot { animation: breathe 2s ease-in-out infinite; }
*/
