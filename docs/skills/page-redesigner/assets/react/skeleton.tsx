/**
 * components/ui/skeleton.tsx — the loading state. Copy into src/components/ui/.
 * Rule: a skeleton mirrors the geometry of the content it replaces (same box
 * heights), so the skeleton→content swap shifts nothing (CLS ≤ 0.1).
 * Shimmer is one CSS keyframe, disabled under prefers-reduced-motion.
 */
import type { CSSProperties } from 'react';

export function Skeleton({ w, h, r = 8, style }: { w: number | string; h: number; r?: number; style?: CSSProperties }) {
  return <span aria-hidden className="sk" style={{ width: w, height: h, borderRadius: r, ...style }} />;
}

/** Square stat tile: label line + big value + hint line. */
export function StatBoxSkeleton() {
  return (
    <div className="sk-card" aria-busy="true">
      <Skeleton w={92} h={10} />
      <Skeleton w={110} h={30} style={{ marginTop: 12 }} />
      <Skeleton w={140} h={9} style={{ marginTop: 10 }} />
    </div>
  );
}

/** Table: n rows of alternating widths inside a fixed-height box. */
export function TableSkeleton({ rows = 5, height = 220 }: { rows?: number; height?: number }) {
  return (
    <div className="sk-card" aria-busy="true" style={{ height }}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} style={{ display: 'flex', gap: 12, padding: '9px 0' }}>
          <Skeleton w={120} h={12} />
          <Skeleton w={64} h={12} style={{ marginLeft: 'auto' }} />
          <Skeleton w={48} h={12} />
        </div>
      ))}
    </div>
  );
}

/** Chart placeholder: same aspect box the chart will occupy. */
export function ChartSkeleton({ height = 220 }: { height?: number }) {
  return (
    <div className="sk-card" aria-busy="true" style={{ height }}>
      <Skeleton w="100%" h={height - 28} r={10} />
    </div>
  );
}

/* Matching CSS (put in the design-system stylesheet):
.sk { display:block; background: linear-gradient(100deg, var(--sk-base) 40%, var(--sk-shine) 50%, var(--sk-base) 60%); background-size: 200% 100%; animation: sk-shimmer 1.4s linear infinite; }
.sk-card { background: var(--card); border: 1px solid var(--line); border-radius: var(--r); padding: 16px; }
@keyframes sk-shimmer { to { background-position: -200% 0; } }
@media (prefers-reduced-motion: reduce) { .sk { animation: none; } }
:root { --sk-base: rgba(255,255,255,.06); --sk-shine: rgba(255,255,255,.12); }  // dark theme
*/
