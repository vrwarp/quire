import {
  PDFArray,
  PDFDocument,
  PDFName,
  PDFOperator,
  PDFOperatorNames,
  PDFPage,
  BlendMode,
  ParseSpeeds,
  StandardFonts,
  degrees,
  rgb,
  type PDFFont,
  type PDFImage,
  type PDFRef,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type { NoteDocument, PageDescriptor, PaperTemplate, PaperTheme, VectorStroke } from '../types';
import { buildStrokeOutline } from './inkMath';
import { resolveStrokeColor } from './canvasRenderer';
import { PAPER_THEME_PALETTE, getPaperTemplateGeometry } from './paperTemplate';

export interface VectorPdfBuildInput {
  note: NoteDocument;
  blobs: Record<string, Uint8Array>;
  includeBackground: boolean;
  pageIndices?: number[];
  unicodeFontBytes?: Uint8Array | null;
  /** Used instead of `unicodeFontBytes`, and only once a line needs the Unicode font. */
  loadUnicodeFont?: () => Promise<Uint8Array | null>;
  onProgress?: (pct: number, label: string) => void;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0');
  const num = parseInt(full, 16);
  return {
    r: ((num >> 16) & 255) / 255,
    g: ((num >> 8) & 255) / 255,
    b: (num & 255) / 255,
  };
}

// Two decimals for ink paths, four for tiny shapes. Rounding (not toFixed) also drops trailing zeros.
const n2 = (n: number): string => String(Math.round(n * 100) / 100);
const n4 = (n: number): string => String(Math.round(n * 10000) / 10000);

/**
 * Converts a polyline into smooth cubic-Bezier (`c`) path operators via Catmull-Rom tangents.
 */
function appendSmoothCubic(ops: string[], pts: Array<{ x: number; y: number }>): void {
  const last = pts.length - 1;
  if (last < 1) return;
  if (last === 1) {
    ops.push(`${n2(pts[1].x)} ${n2(pts[1].y)} l`);
    return;
  }
  for (let i = 0; i < last; i++) {
    const p0 = pts[i > 0 ? i - 1 : 0];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2 < last ? i + 2 : last];
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    ops.push(`${n2(c1x)} ${n2(c1y)} ${n2(c2x)} ${n2(c2y)} ${n2(p2.x)} ${n2(p2.y)} c`);
  }
}

const KAPPA = (4 * (Math.SQRT2 - 1)) / 3;

function appendFilledCircle(ops: string[], cx: number, cy: number, radius: number): void {
  const k = radius * KAPPA;
  const x0 = n4(cx - radius);
  const x1 = n4(cx + radius);
  const y0 = n4(cy - radius);
  const y1 = n4(cy + radius);
  const x = n4(cx);
  const y = n4(cy);
  ops.push(
    `${x0} ${y} m`,
    `${x0} ${n4(cy - k)} ${n4(cx - k)} ${y0} ${x} ${y0} c`,
    `${n4(cx + k)} ${y0} ${x1} ${n4(cy - k)} ${x1} ${y} c`,
    `${x1} ${n4(cy + k)} ${n4(cx + k)} ${y1} ${x} ${y1} c`,
    `${n4(cx - k)} ${y1} ${x0} ${n4(cy + k)} ${x0} ${y} c`,
    'f'
  );
}

/**
 * Appends ready-made content operators to a page, isolated in q/Q. Going through one string keeps
 * a dense page from allocating an operator plus six number objects for every ink point.
 */
function pushIsolatedOps(page: PDFPage, ops: string[]): void {
  page.pushOperators(
    PDFOperator.of(PDFOperatorNames.PopGraphicsState, [`q\n${ops.join('\n')}\n`])
  );
}

