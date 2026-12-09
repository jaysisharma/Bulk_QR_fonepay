import {
  SHEET_COLS,
  SHEET_ROWS,
  SHEET_CELL_WIDTH_INCH,
  SHEET_CELL_HEIGHT_INCH,
  DEFAULT_CUT_LINE_THICKNESS_PT,
  type BulkQrItem,
  type SavedLayoutState,
  type TemplateInfo,
  type UploadedQrInfo,
} from '../types';
import {
  buildQrLayer,
  buildTemplateLayer,
  renderCompositeCanvas,
  triggerBlobDownload,
} from './exportUtils';
import {
  PT_PER_INCH,
  canUseVectorQr,
  cardBackgroundRgb,
  drawCard,
  newPdf,
  pdfToBlob,
  toPdfColor,
  type ColorMode,
  type CardDrawSpec,
  type QrLayer,
  type QrVectorSource,
  type SourcePdfCache,
} from './pdfExport';

export interface BulkExportOptions {
  layout: SavedLayoutState;
  template: TemplateInfo;
  bulkQrs: BulkQrItem[];
  showCutGuides: boolean;
  /** Cut line stroke width in points (1pt = 1/72 inch) */
  cutLineThicknessPt?: number;
  showSlotNumbers: boolean;
  fillStrategy: 'blank' | 'repeat';
  activeSheetIndex?: number;
  exportAllSheets?: boolean;
  customQr?: UploadedQrInfo | null;
  dpi?: number;
  colorMode?: ColorMode;
  onProgress?: (msg: string, percent: number) => void;
  sheetWidthInch?: number;
  sheetHeightInch?: number;
  sheetCols?: number;
  sheetRows?: number;
  cardWidthInch?: number;
  cardHeightInch?: number;
}

/**
 * Returns the effective active QR image URL for a bulk QR item given the layout settings
 */
export function getActiveQrUrlForBulkItem(
  item: BulkQrItem | null | undefined,
  layout: SavedLayoutState
): string | null {
  if (!item) return null;
  if (layout.bgType === 'transparent') {
    return item.transparentUrl;
  }
  if (layout.bgType === 'black' && layout.invertOnBlack) {
    return item.invertedUrl;
  }
  return layout.autoTrimMargins ? item.trimmedUrl : item.rawUrl;
}

/**
 * The original-PDF source for a bulk QR, when it can be exported as vectors with the
 * current layout (see canUseVectorQr). Trimming follows the layout's trim setting.
 */
export function getActiveQrVectorForBulkItem(
  item: BulkQrItem | null | undefined,
  layout: SavedLayoutState
): QrVectorSource | null {
  if (!item?.sourcePdfUrl) return null;
  if (!canUseVectorQr(layout.bgType, layout.invertOnBlack)) return null;
  return {
    pdfUrl: item.sourcePdfUrl,
    pageIndex: item.sourcePdfPage ?? 0,
    trimFromRasterUrl: layout.autoTrimMargins ? item.rawUrl : null,
    trimFrac: layout.autoTrimMargins ? item.trimFrac ?? null : null,
    whiteThreshold: layout.whiteThreshold,
  };
}

/**
 * Whether a slot gets a card (template) at all. Slots left empty by "Leave Blank"
 * stay blank; an empty sheet (no QRs loaded) still previews the template everywhere.
 */
export function slotHasCard(
  qrItem: BulkQrItem | null,
  bulkQrs: BulkQrItem[],
  customQr?: UploadedQrInfo | null
): boolean {
  if (qrItem) return true;
  return bulkQrs.length === 0 && !customQr;
}

/**
 * Resolves which BulkQrItem goes into a given slot index
 */
export function getQrItemForSlot(
  slotIndex: number,
  bulkQrs: BulkQrItem[],
  fillStrategy: 'blank' | 'repeat',
  customQr?: UploadedQrInfo | null
): BulkQrItem | null {
  if (bulkQrs.length > 0) {
    if (slotIndex < bulkQrs.length) {
      return bulkQrs[slotIndex];
    }
    if (fillStrategy === 'repeat') {
      return bulkQrs[slotIndex % bulkQrs.length];
    }
    return null;
  }
  if (customQr) {
    return {
      id: 'custom_single_qr',
      name: customQr.name,
      rawUrl: customQr.rawOriginalUrl,
      trimmedUrl: customQr.trimmedOriginalUrl,
      transparentUrl: customQr.transparentUrl,
      invertedUrl: customQr.invertedUrl,
      sourcePdfUrl: customQr.sourcePdfUrl,
      sourcePdfPage: 0,
    };
  }
  return null;
}

