import { useEffect, useState } from 'react';
import { releaseCanvas } from './imageUtils';

const cache = new Map<string, Promise<string>>();

/** Next power of two (min 128) so zooming only produces a few distinct sizes. */
function bucket(px: number): number {
  let b = 128;
  while (b < px) b *= 2;
  return b;
}

/**
 * Downscaled copy of an image for on-screen previews. Showing a 1300x1950 px image in a
 * 50 px slot still makes the browser decode all of it; 130 of those is gigabytes of RAM.
 * Exports use the original data URLs, never these.
 */
function makeThumbnail(url: string, maxPx: number): Promise<string> {
  const key = `${maxPx}|${url.length}|${url.slice(-64)}|${url.slice(32, 96)}`;
  let hit = cache.get(key);
  if (!hit) {
    hit = new Promise<string>((resolve) => {
      const img = new Image();
      img.onload = () => {
        const longest = Math.max(img.naturalWidth, img.naturalHeight);
        if (longest <= maxPx) {
          resolve(url);
          return;
        }
        const k = maxPx / longest;
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * k));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * k));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(url);
          return;
        }
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const out = canvas.toDataURL('image/png');
        releaseCanvas(canvas);
        resolve(out);
      };
      img.onerror = () => resolve(url);
      img.src = url;
    });
    cache.set(key, hit);
  }
  return hit;
}

/**
 * Returns a preview-sized version of `url` for display at about `displayPx` screen pixels
 * on its longest side (null until ready). Falls back to nothing, so callers can show the
 * original if they must: `useThumbnail(url, px) ?? undefined` renders blank while loading.
 */
export function useThumbnail(url: string | null | undefined, displayPx: number): string | null {
  const maxPx = bucket(Math.ceil(displayPx));
  const [thumb, setThumb] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (!url) {
      setThumb(null);
      return;
    }
    makeThumbnail(url, maxPx).then((t) => {
      if (alive) setThumb(t);
    });
    return () => {
      alive = false;
    };
  }, [url, maxPx]);
  return thumb;
}
