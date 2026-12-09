import {
  PDFArray,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFStream,
  StandardFonts,
  cmyk,
  decodePDFRawStream,
  rgb,
  type PDFEmbeddedPage,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from 'pdf-lib';
import type { BgType, PageBgType } from '../types';
import { trimImageWhitespace } from './imageUtils';

/**
 * 'rgb': colours stay as the artwork has them (default).
 * 'cmyk': print mode. Pure black text/line art becomes single-ink K100 black (not a
 * four-ink RGB-converted "rich" black), and colours the app draws itself are CMYK.
 * Embedded photos/logos and raster layers are not re-profiled; they keep their own colours.
 */
export type ColorMode = 'rgb' | 'cmyk';

/** PDF user space is 72 points per inch. */
export const PT_PER_INCH = 72;

/**
 * The template layer of a card. A vector template is the client's original PDF page,
 * embedded as-is so its text and line art stay sharp at any zoom or print size.
 * A raster template is used for image uploads (PNG/JPG) or older saved templates.
 */
export type TemplateLayer =
  | { kind: 'vector'; page: PDFEmbeddedPage }
  | { kind: 'raster'; image: PDFImage };

export interface CardDrawSpec {
  colorMode?: ColorMode;
  /** Card position and size on the page, in inches from the top-left corner. */
  x: number;
  y: number;
  width: number;
  height: number;
  background: [number, number, number] | null;
  template: TemplateLayer | null;
  templateInFront: boolean;
  /** QR layer and its box, in inches relative to the card's top-left corner. */
  qr: { layer: QrLayer; x: number; y: number; width: number; height: number } | null;
}

/**
 * The QR layer of a card. A raster QR already contains its backing and padding (it is
 * the whole QR box rendered at export DPI). A vector QR is the original PDF page; its
 * backing and padding are drawn here so it lines up exactly like the raster version.
 */
export type QrLayer =
  | { kind: 'image'; image: PDFImage }
  | {
      kind: 'vector';
      page: PDFEmbeddedPage;
      backing: [number, number, number] | null;
      paddingIn: number;
    };

/** Where a QR's original PDF lives, so export can embed it as vectors. */
export interface QrVectorSource {
  pdfUrl: string;
  pageIndex: number;
  /**
   * Raster render of the same page. When set, the vector page is cropped to the
   * non-white area found in this image, matching the app's "trim margins" result.
   */
  trimFromRasterUrl?: string | null;
  /** Crop as fractions of the page (shared across a batch); wins over trimFromRasterUrl. */
  trimFrac?: { x: number; y: number; w: number; h: number } | null;
  whiteThreshold?: number;
}

/**
 * Vector QRs only work when the app shows the QR's own pixels unchanged. "Transparent"
 * (white made see-through) and "invert on black" rewrite pixels, which can't be done
 * to vector artwork, so those modes keep the lossless image QR.
 */
export function canUseVectorQr(bgType: BgType, invertOnBlack: boolean): boolean {
  return bgType !== 'transparent' && !(bgType === 'black' && invertOnBlack);
}

/** Loaded source PDFs, shared across one export so a 132-page QR PDF is parsed once. */
export type SourcePdfCache = Map<string, Promise<PDFDocument>>;

function loadSourcePdf(cache: SourcePdfCache, pdfUrl: string): Promise<PDFDocument> {
  let pending = cache.get(pdfUrl);
  if (!pending) {
    pending = dataUrlToBytes(pdfUrl).then((bytes) => PDFDocument.load(bytes));
    cache.set(pdfUrl, pending);
  }
  return pending;
}

function imageSize(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = reject;
    img.src = url;
  });
}

/**
 * Embeds a QR's original PDF page as vectors, cropped to the trimmed area when asked.
 * Returns null if it can't be done faithfully (rotated page, unreadable file), and the
 * caller falls back to the lossless image QR.
 */