function buildPaperTemplateOps(
  template: PaperTemplate,
  theme: PaperTheme,
  w: number,
  h: number
): string {
  const palette = PAPER_THEME_PALETTE[theme];

  const bg = palette.bgRgb;
  const ops = ['q', `${bg.r} ${bg.g} ${bg.b} rg`, `0 0 ${w} ${h} re`, 'f'];

  if (template !== 'blank') {
    const geom = getPaperTemplateGeometry(template, w, h);
    const rule = palette.rulePdfRgb;
    const hLine = (y: string) => ops.push(`0 ${y} m`, `${w} ${y} l`, 'S');
    const vLine = (x: string) => ops.push(`${x} 0 m`, `${x} ${h} l`, 'S');
    ops.push(`${rule.r} ${rule.g} ${rule.b} RG`, `${rule.r} ${rule.g} ${rule.b} rg`);

    if (geom.kind === 'lined') {
      const margin = palette.marginPdfRgb;
      ops.push(`${geom.ruleStrokeWidthPt} w`);
      for (const yTop of geom.ruleYsPt) hLine(n4(h - yTop));
      ops.push(`${margin.r} ${margin.g} ${margin.b} RG`, `${geom.marginStrokeWidthPt} w`);
      vLine(n4(geom.marginXPt));
    } else if (geom.kind === 'grid') {
      ops.push(`${geom.strokeWidthPt} w`);
      for (const x of geom.verticalXsPt) vLine(n4(x));
      for (const yTop of geom.horizontalYsPt) hLine(n4(h - yTop));
    } else if (geom.kind === 'dotted') {
      for (const yTop of geom.ysPt) {
        for (const x of geom.xsPt) appendFilledCircle(ops, x, h - yTop, geom.radiusPt);
      }
    }
  }

  ops.push('Q');
  return ops.join('\n');
}

/**
 * Draws the paper background. Pages with the same paper and size share one content stream, so a
 * long dotted notebook does not carry thousands of dot paths per page.
 */
function drawPaperTemplatePdf(
  outPdf: PDFDocument,
  page: PDFPage,
  desc: PageDescriptor,
  streams: Map<string, PDFRef>
): void {
  if (desc.source.kind !== 'template') return;
  const { template, theme } = desc.source;
  const { widthPt: w, heightPt: h } = desc;
  const key = `${template}|${theme}|${w}|${h}`;
  let ref = streams.get(key);
  if (!ref) {
    ref = outPdf.context.register(
      outPdf.context.flateStream(buildPaperTemplateOps(template, theme, w, h))
    );
    streams.set(key, ref);
  }
  page.node.addContentStream(ref);
}

/**
 * Normalizes cropped or WebP images to PNG bytes via OffscreenCanvas when available.
 */
async function prepareImageForPdf(
  bytes: Uint8Array,
  crop: { x: number; y: number; w: number; h: number }
): Promise<{ bytes: Uint8Array; isPng: boolean } | null> {
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const needsCrop = crop.x > 0.001 || crop.y > 0.001 || crop.w < 0.999 || crop.h < 0.999;

  if (!needsCrop && (isPng || isJpg)) {
    return { bytes, isPng };
  }

  if (typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(new Blob([bytes as BlobPart]));
      const sx = Math.max(0, Math.round(crop.x * bmp.width));
      const sy = Math.max(0, Math.round(crop.y * bmp.height));
      const sw = Math.max(1, Math.min(bmp.width - sx, Math.round(crop.w * bmp.width)));
      const sh = Math.max(1, Math.min(bmp.height - sy, Math.round(crop.h * bmp.height)));
      const canvas = new OffscreenCanvas(sw, sh);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
        bmp.close();
        const blob = await canvas.convertToBlob({ type: 'image/png' });
        return { bytes: new Uint8Array(await blob.arrayBuffer()), isPng: true };
      }
      bmp.close();
    } catch {
      // Fallback below
    }
  }

  return isPng || isJpg ? { bytes, isPng } : null;
}

/**
 * Fallback 3x rasterizer for text lines containing glyphs absent from DejaVuSans (e.g., CJK / emoji).
 */
