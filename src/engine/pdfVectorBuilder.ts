import {
  PDFArray,
  PDFContentStream,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFObjectCopier,
  PDFOperator,
  PDFOperatorNames,
  PDFPage,
  PDFRef,
  BlendMode,
  ParseSpeeds,
  StandardFonts,
  breakTextIntoLines,
  concatTransformationMatrix,
  degrees,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  type PDFFont,
  type PDFImage,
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

/** Line pitch of exported text boxes, as a multiple of the font size. */
const TEXT_LINE_HEIGHT = 1.35;

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * One NaN or missing value (damaged or foreign `.quire` import) makes pdf-lib throw, which would
 * cost the user the whole export. Drops only the unusable points of such a stroke.
 */
function sanitizeStroke(stroke: VectorStroke): VectorStroke {
  const isValid = (p: { x: number; y: number }) =>
    Number.isFinite(p?.x) && Number.isFinite(p?.y);
  if (
    Array.isArray(stroke.points) &&
    typeof stroke.color === 'string' &&
    Number.isFinite(stroke.width) &&
    stroke.points.every(isValid)
  ) {
    return stroke;
  }
  return {
    ...stroke,
    color: typeof stroke.color === 'string' ? stroke.color : '#18181b',
    width: finiteOr(stroke.width, 2),
    points: Array.isArray(stroke.points) ? stroke.points.filter(isValid) : [],
  };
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
  const palette = PAPER_THEME_PALETTE[theme] ?? PAPER_THEME_PALETTE.light;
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

/** Longest canvas side and thus area (4096² px) that iOS Safari still rasterizes. */
const MAX_RASTER_SIDE_PX = 4096;

/**
 * EXIF orientation of a JPEG (1 = upright). Cameras store portrait photos sideways plus this tag;
 * browsers apply it, but a PDF viewer draws the embedded JPEG exactly as stored.
 */
export function readJpegOrientation(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (view.getUint16(0) !== 0xffd8) return 1;
    let pos = 2;
    while (view.getUint8(pos) === 0xff) {
      const marker = view.getUint8(pos + 1);
      if (marker === 0xff) {
        pos++; // Fill byte
        continue;
      }
      if (marker === 0xda || marker === 0xd9) return 1; // Pixel data: no metadata follows
      const length = view.getUint16(pos + 2);
      // APP1 starting with "Exif\0\0"
      if (marker === 0xe1 && view.getUint32(pos + 4) === 0x45786966) {
        const tiff = pos + 10;
        const little = view.getUint16(tiff) === 0x4949;
        const ifd = tiff + view.getUint32(tiff + 4, little);
        const count = view.getUint16(ifd, little);
        for (let i = 0; i < count; i++) {
          const entry = ifd + 2 + i * 12;
          if (view.getUint16(entry, little) !== 0x0112) continue;
          const value = view.getUint16(entry + 8, little);
          return value >= 1 && value <= 8 ? value : 1;
        }
        return 1;
      }
      pos += 2 + length;
    }
  } catch {
    // Truncated or malformed metadata: treat as upright
  }
  return 1;
}

/**
 * Normalizes cropped, WebP and EXIF-rotated images via OffscreenCanvas when available.
 */
async function prepareImageForPdf(
  bytes: Uint8Array,
  crop: { x: number; y: number; w: number; h: number }
): Promise<{ bytes: Uint8Array; isPng: boolean } | null> {
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50;
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const needsCrop = crop.x > 0.001 || crop.y > 0.001 || crop.w < 0.999 || crop.h < 0.999;

  const isRotatedPhoto = isJpg && readJpegOrientation(bytes) !== 1;

  if (!needsCrop && !isRotatedPhoto && (isPng || isJpg)) {
    return { bytes, isPng };
  }

  if (typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(new Blob([bytes as BlobPart]));
      const sx = Math.max(0, Math.round(crop.x * bmp.width));
      const sy = Math.max(0, Math.round(crop.y * bmp.height));
      const sw = Math.max(1, Math.min(bmp.width - sx, Math.round(crop.w * bmp.width)));
      const sh = Math.max(1, Math.min(bmp.height - sy, Math.round(crop.h * bmp.height)));
      // Camera originals can exceed the canvas limit; failing here would export them uncropped.
      const fit = Math.min(1, MAX_RASTER_SIDE_PX / Math.max(sw, sh));
      const outW = Math.max(1, Math.round(sw * fit));
      const outH = Math.max(1, Math.round(sh * fit));
      const canvas = new OffscreenCanvas(outW, outH);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, outW, outH);
        bmp.close();
        // An uncropped photo stays a JPEG: as PNG a camera original would grow the PDF tenfold
        const asJpeg = isRotatedPhoto && !needsCrop;
        const blob = await canvas.convertToBlob(
          asJpeg ? { type: 'image/jpeg', quality: 0.92 } : { type: 'image/png' }
        );
        // WebKit counts canvas memory against a small budget until GC runs; hand it back now.
        canvas.width = canvas.height = 0;
        return { bytes: new Uint8Array(await blob.arrayBuffer()), isPng: !asJpeg };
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
 * Wraps at `maxWidthPt` like the on-screen text box. Returns null if the canvas is unavailable.
 */
async function rasterizeFallbackTextLine(
  text: string,
  fontSize: number,
  colorHex: string,
  bold: boolean,
  italic: boolean,
  fontFamily: 'sans' | 'serif' | 'mono',
  maxWidthPt: number
): Promise<{ pngBytes: Uint8Array; widthPt: number; heightPt: number; rows: number } | null> {
  if (typeof OffscreenCanvas === 'undefined') return null;
  try {
    const family =
      fontFamily === 'serif'
        ? 'Georgia, serif'
        : fontFamily === 'mono'
        ? 'ui-monospace, Menlo, monospace'
        : 'sans-serif';
    const fontSpec = (scale: number) =>
      `${italic ? 'italic ' : ''}${bold ? '700 ' : '400 '}${fontSize * scale}px ${family}`;

    const measure = new OffscreenCanvas(16, 16);
    const mctx = measure.getContext('2d');
    if (!mctx) return null;
    mctx.font = fontSpec(3);
    const rows: string[] = [];
    let row = '';
    let rowWidth = 0;
    let maxRowWidth = 0;
    for (const ch of text) {
      const chWidth = mctx.measureText(ch).width / 3;
      if (row && rowWidth + chWidth > maxWidthPt) {
        // Break after the last space if there is one; CJK breaks anywhere.
        const cut = row.lastIndexOf(' ') + 1;
        const carry = cut > 0 ? row.slice(cut) : '';
        rows.push(cut > 0 ? row.slice(0, cut) : row);
        row = carry;
        rowWidth = carry ? mctx.measureText(carry).width / 3 : 0;
      }
      row += ch;
      rowWidth += chWidth;
      maxRowWidth = Math.max(maxRowWidth, rowWidth);
    }
    rows.push(row);

    const lineHeight = fontSize * TEXT_LINE_HEIGHT;
    const widthPt = maxRowWidth + 3;
    const heightPt = Math.max(4, fontSize * 1.45 + (rows.length - 1) * lineHeight);
    const scale = Math.min(3, MAX_RASTER_SIDE_PX / widthPt, MAX_RASTER_SIDE_PX / heightPt);

    const canvas = new OffscreenCanvas(
      Math.max(1, Math.floor(widthPt * scale)),
      Math.max(1, Math.floor(heightPt * scale))
    );
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.font = fontSpec(scale);
    ctx.fillStyle = colorHex;
    ctx.textBaseline = 'top';
    rows.forEach((r, i) => ctx.fillText(r, 2, 2 + i * lineHeight * scale));
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    // WebKit counts canvas memory against a small budget until GC runs; hand it back now.
    canvas.width = canvas.height = 0;
    return {
      pngBytes: new Uint8Array(await blob.arrayBuffer()),
      widthPt,
      heightPt,
      rows: rows.length,
    };
  } catch {
    return null;
  }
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
function drawKnockoutHighlighterGroup(
  outPdf: PDFDocument,
  targetPage: PDFPage,
  colorHex: string,
  strokes: VectorStroke[],
  pageWidth: number,
  pageHeight: number,
  opacity: number,
  blendMode: BlendMode
): void {
  const c = hexToRgb(colorHex);
  const color = `${c.r} ${c.g} ${c.b}`;
  // Built directly as a form XObject: a scratch PDFDocument per color would cost a full
  // document setup plus a second pass over every operator.
  const ops = ['q', `1 0 0 -1 0 ${pageHeight} cm`, `${color} rg`, `${color} RG`];

  for (const stroke of strokes) {
    const pts = stroke.points;
    if (pts.length === 0) continue;
    if (pts.length === 1) {
      appendFilledCircle(ops, pts[0].x, pts[0].y, stroke.width * 0.5);
      continue;
    }
    ops.push(`${stroke.width || 1} w`, `${n2(pts[0].x)} ${n2(pts[0].y)} m`);
    for (let i = 1; i < pts.length; i++) ops.push(`${n2(pts[i].x)} ${n2(pts[i].y)} l`);
    ops.push('S');
  }
  ops.push('Q');

  const { context } = outPdf;
  const form = context.flateStream(ops.join('\n'), {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, pageWidth, pageHeight],
    Resources: {},
    Group: { Type: 'Group', S: 'Transparency', I: true, K: true },
  });
  const formName = targetPage.node.newXObject('Highlighter', context.register(form));
  const gsName = targetPage.node.newExtGState(
    'GS',
    context.obj({ Type: 'ExtGState', ca: opacity, BM: blendMode })
  );
  pushIsolatedOps(targetPage, [`${gsName} gs`, `${formName} Do`]);
}

/**
 * PDFium (the viewer) opens damaged and owner-password PDFs that pdf-lib cannot. pdf-lib never
 * decrypts, so pages copied from an encrypted file would carry unreadable streams.
 */
async function loadSourcePdf(
  bytes: Uint8Array | undefined,
  outPdf: PDFDocument
): Promise<SourcePdf | null> {
  if (!bytes) return null;
  try {
    const doc = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      parseSpeed: ParseSpeeds.Fastest, // the default sleeps on a timer after every 100 objects
    });
    if (doc.isEncrypted) return null;
    return { pages: doc.getPages(), copier: PDFObjectCopier.for(doc.context, outPdf.context) };
  } catch {
    return null;
  }
}

