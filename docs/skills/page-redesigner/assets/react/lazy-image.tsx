/**
 * components/ui/lazy-image.tsx — images that never shift layout and never block LCP.
 * Copy into src/components/ui/. Below-fold images: loading="lazy" + intrinsic box.
 * Hero/LCP image: eager={true} → preloaded high-priority (never lazy-load the LCP).
 */
import { useEffect, useState } from 'react';

export function LazyImage({
  src,
  alt,
  width,
  height,
  eager = false,
  aspectRatio,
  className,
  onError,
}: {
  src: string;
  alt: string;
  width?: number;
  height?: number;
  eager?: boolean;
  aspectRatio?: string; // e.g. "16 / 9" — reserves the box pre-load
  className?: string;
  onError?: () => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!eager || !src) return;
    // Hint the browser early; the <img> below stays the single source of truth.
    const link = document.createElement('link');
    link.rel = 'preload';
    link.as = 'image';
    link.href = src;
    link.fetchPriority = 'high';
    document.head.appendChild(link);
    return () => { link.remove(); };
  }, [eager, src]);

  if (failed) {
    return (
      <div className="img-fallback" style={{ aspectRatio }} role="img" aria-label={alt} />
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      width={width}
      height={height}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      fetchPriority={eager ? 'high' : 'auto'}
      className={`lazy-img${loaded ? ' is-loaded' : ''}${className ? ` ${className}` : ''}`}
      style={{ aspectRatio }}
      onLoad={() => setLoaded(true)}
      onError={() => { setFailed(true); onError?.(); }}
    />
  );
}

/* Matching CSS:
.lazy-img { max-width:100%; height:auto; opacity:0; transition: opacity .25s ease-out; background: var(--sk-base); object-fit: cover; }
.lazy-img.is-loaded { opacity:1; }
@media (prefers-reduced-motion: reduce) { .lazy-img { transition:none; opacity:1; } }
.img-fallback { width:100%; background: var(--sk-base); border-radius: var(--r-in); }
*/