async function rasterizeFallbackTextLine(
  text: string,
  fontSize: number,
  colorHex: string,
  bold: boolean,
  italic: boolean,
  fontFamily: 'sans' | 'serif' | 'mono'
): Promise<{ pngBytes: Uint8Array; widthPt: number; heightPt: number } | null> {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const scale = 3;
  const family =
    fontFamily === 'serif'
      ? 'Georgia, serif'
      : fontFamily === 'mono'
      ? 'ui-monospace, Menlo, monospace'
      : 'sans-serif';
  const fontSpec = `${italic ? 'italic ' : ''}${bold ? '700 ' : '400 '}${fontSize * scale}px ${family}`;

  const measure = new OffscreenCanvas(16, 16);
  const mctx = measure.getContext('2d');
  if (!mctx) return null;
  mctx.font = fontSpec;
  const widthPx = Math.max(8, Math.ceil(mctx.measureText(text).width) + 8);
  const heightPx = Math.max(12, Math.ceil(fontSize * 1.45 * scale));

  const canvas = new OffscreenCanvas(widthPx, heightPx);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.font = fontSpec;
  ctx.fillStyle = colorHex;
  ctx.textBaseline = 'top';
  ctx.fillText(text, 2, 2);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return {
    pngBytes: new Uint8Array(await blob.arrayBuffer()),
    widthPt: widthPx / scale,
    heightPt: heightPx / scale,
  };
}