/**
 * Export the 46.2" × 80.4444" Bulk Sheet as a Print-Ready PDF
 * Uses cell-by-cell rendering to avoid huge single-canvas memory overhead.
 */
export async function exportBulkSheetAsPdf(
  options: BulkExportOptions,
  filename = 'bulk-132-qr-sheet.pdf'
): Promise<Blob> {
  const {
    layout,
    template,
    bulkQrs,
    showCutGuides,
    cutLineThicknessPt = DEFAULT_CUT_LINE_THICKNESS_PT,
    showSlotNumbers,
    fillStrategy,
    activeSheetIndex = 0,
    exportAllSheets = false,
    customQr,
    dpi: exportDpi = 450,
    colorMode = 'rgb',
    onProgress,
  } = options;

  const cols = options.sheetCols || SHEET_COLS;
  const rows = options.sheetRows || SHEET_ROWS;
  const totalSlotsPerSheet = cols * rows;

  const cardW = options.cardWidthInch || layout.cardWidth || SHEET_CELL_WIDTH_INCH;
  const cardH = options.cardHeightInch || layout.cardHeight || SHEET_CELL_HEIGHT_INCH;

  const sheetW = options.sheetWidthInch || Number((cols * cardW).toFixed(4));
  const sheetH = options.sheetHeightInch || Number((rows * cardH).toFixed(4));

  const cellW = Number((sheetW / cols).toFixed(4));
  const cellH = Number((sheetH / rows).toFixed(4));

  const totalSheets = Math.max(1, Math.ceil(bulkQrs.length / totalSlotsPerSheet));
  const sheetIndicesToExport = exportAllSheets
    ? Array.from({ length: totalSheets }, (_, i) => i)
    : [activeSheetIndex];

  const { doc, font } = await newPdf();
  const sheetWPt = sheetW * PT_PER_INCH;
  const sheetHPt = sheetH * PT_PER_INCH;

  // Layered export: the template is embedded ONCE (as the original vector PDF page when
  // available, otherwise a lossless high-res image) and reused in every slot; each QR is
  // its own lossless PNG on top. Sharp output, no JPEG artifacts, and a small file.
  if (onProgress) onProgress('Preparing template...', 1);
  const templateLayer = await buildTemplateLayer(
    doc,
    {
      templateUrl: template.url,
      templatePdfUrl: template.sourcePdfUrl,
      showTemplateImage: layout.showTemplateImage,
      colorMode,
    },
    exportDpi,
    cellW,
    cellH
  );

  const qrBox = {
    x: layout.qrX * (cellW / cardW),
    y: layout.qrY * (cellH / cardH),
    w: layout.qrWidth * (cellW / cardW),
    h: layout.qrHeight * (cellH / cardH),
  };
  const embeddedQrs = new Map<string, QrLayer>();
  const sourcePdfCache: SourcePdfCache = new Map();
  const cardBg = cardBackgroundRgb(layout.pageBg, layout.pageBgColor);

  const sheetBg: [number, number, number] = layout.pageBg === 'dark' ? [15, 23, 42] : [255, 255, 255];
  const cutColor = toPdfColor([60, 64, 75], colorMode);
  const dash = [0.1 * PT_PER_INCH, 0.05 * PT_PER_INCH];

  for (let sIdx = 0; sIdx < sheetIndicesToExport.length; sIdx++) {
    const sheetNum = sheetIndicesToExport[sIdx];
    const page = doc.addPage([sheetWPt, sheetHPt]);
    page.drawRectangle({ x: 0, y: 0, width: sheetWPt, height: sheetHPt, color: toPdfColor(sheetBg, colorMode) });

    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const slotInSheet = row * cols + col;
        const globalSlotIndex = sheetNum * totalSlotsPerSheet + slotInSheet;
        const qrItem = getQrItemForSlot(globalSlotIndex, bulkQrs, fillStrategy, customQr);
        const cellX = col * cellW;
        const cellY = row * cellH;

        const activeQrUrl = qrItem ? getActiveQrUrlForBulkItem(qrItem, layout) : null;
        const drawsTemplate = !!templateLayer && slotHasCard(qrItem, bulkQrs, customQr);

        if (activeQrUrl || drawsTemplate) {
          let qr: CardDrawSpec['qr'] = null;
          if (activeQrUrl && qrItem) {
            let layer = embeddedQrs.get(qrItem.id);
            if (!layer) {
              layer = await buildQrLayer(
                doc,
                {
                  templateUrl: null,
                  activeQrImageUrl: activeQrUrl,
                  activeQrPdf: getActiveQrVectorForBulkItem(qrItem, layout),
                  qrX: 0,
                  qrY: 0,
                  qrWidth: qrBox.w,
                  qrHeight: qrBox.h,
                  bgType: layout.bgType,
                  qrColor: layout.qrColor,
                  innerPaddingPx: layout.innerPaddingPx,
                  colorMode,
                },
                exportDpi,
                sourcePdfCache
              );
              embeddedQrs.set(qrItem.id, layer);
            }
            qr = { layer, x: qrBox.x, y: qrBox.y, width: qrBox.w, height: qrBox.h };
          }

          drawCard(page, {
            x: cellX,
            y: cellY,
            width: cellW,
            height: cellH,
            background: cardBg,
            template: drawsTemplate ? templateLayer : null,
            templateInFront: layout.templateLayer === 'front',
            qr,
            colorMode,
          });

          if (showSlotNumbers) {
            page.drawText(`#${globalSlotIndex + 1}`, {
              x: (cellX + 0.1) * PT_PER_INCH,
              y: sheetHPt - (cellY + 0.18) * PT_PER_INCH,
              size: 8,
              font: await font(),
              color: toPdfColor([140, 140, 140], colorMode),
            });
          }
        }

        const currentCount = sIdx * totalSlotsPerSheet + slotInSheet + 1;
        const totalItems = sheetIndicesToExport.length * totalSlotsPerSheet;
        if (onProgress) {
          onProgress(
            `Rendering Card ${currentCount} of ${totalItems}...`,
            Math.round((currentCount / totalItems) * 100)
          );
        }
      }
    }

    // Cutting / guillotine guide lines (vector)
    if (showCutGuides) {
      const thickness = cutLineThicknessPt;
      for (let c = 1; c < cols; c++) {
        const x = c * cellW * PT_PER_INCH;
        page.drawLine({ start: { x, y: 0 }, end: { x, y: sheetHPt }, thickness, color: cutColor, dashArray: dash });
      }
      for (let r = 1; r < rows; r++) {
        const y = sheetHPt - r * cellH * PT_PER_INCH;
        page.drawLine({ start: { x: 0, y }, end: { x: sheetWPt, y }, thickness, color: cutColor, dashArray: dash });
      }
      page.drawRectangle({
        x: 0,
        y: 0,
        width: sheetWPt,
        height: sheetHPt,
        borderWidth: thickness,
        borderColor: cutColor,
        borderDashArray: dash,
      });
    }
  }

  if (onProgress) onProgress('Compiling PDF file...', 98);
  const blob = await pdfToBlob(doc);
  if (filename) {
    triggerBlobDownload(blob, filename);
  }
  return blob;
}