export async function embedQrPdfPage(
  doc: PDFDocument,
  source: QrVectorSource,
  cache: SourcePdfCache,
  colorMode: ColorMode = 'rgb'
): Promise<PDFEmbeddedPage | null> {
  try {
    const sourceDoc = await loadSourcePdf(cache, source.pdfUrl);
    if (colorMode === 'cmyk') convertPureBlackToK(sourceDoc, source.pageIndex);
    const page = sourceDoc.getPage(source.pageIndex);
    if (page.getRotation().angle % 360 !== 0) return null;
    const crop = page.getCropBox();
    let box = { left: crop.x, bottom: crop.y, right: crop.x + crop.width, top: crop.y + crop.height };

    if (source.trimFrac) {
      const f = source.trimFrac;
      const top = crop.y + crop.height;
      box = {
        left: crop.x + f.x * crop.width,
        right: crop.x + (f.x + f.w) * crop.width,
        top: top - f.y * crop.height,
        bottom: top - (f.y + f.h) * crop.height,
      };
    } else if (source.trimFromRasterUrl) {
      const [{ bounds }, size] = await Promise.all([
        trimImageWhitespace(source.trimFromRasterUrl, source.whiteThreshold ?? 235),
        imageSize(source.trimFromRasterUrl),
      ]);
      if (bounds && size.width > 0 && size.height > 0) {
        // Raster pixels (top-left origin) -> PDF points (bottom-left origin) in the crop box
        const sx = crop.width / size.width;
        const sy = crop.height / size.height;
        const top = crop.y + crop.height;
        box = {
          left: crop.x + bounds.x * sx,
          right: crop.x + (bounds.x + bounds.width) * sx,
          top: top - bounds.y * sy,
          bottom: top - (bounds.y + bounds.height) * sy,
        };
      }
    }

    const [embedded] = await doc.embedPages([page], [box]);
    return embedded;
  } catch (err) {
    console.warn('Could not embed QR PDF as vector; using image QR.', err);
    return null;
  }
}

export function qrBackingRgb(bgType: BgType): [number, number, number] | null {
  if (bgType === 'white') return [255, 255, 255];
  if (bgType === 'black') return [0, 0, 0];
  return null;
}

export async function dataUrlToBytes(dataUrl: string): Promise<Uint8Array> {
  const res = await fetch(dataUrl);
  return new Uint8Array(await res.arrayBuffer());
}

export function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) {
        reject(new Error('Failed to encode canvas as PNG.'));
        return;
      }
      resolve(new Uint8Array(await blob.arrayBuffer()));
    }, 'image/png');
  });
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * Embeds page 1 of the template PDF as vector content. Returns null when the page
 * can't be embedded faithfully (rotated page, encrypted or damaged file), in which
 * case callers fall back to the high-resolution raster template.
 */
export async function embedTemplatePdfPage(
  doc: PDFDocument,
  templatePdfDataUrl: string,
  colorMode: ColorMode = 'rgb'
): Promise<PDFEmbeddedPage | null> {
  try {
    const source = await PDFDocument.load(await dataUrlToBytes(templatePdfDataUrl));
    if (colorMode === 'cmyk') convertPureBlackToK(source, 0);
    const page = source.getPage(0);
    if (page.getRotation().angle % 360 !== 0) return null;
    // Use the CropBox (what PDF viewers and the on-screen preview show), not the MediaBox
    const crop = page.getCropBox();
    const [embedded] = await doc.embedPages(
      [page],
      [{ left: crop.x, bottom: crop.y, right: crop.x + crop.width, top: crop.y + crop.height }]
    );
    return embedded;
  } catch (err) {
    console.warn('Could not embed template PDF as vector; using raster template.', err);
    return null;
  }
}