interface SourcePdf {
  pages: PDFPage[];
  /** One copier per source: `copyPages()` makes a new one per call and re-copies shared objects. */
  copier: PDFObjectCopier;
}

/**
 * Copies one source page, sharing fonts/images/ICC profiles with the pages copied before it.
 * The parts pdf-lib mutates while drawing are cloned so pages never see each other's ink.
 */
function copySourcePage(src: SourcePdf, pageIndex: number, outPdf: PDFDocument): PDFPage {
  const ctx = outPdf.context;
  const node = src.copier.copy(src.pages[pageIndex].node);
  const contents = ctx.lookup(node.get(PDFName.of('Contents')));
  if (contents instanceof PDFArray) {
    node.set(PDFName.of('Contents'), contents.clone(ctx));
  }
  const resources = ctx.lookup(node.get(PDFName.of('Resources')));
  if (resources instanceof PDFDict) {
    const ownResources = resources.clone(ctx);
    for (const key of ['Font', 'XObject', 'ExtGState']) {
      const sub = ctx.lookup(resources.get(PDFName.of(key)));
      if (sub instanceof PDFDict) ownResources.set(PDFName.of(key), sub.clone(ctx));
    }
    node.set(PDFName.of('Resources'), ownResources);
  }
  // pdf-lib does this lazily on the first draw call, where a malformed page would abort the export.
  node.normalize();
  return PDFPage.of(node, ctx.register(node), outPdf);
}

