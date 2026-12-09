import * as pdfjsLib from 'pdfjs-dist';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.mjs?url';

// Initialize PDF.js worker
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;

/** Longest side (px) a rendered PDF page may reach. Guards memory on huge poster PDFs. */
export const DEFAULT_MAX_RENDER_PX = 3000;

/** PDF.js scale that renders a page at the given DPI (PDF user space is 72 units per inch). */
export const PRINT_DPI = 600;
export const PRINT_SCALE = PRINT_DPI / 72;
/** Enough pixels for a ~10" card at 600 DPI. */
export const PRINT_MAX_RENDER_PX = 6000;

/**
 * Free a canvas's pixel buffer right away. WebKit (the Tauri webview on macOS) keeps the
 * backing store of an unreferenced canvas until GC, so a bulk import of 100+ pages piles
 * up gigabytes and the webview gets killed.
 */
export function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Render first page of a PDF file to a high-DPI image data URL
 */
export async function renderPdfPageToDataUrl(
  file: File,
  scale = 1.5,
  maxDimPx = DEFAULT_MAX_RENDER_PX
): Promise<{ dataUrl: string; width: number; height: number; pageCount: number }> {
  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
  const pdf = await loadingTask.promise;
  const page = await pdf.getPage(1);

  // Auto-cap scale so large poster PDFs do not blow up memory while maintaining crisp 1000px+ QR detail
  const baseViewport = page.getViewport({ scale: 1.0 });
  const maxDim = Math.max(baseViewport.width, baseViewport.height);
  const targetScale = Math.min(scale, Math.max(1.0, maxDimPx / maxDim));
  const viewport = page.getViewport({ scale: targetScale });

  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  await page.render({ canvasContext: ctx, viewport, canvas }).promise;
  const dataUrl = canvas.toDataURL('image/png');
  const result = {
    dataUrl,
    width: Math.round(viewport.width),
    height: Math.round(viewport.height),
    pageCount: pdf.numPages,
  };
  releaseCanvas(canvas);
  page.cleanup();
  await loadingTask.destroy();
  return result;
}

/**
 * Render all pages of a PDF file to high-DPI image data URLs (for multi-page bulk QRs)
 */
export async function renderAllPdfPagesToDataUrls(
  file: File,
  scale = 1.5,
  onProgress?: (current: number, total: number) => void,
  maxDimPx = DEFAULT_MAX_RENDER_PX
): Promise<Array<{ pageNumber: number; dataUrl: string; width: number; height: number }>> {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const numPages = pdf.numPages;
  const results: Array<{ pageNumber: number; dataUrl: string; width: number; height: number }> = [];

  for (let i = 1; i <= numPages; i++) {
    const page = await pdf.getPage(i);
    const baseViewport = page.getViewport({ scale: 1.0 });
    const maxDim = Math.max(baseViewport.width, baseViewport.height);
    const targetScale = Math.min(scale, Math.max(1.0, maxDimPx / maxDim));
    const viewport = page.getViewport({ scale: targetScale });

    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      results.push({
        pageNumber: i,
        dataUrl: canvas.toDataURL('image/png'),
        width: Math.round(viewport.width),
        height: Math.round(viewport.height),
      });
    }
    releaseCanvas(canvas);
    page.cleanup();
    if (onProgress) onProgress(i, numPages);
  }

  return results;
}

/**
 * Read image file to Data URL
 */
export function readImageToDataUrl(
  file: File
): Promise<{ dataUrl: string; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const dataUrl = e.target?.result as string;
      const img = new Image();
      img.onload = () => {
        resolve({
          dataUrl,
          width: img.naturalWidth,
          height: img.naturalHeight,
        });
      };
      img.onerror = reject;
      img.src = dataUrl;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/**
 * Automatically trims outer quiet zone / whitespace padding around content
 */
export function trimImageWhitespace(
  sourceDataUrl: string,
  threshold = 235
): Promise<{
  trimmedUrl: string;
  bounds?: { x: number; y: number; width: number; height: number };
  /** Size of the source image the bounds refer to */
  width: number;
  height: number;
}> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const srcW = img.naturalWidth;
      const srcH = img.naturalHeight;
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        resolve({ trimmedUrl: sourceDataUrl, width: srcW, height: srcH });
        return;
      }
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const data = imgData.data;

      let minX = canvas.width;
      let minY = canvas.height;
      let maxX = -1;
      let maxY = -1;

      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          const idx = (y * canvas.width + x) * 4;
          const r = data[idx];
          const g = data[idx + 1];
          const b = data[idx + 2];
          const a = data[idx + 3];

          const isWhitespace = a < 25 || (r >= threshold && g >= threshold && b >= threshold);
          if (!isWhitespace) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      if (
        maxX < minX ||
        maxY < minY ||
        (minX === 0 && minY === 0 && maxX === canvas.width - 1 && maxY === canvas.height - 1)
      ) {
        releaseCanvas(canvas);
        resolve({ trimmedUrl: sourceDataUrl, width: srcW, height: srcH });
        return;
      }

      const trimW = maxX - minX + 1;
      const trimH = maxY - minY + 1;

      const trimmedCanvas = document.createElement('canvas');
      trimmedCanvas.width = trimW;
      trimmedCanvas.height = trimH;
      const tCtx = trimmedCanvas.getContext('2d');
      if (!tCtx) {
        releaseCanvas(canvas);
        resolve({ trimmedUrl: sourceDataUrl, width: srcW, height: srcH });
        return;
      }

      tCtx.drawImage(canvas, minX, minY, trimW, trimH, 0, 0, trimW, trimH);
      const trimmedUrl = trimmedCanvas.toDataURL('image/png');
      releaseCanvas(canvas);
      releaseCanvas(trimmedCanvas);
      resolve({
        trimmedUrl,
        bounds: { x: minX, y: minY, width: trimW, height: trimH },
        width: srcW,
        height: srcH,
      });
    };
    img.onerror = reject;
    img.src = sourceDataUrl;
  });
}