export function hexToRgb(hex: string): [number, number, number] {
  let h = hex.replace('#', '').trim();
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Card background colour, matching what the canvas renderer paints. Null = transparent. */
export function cardBackgroundRgb(
  pageBg: PageBgType | undefined,
  pageBgColor: string | undefined
): [number, number, number] | null {
  switch (pageBg ?? 'white') {
    case 'white':
      return [255, 255, 255];
    case 'dark':
      return [15, 23, 42];
    case 'custom':
      return hexToRgb(pageBgColor || '#ffffff');
    default:
      return null;
  }
}

export function toPdfColor([r, g, b]: [number, number, number], mode: ColorMode = 'rgb') {
  if (mode === 'cmyk') {
    // Plain RGB -> CMYK with full black generation: black is K only, white is no ink.
    const rr = r / 255;
    const gg = g / 255;
    const bb = b / 255;
    const k = 1 - Math.max(rr, gg, bb);
    if (k >= 1) return cmyk(0, 0, 0, 1);
    return cmyk((1 - rr - k) / (1 - k), (1 - gg - k) / (1 - k), (1 - bb - k) / (1 - k), k);
  }
  return rgb(r / 255, g / 255, b / 255);
}

const convertedPages = new WeakSet<object>();

/**
 * Rewrites a source page's pure-black fills/strokes (`0 0 0 rg`, `0 g`, ...) to single-ink
 * K100 black (`0 0 0 1 k`) so print mode doesn't turn text and line art into RGB black.
 * Edits the page's content stream in place, once; call before embedding the page.
 */
export function convertPureBlackToK(doc: PDFDocument, pageIndex: number): void {
  const page = doc.getPage(pageIndex);
  if (convertedPages.has(page.node)) return;
  convertedPages.add(page.node);

  const contents = page.node.Contents();
  const streams: PDFStream[] = [];
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const st = contents.lookup(i, PDFStream);
      if (st) streams.push(st);
    }
  } else if (contents instanceof PDFStream) {
    streams.push(contents);
  }
  if (streams.length === 0) return;

  const decoder = new TextDecoder('latin1');
  const text = streams
    .map((st) => {
      const bytes =
        st instanceof PDFRawStream ? decodePDFRawStream(st).decode() : st.getContents();
      return decoder.decode(bytes);
    })
    .join('\n');

  const num0 = '0(?:\\.0+)?';
  const rgbBlack = new RegExp(`(^|\\s)${num0} ${num0} ${num0} (rg|RG)(?=\\s|$)`, 'g');
  const grayBlack = new RegExp(`(^|\\s)${num0} (g|G)(?=\\s|$)`, 'g');
  const out = text
    .replace(rgbBlack, (_m, pre, op) => `${pre}0 0 0 1 ${op === 'rg' ? 'k' : 'K'}`)
    .replace(grayBlack, (_m, pre, op) => `${pre}0 0 0 1 ${op === 'g' ? 'k' : 'K'}`);
  if (out === text) return;

  // latin1 round-trip is byte-exact
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
  const ref = doc.context.register(doc.context.flateStream(bytes));
  page.node.set(PDFName.of('Contents'), ref);
}

/** Draws one card (background, template, QR) onto a page, honouring the layer order. */
export function drawCard(page: PDFPage, spec: CardDrawSpec): void {
  const pageH = page.getHeight();
  // pdf-lib's origin is bottom-left; the app works top-left in inches
  const box = (x: number, y: number, w: number, h: number) => ({
    x: x * PT_PER_INCH,
    y: pageH - (y + h) * PT_PER_INCH,
    width: w * PT_PER_INCH,
    height: h * PT_PER_INCH,
  });
  const cardBox = box(spec.x, spec.y, spec.width, spec.height);

  if (spec.background) {
    page.drawRectangle({ ...cardBox, color: toPdfColor(spec.background, spec.colorMode) });
  }

  const drawTemplate = () => {
    if (!spec.template) return;
    if (spec.template.kind === 'vector') {
      page.drawPage(spec.template.page, cardBox);
    } else {
      page.drawImage(spec.template.image, cardBox);
    }
  };

  const drawQr = () => {
    if (!spec.qr) return;
    const q = spec.qr;
    const qrBox = box(spec.x + q.x, spec.y + q.y, q.width, q.height);
    if (q.layer.kind === 'image') {
      page.drawImage(q.layer.image, qrBox);
      return;
    }
    const { page: qrPage, backing, paddingIn } = q.layer;
    if (backing) page.drawRectangle({ ...qrBox, color: toPdfColor(backing, spec.colorMode) });
    // Fit inside the padded box, keeping the QR's aspect ratio, centred (same as raster)
    const pad = paddingIn * PT_PER_INCH;
    const availW = Math.max(0.01, qrBox.width - pad * 2);
    const availH = Math.max(0.01, qrBox.height - pad * 2);
    const scale = Math.min(availW / qrPage.width, availH / qrPage.height);
    const w = qrPage.width * scale;
    const h = qrPage.height * scale;
    page.drawPage(qrPage, {
      x: qrBox.x + pad + (availW - w) / 2,
      y: qrBox.y + pad + (availH - h) / 2,
      width: w,
      height: h,
    });
  };

  if (spec.templateInFront) {
    drawQr();
    drawTemplate();
  } else {
    drawTemplate();
    drawQr();
  }
}

export async function newPdf(): Promise<{ doc: PDFDocument; font: () => Promise<PDFFont> }> {
  const doc = await PDFDocument.create();
  doc.setProducer('QR Card Studio');
  doc.setCreator('QR Card Studio');
  let font: PDFFont | null = null;
  return {
    doc,
    font: async () => (font ??= await doc.embedFont(StandardFonts.Helvetica)),
  };
}

export async function pdfToBlob(doc: PDFDocument): Promise<Blob> {
  const bytes = await doc.save();
  return new Blob([bytes.slice().buffer as ArrayBuffer], { type: 'application/pdf' });
}