interface DisplaySpace {
  width: number;
  height: number;
  matrix: [number, number, number, number, number, number];
}

/**
 * Annotations are stored relative to the page as PDFium displays it: cropped to CropBox ∩ MediaBox
 * and turned by /Rotate. Returns that size plus the matrix from it (origin bottom-left) to the
 * page's own user space.
 */
function getDisplaySpace(page: PDFPage): DisplaySpace {
  // PDF rectangles may list any two opposite corners.
  const norm = (r: { x: number; y: number; width: number; height: number }) => ({
    x: Math.min(r.x, r.x + r.width),
    y: Math.min(r.y, r.y + r.height),
    width: Math.abs(r.width),
    height: Math.abs(r.height),
  });
  const media = norm(page.getMediaBox());
  const crop = norm(page.getCropBox());
  let x0 = Math.max(media.x, crop.x);
  let y0 = Math.max(media.y, crop.y);
  let w = Math.min(media.x + media.width, crop.x + crop.width) - x0;
  let h = Math.min(media.y + media.height, crop.y + crop.height) - y0;
  if (!(w > 0 && h > 0)) {
    ({ x: x0, y: y0, width: w, height: h } = media);
  }
  // A zero-area page makes the highlighter group divide by zero; the caller substitutes a page.
  if (!(w > 0 && h > 0)) throw new Error('Source page has no area');
  const turns = (((Math.round(page.getRotation().angle / 90) % 4) + 4) % 4) as 0 | 1 | 2 | 3;
  if (turns === 1) return { width: h, height: w, matrix: [0, 1, -1, 0, x0 + w, y0] };
  if (turns === 2) return { width: w, height: h, matrix: [-1, 0, 0, -1, x0 + w, y0 + h] };
  if (turns === 3) return { width: h, height: w, matrix: [0, -1, 1, 0, x0, y0 + h] };
  return { width: w, height: h, matrix: [1, 0, 0, 1, x0, y0] };
}