function canFontEncode(font: PDFFont, text: string): boolean {
  try {
    font.encodeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Draws a single-color group of Highlighter strokes inside an isolated PDF Knockout
 * Transparency Group (`/I true /K true`) composited with Multiply/Screen at constant opacity
 * so overlapping passes never darken in PDF viewers (TDD §7.4).
 */
async function drawKnockoutHighlighterGroup(
  outPdf: PDFDocument,
  targetPage: PDFPage,
  colorHex: string,
  strokes: VectorStroke[],
  pageWidth: number,
  pageHeight: number,
  opacity: number,
  blendMode: BlendMode
): Promise<void> {
  const scratchDoc = await PDFDocument.create();
  const scratchPage = scratchDoc.addPage([pageWidth, pageHeight]);
  const c = hexToRgb(colorHex);
  const pdfColor = rgb(c.r, c.g, c.b);

  for (const stroke of strokes) {
    if (stroke.points.length === 0) continue;
    if (stroke.points.length === 1) {
      scratchPage.drawCircle({
        x: stroke.points[0].x,
        y: pageHeight - stroke.points[0].y,
        size: stroke.width * 0.5,
        color: pdfColor,
      });
      continue;
    }
    const pathParts = [`M ${stroke.points[0].x.toFixed(2)} ${stroke.points[0].y.toFixed(2)}`];
    for (let i = 1; i < stroke.points.length; i++) {
      pathParts.push(`L ${stroke.points[i].x.toFixed(2)} ${stroke.points[i].y.toFixed(2)}`);
    }
    scratchPage.drawSvgPath(pathParts.join(' '), {
      x: 0,
      y: pageHeight,
      borderColor: pdfColor,
      borderWidth: stroke.width,
    });
  }

  const [embedded] = await outPdf.embedPages([scratchPage]);
  await embedded.embed();
  const xObjStream = outPdf.context.lookup(embedded.ref) as { dict?: { set: (k: PDFName, v: unknown) => void } } | undefined;
  if (xObjStream?.dict) {
    const groupDict = outPdf.context.obj({
      Type: PDFName.of('Group'),
      S: PDFName.of('Transparency'),
      I: true,
      K: true,
    });
    xObjStream.dict.set(PDFName.of('Group'), groupDict);
  }

  targetPage.drawPage(embedded, {
    x: 0,
    y: 0,
    width: pageWidth,
    height: pageHeight,
    opacity,
    blendMode,
  });
}

/**
 * Copies every needed page of one source PDF in a single pass. pdf-lib de-duplicates
 * shared objects (fonts, images, link targets) only within one `copyPages` call.
 */
async function copySourcePages(
  outPdf: PDFDocument,
  srcDoc: PDFDocument,
  pageNumbers: number[]
): Promise<PDFPage[]> {
  const copied = await outPdf.copyPages(
    srcDoc,
    pageNumbers.map((n) => n - 1)
  );
  for (const page of copied) {
    // Ink is appended to Contents, so pages must never share one array instance.
    const contents = page.node.Contents();
    if (contents instanceof PDFArray) {
      page.node.set(PDFName.of('Contents'), contents.clone(outPdf.context));
    }
  }
  return copied;
}

export async function buildVectorPdfBytes(input: VectorPdfBuildInput): Promise<Uint8Array> {
  const { note, blobs, includeBackground, pageIndices, onProgress } = input;
  const outPdf = await PDFDocument.create();
  outPdf.registerFontkit(fontkit);
  outPdf.setTitle(note.title);
  outPdf.setCreator('Quire Web v1.0 (120 Hz Vector Ink Engine)');

  // Fetching and parsing the 750 KB font is wasted on notes the standard fonts can encode.
  let unicodeFont: PDFFont | null | undefined;
  const getUnicodeFont = async (): Promise<PDFFont | null> => {
    if (unicodeFont !== undefined) return unicodeFont;
    unicodeFont = null;
    try {
      const bytes = input.unicodeFontBytes ?? (await input.loadUnicodeFont?.());
      if (bytes && bytes.byteLength > 0) {
        unicodeFont = await outPdf.embedFont(bytes, { subset: true });
      }
    } catch {
      // Fall back to rasterized text
    }
    return unicodeFont;
  };

  const helvetica = await outPdf.embedFont(StandardFonts.Helvetica);
  const helveticaBold = await outPdf.embedFont(StandardFonts.HelveticaBold);
  const times = await outPdf.embedFont(StandardFonts.TimesRoman);
  const courier = await outPdf.embedFont(StandardFonts.Courier);

  const templateStreams = new Map<string, PDFRef>();
  // Same image and crop on several pages (duplicated pages, logos): decode and store it once.
  const embeddedImages = new Map<string, PDFImage>();
  // Remaining copied pages per source blob, in export order (null = blob missing).
  const copiedSourcePages = new Map<string, { pageCount: number; queue: PDFPage[] } | null>();
  const indices =
    pageIndices && pageIndices.length > 0
      ? pageIndices.filter((i) => i >= 0 && i < note.pages.length)
      : note.pages.map((_, i) => i);

  for (let step = 0; step < indices.length; step++) {
    const idx = indices[step];
    onProgress?.(
      Math.round(((step + 0.5) / Math.max(1, indices.length)) * 90),
      `Rendering page ${step + 1} of ${indices.length}…`
    );

    const desc = note.pages[idx];
    let pdfPage: PDFPage;

    if (desc.source.kind === 'pdf') {
      const { blobKey, pdfPageNumber } = desc.source;
      let source = copiedSourcePages.get(blobKey);
      if (source === undefined) {
        const bytes = blobs[blobKey];
        source = null;
        if (bytes) {
          // ParseSpeeds.Slow (the default) sleeps on a timer after every 100 objects.
          const srcDoc = await PDFDocument.load(bytes, {
            ignoreEncryption: true,
            parseSpeed: ParseSpeeds.Fastest,
          });
          const pageCount = srcDoc.getPageCount();
          const wanted: number[] = [];
          for (const i of indices.slice(step)) {
            const src = note.pages[i].source;
            if (src.kind === 'pdf' && src.blobKey === blobKey && src.pdfPageNumber <= pageCount) {
              wanted.push(src.pdfPageNumber);
            }
          }
          source = {
            pageCount,
            queue: wanted.length > 0 ? await copySourcePages(outPdf, srcDoc, wanted) : [],
          };
        }
        copiedSourcePages.set(blobKey, source);
      }
      const copied =
        source && pdfPageNumber <= source.pageCount ? source.queue.shift() : undefined;
      if (copied) {
        if (desc.source.rotation) {
          copied.setRotation(degrees(desc.source.rotation));
        }
        pdfPage = outPdf.addPage(copied);
      } else {
        pdfPage = outPdf.addPage([desc.widthPt, desc.heightPt]);
      }
    } else {
      pdfPage = outPdf.addPage([desc.widthPt, desc.heightPt]);
      if (includeBackground) {
        drawPaperTemplatePdf(outPdf, pdfPage, desc, templateStreams);
      }
    }

    const pageWidth = pdfPage.getWidth();
    const pageHeight = pdfPage.getHeight();
    const paperTheme: PaperTheme = desc.source.kind === 'template' ? desc.source.theme : 'light';

    // 1. Embedded images (with crop & WebP normalization)
    const images = note.imagesByPage[desc.pageId] ?? [];
    for (const img of images) {
      const rawBytes = blobs[img.blobKey];
      if (!rawBytes) continue;
      try {
        const { x, y, w, h } = img.crop;
        const imageKey = `${img.blobKey}|${x}|${y}|${w}|${h}`;
        let embedded = embeddedImages.get(imageKey);
        if (!embedded) {
          const prepared = await prepareImageForPdf(rawBytes, img.crop);
          if (!prepared) continue;
          embedded = prepared.isPng
            ? await outPdf.embedPng(prepared.bytes)
            : await outPdf.embedJpg(prepared.bytes);
          embeddedImages.set(imageKey, embedded);
        }
        pdfPage.drawImage(embedded, {
          x: img.x,
          y: pageHeight - img.y - img.height,
          width: img.width,
          height: img.height,
          rotate: img.rotation ? degrees(-img.rotation) : undefined,
        });
      } catch {
        // Ignore unsupported image codec
      }
    }

    const strokes = note.strokesByPage[desc.pageId] ?? [];
    const hlOpacity = paperTheme === 'dark' ? 0.28 : 0.34;
    const hlBlend = paperTheme === 'dark' ? BlendMode.Screen : BlendMode.Multiply;

    // 2. Non-Darkening Highlighter groups (Knockout Transparency Group per color)
    const hlByColor = new Map<string, VectorStroke[]>();
    for (const stroke of strokes) {
      if (stroke.tool !== 'highlighter' || stroke.points.length === 0) continue;
      const group = hlByColor.get(stroke.color) ?? [];
      group.push(stroke);
      hlByColor.set(stroke.color, group);
    }
    for (const [colorHex, group] of hlByColor.entries()) {
      await drawKnockoutHighlighterGroup(
        outPdf,
        pdfPage,
        colorHex,
        group,
        pageWidth,
        pageHeight,
        hlOpacity,
        hlBlend
      );
    }

    // 3. True Cubic-Bézier Vector Pen Strokes
    for (const stroke of strokes) {
      if (stroke.tool !== 'pen' || stroke.points.length === 0) continue;
      const resolved = resolveStrokeColor(stroke.color, paperTheme, 'pen');
      const c = hexToRgb(resolved);
      // Ink space is y-down, PDF space is y-up.
      const ops = [`1 0 0 -1 0 ${pageHeight} cm`, `${c.r} ${c.g} ${c.b} rg`];

      if (stroke.points.length === 1) {
        const r = Math.max(0.75, stroke.width * 0.45);
        appendFilledCircle(ops, stroke.points[0].x, stroke.points[0].y, r);
        pushIsolatedOps(pdfPage, ops);
        continue;
      }

      const { left, right } = buildStrokeOutline(stroke.points, stroke.width, false);
      if (left.length === 0) continue;

      const startR = Math.max(
        0.5,
        Math.hypot(left[0].x - right[0].x, left[0].y - right[0].y) * 0.5
      );
      const endIdx = left.length - 1;
      const endR = Math.max(
        0.5,
        Math.hypot(left[endIdx].x - right[endIdx].x, left[endIdx].y - right[endIdx].y) * 0.5
      );

      ops.push(`${n2(left[0].x)} ${n2(left[0].y)} m`);
      appendSmoothCubic(ops, left);
      right.reverse();
      ops.push(`${n2(right[0].x)} ${n2(right[0].y)} l`);
      appendSmoothCubic(ops, right);
      ops.push('h', 'f');

      const firstPt = stroke.points[0];
      const lastPt = stroke.points[stroke.points.length - 1];
      appendFilledCircle(ops, firstPt.x, firstPt.y, startR);
      appendFilledCircle(ops, lastPt.x, lastPt.y, endR);
      pushIsolatedOps(pdfPage, ops);
    }

    // 4. Typed text boxes (Unicode font + automatic 3x PNG fallback for CJK/emoji)
    const textBoxes = note.textBoxesByPage[desc.pageId] ?? [];
    for (const box of textBoxes) {
      if (!box.plainText.trim()) continue;
      const stdFont =
        box.fontFamily === 'serif'
          ? times
          : box.fontFamily === 'mono'
          ? courier
          : box.bold
          ? helveticaBold
          : helvetica;
      const resolvedHex = resolveStrokeColor(box.color, paperTheme, 'pen');
      const c = hexToRgb(resolvedHex);
      const lines = box.plainText.split('\n');
      const lineHeight = box.fontSize * 1.35;

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const prefix =
          box.listMode === 'bullet'
            ? '• '
            : box.listMode === 'numbered'
            ? `${lineIdx + 1}. `
            : '';
        const fullLine = prefix + lines[lineIdx];
        if (!fullLine) continue;

        const yPos = pageHeight - box.y - box.fontSize - 4 - lineIdx * lineHeight;
        let chosenFont: PDFFont | null = null;
        if (canFontEncode(stdFont, fullLine)) {
          chosenFont = stdFont;
        } else {
          const unicode = await getUnicodeFont();
          if (unicode && canFontEncode(unicode, fullLine)) chosenFont = unicode;
        }

        if (chosenFont) {
          pdfPage.drawText(fullLine, {
            x: box.x + 6,
            y: yPos,
            size: box.fontSize,
            font: chosenFont,
            color: rgb(c.r, c.g, c.b),
            maxWidth: Math.max(40, box.width - 12),
          });
        } else {
          // Rasterize CJK / emoji line crisply at 3x DPI — zero crash!
          const raster = await rasterizeFallbackTextLine(
            fullLine,
            box.fontSize,
            resolvedHex,
            box.bold,
            box.italic,
            box.fontFamily
          );
          if (raster) {
            const img = await outPdf.embedPng(raster.pngBytes);
            pdfPage.drawImage(img, {
              x: box.x + 6,
              y: yPos - box.fontSize * 0.2,
              width: Math.min(Math.max(40, box.width - 12), raster.widthPt),
              height: raster.heightPt,
            });
          } else {
            // Headless Node fallback without OffscreenCanvas: strip unencodable chars safely
            const safeAscii = fullLine.replace(/[^\x20-\x7E]/g, '?');
            pdfPage.drawText(safeAscii, {
              x: box.x + 6,
              y: yPos,
              size: box.fontSize,
              font: stdFont,
              color: rgb(c.r, c.g, c.b),
              maxWidth: Math.max(40, box.width - 12),
            });
          }
        }
      }
    }
  }

  onProgress?.(96, 'Finalizing PDF stream…');
  // The default yields to a timer every 50 objects, which only adds idle time here.
  const out = await outPdf.save({ objectsPerTick: Infinity });
  onProgress?.(100, 'Done');
  return out;
}