/**
 * Render a complete high-res canvas of the 46.2" × 80.4444" bulk sheet for PNG export
 */
export async function exportBulkSheetAsPng(
  options: BulkExportOptions,
  filename?: string,
  dpi = 100
): Promise<Blob> {
  const {
    layout,
    template,
    bulkQrs,
    showCutGuides,
    cutLineThicknessPt = DEFAULT_CUT_LINE_THICKNESS_PT,
    showSlotNumbers,
    fillStrategy,
    activeSheetIndex = 0,
    customQr,
    onProgress,
  } = options;

  const cols = options.sheetCols || SHEET_COLS;
  const rows = options.sheetRows || SHEET_ROWS;
  const totalSlotsPerSheet = cols * rows;

  const cardW = options.cardWidthInch || layout.cardWidth || SHEET_CELL_WIDTH_INCH;
  const cardH = options.cardHeightInch || layout.cardHeight || SHEET_CELL_HEIGHT_INCH;

  const sheetW = options.sheetWidthInch || Number((cols * cardW).toFixed(4));
  const sheetH = options.sheetHeightInch || Number((rows * cardH).toFixed(4));

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sheetW * dpi);
  canvas.height = Math.round(sheetH * dpi);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D Canvas context unavailable');

  // Fill page background
  ctx.fillStyle = layout.pageBg === 'white' ? '#ffffff' : layout.pageBg === 'dark' ? '#0f172a' : '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const cellWidthPx = canvas.width / cols;
  const cellHeightPx = canvas.height / rows;

  const cellWidthInch = Number((sheetW / cols).toFixed(4));
  const cellHeightInch = Number((sheetH / rows).toFixed(4));

  const renderedCardCache = new Map<string, HTMLCanvasElement>();

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const slotInSheet = row * cols + col;
      const globalSlotIndex = activeSheetIndex * totalSlotsPerSheet + slotInSheet;
      const qrItem = getQrItemForSlot(globalSlotIndex, bulkQrs, fillStrategy, customQr);
      const cellX = col * cellWidthPx;
      const cellY = row * cellHeightPx;

      const activeQrUrl = qrItem ? getActiveQrUrlForBulkItem(qrItem, layout) : null;
      const hasCardToRender =
        activeQrUrl ||
        (template.url && layout.showTemplateImage !== false && slotHasCard(qrItem, bulkQrs, customQr));

      if (hasCardToRender) {
        const cacheKey = activeQrUrl && qrItem ? qrItem.id : '__empty_template_card__';
        let cellCanvas = renderedCardCache.get(cacheKey);

        if (!cellCanvas) {
          cellCanvas = await renderCompositeCanvas({
            dpi: 150,
            templateUrl: template.url,
            activeQrImageUrl: activeQrUrl,
            qrX: layout.qrX * (cellWidthInch / cardW),
            qrY: layout.qrY * (cellHeightInch / cardH),
            qrWidth: layout.qrWidth * (cellWidthInch / cardW),
            qrHeight: layout.qrHeight * (cellHeightInch / cardH),
            bgType: layout.bgType,
            qrColor: layout.qrColor,
            innerPaddingPx: layout.innerPaddingPx,
            pageBg: layout.pageBg,
            pageBgColor: layout.pageBgColor,
            showTemplateImage: layout.showTemplateImage,
            templateLayer: layout.templateLayer,
            cardWidth: cellWidthInch,
            cardHeight: cellHeightInch,
          });
          renderedCardCache.set(cacheKey, cellCanvas);
        }

        ctx.drawImage(cellCanvas, cellX, cellY, cellWidthPx, cellHeightPx);

        if (showSlotNumbers) {
          ctx.fillStyle = 'rgba(100, 116, 139, 0.8)';
          ctx.font = '10px monospace';
          ctx.fillText(`#${globalSlotIndex + 1}`, cellX + 6, cellY + 14);
        }
      }

      if (onProgress) {
        onProgress(
          `Rendering slot ${slotInSheet + 1} of ${totalSlotsPerSheet}...`,
          Math.round(((slotInSheet + 1) / totalSlotsPerSheet) * 100)
        );
      }
    }
  }

  // Draw Cut Guides
  if (showCutGuides) {
    ctx.strokeStyle = 'rgba(51, 65, 85, 0.85)';
    ctx.lineWidth = Math.max(1, (cutLineThicknessPt / 72) * dpi);
    ctx.setLineDash([Math.round(dpi / 12), Math.round(dpi / 24)]);

    for (let c = 1; c < cols; c++) {
      ctx.beginPath();
      ctx.moveTo(c * cellWidthPx, 0);
      ctx.lineTo(c * cellWidthPx, canvas.height);
      ctx.stroke();
    }
    for (let r = 1; r < rows; r++) {
      ctx.beginPath();
      ctx.moveTo(0, r * cellHeightPx);
      ctx.lineTo(canvas.width, r * cellHeightPx);
      ctx.stroke();
    }

    // Outer sheet border
    ctx.strokeRect(0, 0, canvas.width, canvas.height);
    ctx.setLineDash([]);
  }

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Failed to create PNG blob.'));
        return;
      }
      if (filename) {
        triggerBlobDownload(blob, filename);
      }
      resolve(blob);
    }, 'image/png');
  });
}