/**
 * pdf-lib keeps every drawing operator of every page as live objects until `save()`: hundreds of
 * bytes per curve, i.e. gigabytes for a long handwritten note. Once a page is finished, replace
 * its operator list with the compressed bytes `save()` would have written.
 */
function compactPageContent(page: PDFPage, outPdf: PDFDocument): void {
  const ctx = outPdf.context;
  const contents = page.node.Contents();
  if (!(contents instanceof PDFArray)) return;
  for (const ref of contents.asArray()) {
    const stream = ctx.lookup(ref);
    if (ref instanceof PDFRef && stream instanceof PDFContentStream) {
      ctx.assign(ref, ctx.flateStream(stream.getUnencodedContents()));
    }
  }
  // The page object itself also caches the stream it was appending to.
  (page as unknown as { contentStream?: PDFContentStream }).contentStream = undefined;
}

export async function buildVectorPdfBytes(input: VectorPdfBuildInput): Promise<Uint8Array> {
  const { note, blobs, includeBackground, pageIndices, onProgress } = input;
  const outPdf = await PDFDocument.create();
  outPdf.registerFontkit(fontkit);
  outPdf.setTitle(note.title);
  outPdf.setCreator('Quire Web v1.0 (120 Hz Vector Ink Engine)');

  // Fetching and parsing the 750 KB font is wasted on notes the standard fonts can encode.
  let unicodeFont: PDFFont | null | undefined;
  let unicodeGlyphs = new Set<number>();
  const getUnicodeFont = async (): Promise<PDFFont | null> => {
    if (unicodeFont !== undefined) return unicodeFont;
    unicodeFont = null;
    try {
      const bytes = input.unicodeFontBytes ?? (await input.loadUnicodeFont?.());
      if (bytes && bytes.byteLength > 0) {
        unicodeFont = await outPdf.embedFont(bytes, { subset: true });
        unicodeGlyphs = new Set(unicodeFont.getCharacterSet());
      }
    } catch {
      // Fall back to rasterized text
    }
    return unicodeFont;
  };
  // fontkit never throws for a missing glyph, it silently encodes an empty box instead.
  const canUnicodeFontEncode = (text: string) =>
    Array.from(text).every((ch) => unicodeGlyphs.has(ch.codePointAt(0)!));

  const helvetica = await outPdf.embedFont(StandardFonts.Helvetica);
  const helveticaBold = await outPdf.embedFont(StandardFonts.HelveticaBold);
  const times = await outPdf.embedFont(StandardFonts.TimesRoman);
  const courier = await outPdf.embedFont(StandardFonts.Courier);

  // `null` marks a source PDF that is missing or that pdf-lib cannot read (corrupt / encrypted).
  const loadedSourcePdfs = new Map<string, SourcePdf | null>();
  const templateStreams = new Map<string, PDFRef>();
  // Same image and crop on several pages (duplicated pages, logos): decode and store it once.
  const embeddedImages = new Map<string, PDFImage>();
  const indices =
    pageIndices && pageIndices.length > 0
      ? pageIndices.filter((i) => i >= 0 && i < note.pages.length)
      : note.pages.map((_, i) => i);

  const lastStepBySource = new Map<string, number>();
  indices.forEach((pageIdx, step) => {
    const { source } = note.pages[pageIdx];
    if (source.kind === 'pdf') lastStepBySource.set(source.blobKey, step);
  });

  for (let step = 0; step < indices.length; step++) {
    const idx = indices[step];
    onProgress?.(
      Math.round(((step + 0.5) / Math.max(1, indices.length)) * 90),
      `Rendering page ${step + 1} of ${indices.length}…`
    );

    const rawDesc = note.pages[idx];
    const desc: PageDescriptor = {
      ...rawDesc,
      widthPt: rawDesc.widthPt > 0 ? finiteOr(rawDesc.widthPt, 612) : 612,
      heightPt: rawDesc.heightPt > 0 ? finiteOr(rawDesc.heightPt, 792) : 792,
    };
    let pdfPage: PDFPage;
    let displaySpace: DisplaySpace | null = null;

    if (desc.source.kind === 'pdf') {
      const { blobKey, pdfPageNumber, rotation } = desc.source;
      let src = loadedSourcePdfs.get(blobKey);
      if (src === undefined) {
        src = await loadSourcePdf(blobs[blobKey], outPdf);
        loadedSourcePdfs.set(blobKey, src);
      }
      let copied: PDFPage | null = null;
      let space: DisplaySpace | null = null;
      if (src) {
        try {
          copied = copySourcePage(src, pdfPageNumber - 1, outPdf);
          if (rotation) {
            copied.setRotation(degrees(copied.getRotation().angle + rotation));
          }
          space = getDisplaySpace(copied);
        } catch {
          copied = null;
        }
      }
      // Its last page is copied: free the parsed file instead of holding every source until save.
      if (lastStepBySource.get(blobKey) === step) loadedSourcePdfs.delete(blobKey);
      if (copied && space) {
        pdfPage = outPdf.addPage(copied);
        displaySpace = space;
      } else {
        // Keep the user's annotations exportable, and say on the page itself what is missing.
        pdfPage = outPdf.addPage([desc.widthPt, desc.heightPt]);
        pdfPage.drawText(`Original PDF page ${pdfPageNumber} could not be included in this export.`, {
          x: 24,
          y: Math.max(12, desc.heightPt - 24),
          size: 9,
          font: helvetica,
          color: rgb(0.6, 0.1, 0.1),
        });
      }
    } else {
      pdfPage = outPdf.addPage([desc.widthPt, desc.heightPt]);
      if (includeBackground) {
        drawPaperTemplatePdf(outPdf, pdfPage, desc, templateStreams);
      }
    }

    const pageWidth = displaySpace?.width ?? pdfPage.getWidth();
    const pageHeight = displaySpace?.height ?? pdfPage.getHeight();
    if (displaySpace) {
      pdfPage.pushOperators(pushGraphicsState(), concatTransformationMatrix(...displaySpace.matrix));
    }
    const paperTheme: PaperTheme = desc.source.kind === 'template' ? desc.source.theme : 'light';

    // 1. Embedded images (with crop & WebP normalization)
    const images = note.imagesByPage[desc.pageId] ?? [];
    for (const img of images) {
      const rawBytes = blobs[img.blobKey];
      if (!rawBytes) continue;
      try {
        const { x, y, w, h } = img.crop;
        const cacheKey = `${img.blobKey}|${x}|${y}|${w}|${h}`;
        let embedded = embeddedImages.get(cacheKey);
        if (!embedded) {
          const prepared = await prepareImageForPdf(rawBytes, img.crop);
          if (!prepared) continue;
          embedded = prepared.isPng
            ? await outPdf.embedPng(prepared.bytes)
            : await outPdf.embedJpg(prepared.bytes);
          // Compress now: pdf-lib otherwise holds the fully decoded pixels until save().
          await embedded.embed();
          embeddedImages.set(cacheKey, embedded);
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

    const strokes = (note.strokesByPage[desc.pageId] ?? []).map(sanitizeStroke);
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
      drawKnockoutHighlighterGroup(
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
      const fill = `${c.r} ${c.g} ${c.b} rg`;

      if (stroke.points.length === 1) {
        const ops = [fill];
        const r = Math.max(0.75, stroke.width * 0.45);
        appendFilledCircle(ops, stroke.points[0].x, pageHeight - stroke.points[0].y, r);
        pushIsolatedOps(pdfPage, ops);
        continue;
      }
      // Ink space is y-down, PDF space is y-up.
      const ops = [`1 0 0 -1 0 ${pageHeight} cm`, fill];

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
    for (const rawBox of textBoxes) {
      if (!rawBox.plainText?.trim()) continue;
      const box = {
        ...rawBox,
        x: finiteOr(rawBox.x, 24),
        y: finiteOr(rawBox.y, 24),
        width: finiteOr(rawBox.width, 240),
        fontSize: rawBox.fontSize > 0 ? finiteOr(rawBox.fontSize, 15) : 15,
        color: typeof rawBox.color === 'string' ? rawBox.color : '#18181b',
      };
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
      const lineHeight = box.fontSize * TEXT_LINE_HEIGHT;
      const maxWidth = Math.max(40, box.width - 12);
      const color = rgb(c.r, c.g, c.b);
      let rowIdx = 0; // Wrapped lines take several rows; the next line starts below all of them.

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const prefix =
          box.listMode === 'bullet'
            ? '• '
            : box.listMode === 'numbered'
            ? `${lineIdx + 1}. `
            : '';
        // Tabs and control characters have no glyph in any font
        // eslint-disable-next-line no-control-regex
        const cleanLine = lines[lineIdx].replace(/\t/g, '    ').replace(/[\x00-\x1f\x7f]/g, '');
        const fullLine = prefix + cleanLine;
        const yPos = pageHeight - box.y - box.fontSize - 4 - rowIdx * lineHeight;
        if (!fullLine) {
          rowIdx++;
          continue;
        }

        const drawWrapped = (text: string, font: PDFFont) => {
          pdfPage.drawText(text, {
            x: box.x + 6,
            y: yPos,
            size: box.fontSize,
            font,
            color,
            maxWidth,
            lineHeight,
          });
          rowIdx += Math.max(
            1,
            breakTextIntoLines(text, outPdf.defaultWordBreaks, maxWidth, (t) =>
              font.widthOfTextAtSize(t, box.fontSize)
            ).length
          );
        };

        const std = canFontEncode(stdFont, fullLine);
        const unicode = std ? null : await getUnicodeFont();
        if (std) {
          drawWrapped(fullLine, stdFont);
        } else if (unicode && canUnicodeFontEncode(fullLine)) {
          drawWrapped(fullLine, unicode);
        } else {
          // Rasterize CJK / emoji line crisply at 3x DPI — zero crash!
          const raster = await rasterizeFallbackTextLine(
            fullLine,
            box.fontSize,
            resolvedHex,
            box.bold,
            box.italic,
            box.fontFamily,
            maxWidth
          );
          if (raster) {
            const img = await outPdf.embedPng(raster.pngBytes);
            await img.embed();
            pdfPage.drawImage(img, {
              x: box.x + 6,
              y: yPos + box.fontSize * 1.25 - raster.heightPt,
              width: raster.widthPt,
              height: raster.heightPt,
            });
            rowIdx += raster.rows;
          } else {
            // No usable OffscreenCanvas: replace only the characters that cannot be encoded
            const safeText = Array.from(fullLine, (ch) =>
              (unicode ? canUnicodeFontEncode(ch) : canFontEncode(stdFont, ch)) ? ch : '?'
            ).join('');
            drawWrapped(safeText, unicode ?? stdFont);
          }
        }
      }
    }

    if (displaySpace) pdfPage.pushOperators(popGraphicsState());
    compactPageContent(pdfPage, outPdf);
  }

  onProgress?.(96, 'Finalizing PDF stream…');
  // The default yields to a timer every 50 objects, which only adds idle time here.
  const out = await outPdf.save({ objectsPerTick: Infinity });
  onProgress?.(100, 'Done');
  return out;
}
