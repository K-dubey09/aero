/**
 * components/ui/lazy-section.tsx — mounts below-fold heavy blocks on approach.
 * Copy into src/components/ui/. The RESERVED SPACE (minHeight) prevents the mount
 * from shifting the page; content is never opacity-hidden (integrity rule 8 —
 * this lazy-mounts the block, it does not reveal hidden content).
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

export function LazySection({
  children,
  minHeight = 320,
  rootMargin = '240px',
  placeholder,
}: {
  children: ReactNode;
  minHeight?: number;
  rootMargin?: string;
  placeholder?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || mounted) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setMounted(true);
          io.disconnect();
        }
      },
      { rootMargin },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [mounted, rootMargin]);

  return (
    <div ref={ref} style={{ minHeight }}>
      {mounted ? children : placeholder}
    </div>
  );
}