/**
 * Converts white and near-white background pixels to transparent alpha (Chroma-key)
 */
export function createTransparentVersion(sourceDataUrl: string, threshold = 235): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(sourceDataUrl);
        return;
      }
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const data = imgData.data;

      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const a = data[i + 3];

        if (a === 0) continue;

        if (r >= threshold && g >= threshold && b >= threshold) {
          data[i + 3] = 0; // 100% transparent
        } else if (r >= threshold - 30 && g >= threshold - 30 && b >= threshold - 30) {
          const minChannel = Math.min(r, g, b);
          const ratio = Math.max(0, Math.min(1, (threshold - minChannel) / 30));
          data[i + 3] = Math.round(a * ratio);
        }
      }

      ctx.putImageData(imgData, 0, 0);
      const out = canvas.toDataURL('image/png');
      releaseCanvas(canvas);
      resolve(out);
    };
    img.onerror = reject;
    img.src = sourceDataUrl;
  });
}

/**
 * Invert image colors (for white QR on black background)
 */
export function createInvertedVersion(sourceDataUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(sourceDataUrl);
        return;
      }
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const data = imgData.data;

      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) continue;
        data[i] = 255 - data[i];
        data[i + 1] = 255 - data[i + 1];
        data[i + 2] = 255 - data[i + 2];
      }

      ctx.putImageData(imgData, 0, 0);
      const out = canvas.toDataURL('image/png');
      releaseCanvas(canvas);
      resolve(out);
    };
    img.onerror = reject;
    img.src = sourceDataUrl;
  });
}

/** A crop rectangle as fractions (0..1) of the source image. */
export interface TrimFraction {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Whole image, i.e. nothing trimmed. */
export const FULL_TRIM: TrimFraction = { x: 0, y: 0, w: 1, h: 1 };

/** Crop an image to a fractional rectangle. Returns the source URL if it is the whole image. */
export function cropToFraction(sourceDataUrl: string, f: TrimFraction): Promise<string> {
  if (f.x <= 0.0005 && f.y <= 0.0005 && f.w >= 0.999 && f.h >= 0.999) {
    return Promise.resolve(sourceDataUrl);
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const sx = Math.round(f.x * img.naturalWidth);
      const sy = Math.round(f.y * img.naturalHeight);
      const sw = Math.max(1, Math.round(f.w * img.naturalWidth));
      const sh = Math.max(1, Math.round(f.h * img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(sourceDataUrl);
        return;
      }
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      const out = canvas.toDataURL('image/png');
      releaseCanvas(canvas);
      resolve(out);
    };
    img.onerror = reject;
    img.src = sourceDataUrl;
  });
}

/** Fractional trim rectangle from a trimImageWhitespace result. */
export function trimResultToFraction(res: {
  bounds?: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
}): TrimFraction {
  if (!res.bounds || res.width <= 0 || res.height <= 0) return FULL_TRIM;
  return {
    x: res.bounds.x / res.width,
    y: res.bounds.y / res.height,
    w: res.bounds.width / res.width,
    h: res.bounds.height / res.height,
  };
}

/**
 * Makes a batch of cards crop consistently. Cropping each card to its own content makes
 * cards with a long name (wider content) shrink more inside the QR box than cards with a
 * short one, so they no longer line up with the template. Instead every card of the same
 * page shape gets one shared crop: `reference` (the crop the single-card layout was set up
 * with) when the shape matches, otherwise the union of the batch's own crops.
 */
export function unifyTrimFractions(
  items: Array<{ id: string; frac: TrimFraction; aspect: number }>,
  reference: { frac: TrimFraction; aspect: number } | null
): Map<string, TrimFraction> {
  const out = new Map<string, TrimFraction>();
  const same = (a: number, b: number) => Math.abs(a - b) / Math.max(a, b) < 0.03;
  const groups: Array<{ aspect: number; members: typeof items }> = [];
  for (const it of items) {
    if (reference && same(it.aspect, reference.aspect)) {
      out.set(it.id, reference.frac);
      continue;
    }
    let g = groups.find((x) => same(x.aspect, it.aspect));
    if (!g) {
      g = { aspect: it.aspect, members: [] };
      groups.push(g);
    }
    g.members.push(it);
  }
  for (const g of groups) {
    let l = 1;
    let t = 1;
    let r = 0;
    let b = 0;
    for (const m of g.members) {
      l = Math.min(l, m.frac.x);
      t = Math.min(t, m.frac.y);
      r = Math.max(r, m.frac.x + m.frac.w);
      b = Math.max(b, m.frac.y + m.frac.h);
    }
    const union: TrimFraction = { x: l, y: t, w: r - l, h: b - t };
    for (const m of g.members) out.set(m.id, union);
  }
  return out;
}
