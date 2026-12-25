import { memo } from './memo';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  BBox,
  ImageItem,
  PageDescriptor,
  PaperTheme,
  TextBoxItem,
  ToolKind,
  VectorStroke,
} from '../types';
import {
  appendDryPenStroke,
  forgetDryLayer,
  renderDryHighlighterLayer,
  renderDryPenLayer,
  resolveStrokeColor,
} from '../engine/canvasRenderer';
import {
  PAPER_THEME_PALETTE,
  buildPaperTemplateSvgPaths,
  getPaperTemplateSvgDataUri,
} from '../engine/paperTemplate';
import { pdfEngine, type PdfLinkAnnotation } from '../engine/pdfEngine';
import { quireStorage } from '../engine/storage';
import { logDiagnostic } from '../engine/diagnostics';
import { inputTraceRecorder } from '../engine/inputRecorder';
import { ArbitrationDecision, InputTypeCode } from '../engine/inputRecorderProtocol';

const NO_STROKES: VectorStroke[] = [];

function sameStrokeRefs(a: VectorStroke[], b: VectorStroke[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * PDFs often carry scheme-less links ("www.example.com"). Used as-is they resolve against our own
 * origin and open a second Quire that fights this one for the storage lock. Script-like schemes from
 * hostile files are refused.
 */
function pdfLinkHref(url: string | undefined): string | undefined {
  const raw = url?.trim();
  if (!raw) return undefined;
  if (/^(https?|mailto|tel|sms|facetime|facetime-audio|ftps?|webcal|maps):/i.test(raw)) return raw;
  if (/^[a-z][a-z0-9+-]*:/i.test(raw)) return undefined;
  return `https://${raw.replace(/^\/+/, '')}`;
}

/** Longest sub-tile edge: covers a 13" iPad viewport at 2x in either orientation. */
const MAX_SUB_TILE_PX = 2800;

/** Automatic retries of a PDF tile that could not be rendered. */
const MAX_TILE_RETRIES = 4;

/** Mirrors renderDryPenLayer: whether a stroke is drawn as a not-yet-replayed ghost at time `t`. */
function isReplayGhost(s: VectorStroke, sessionId: string | null, t: number): boolean {
  if (!sessionId || s.audioSessionId !== sessionId || s.startAudioMs === undefined) return false;
  return t < s.startAudioMs || (s.endAudioMs !== undefined && t <= s.endAudioMs);
}

/**
 * Playback advances the clock on every display frame, but the dry layer only changes when a stroke
 * crosses between ghost and full ink. Holds the last time that made a visible difference.
 */
function useHeldReplayTime(strokes: VectorStroke[], sessionId: string | null, timeMs: number): number {
  const heldRef = useRef(timeMs);
  if (!sessionId) return 0;
  const held = heldRef.current;
  if (
    held !== timeMs &&
    strokes.some((s) => isReplayGhost(s, sessionId, held) !== isReplayGhost(s, sessionId, timeMs))
  ) {
    heldRef.current = timeMs;
  }
  return heldRef.current;
}

/**
 * Canvas ref that drops the backing store on unmount. WebKit otherwise keeps it until the next GC, and
 * scrolling a long PDF piles up ~18 MB layers against iPad Safari's total canvas memory limit.
 */
function useCanvasRef() {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const attach = useCallback((el: HTMLCanvasElement | null) => {
    if (!el && ref.current) {
      ref.current.width = 0;
      ref.current.height = 0;
    }
    ref.current = el;
  }, []);
  return [ref, attach] as const;
}

const inkBoundsCache = new WeakMap<VectorStroke, BBox>();

/** Conservative painted extent of a stroke in page points (ribbon miters, caps and spline bulge). */
function strokeInkBounds(stroke: VectorStroke): BBox {
  const cached = inkBoundsCache.get(stroke);
  if (cached) return cached;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxSegSq = 0;
  const pts = stroke.points;
  for (let i = 0; i < pts.length; i++) {
    const { x, y } = pts[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (i > 0) {
      const dx = x - pts[i - 1].x;
      const dy = y - pts[i - 1].y;
      const d = dx * dx + dy * dy;
      if (d > maxSegSq) maxSegSq = d;
    }
  }
  // Miters reach width * 0.5 / 0.65; a centripetal Catmull-Rom arc leaves its chord by < 0.6 * length
  const pad = stroke.width * 0.8 + 1 + Math.sqrt(maxSegSq) * 0.6;
  const bounds = { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
  inkBoundsCache.set(stroke, bounds);
  return bounds;
}

interface StrokeDiff {
  /** Strokes added, removed or drawn differently. */
  damaged: VectorStroke[];
  /** True when every change is a stroke added on top of all existing ones. */
  appendOnly: boolean;
}

/** Compares two z-ordered stroke lists by reference; null when surviving strokes changed order. */
function diffStrokes(
  prev: VectorStroke[],
  next: VectorStroke[],
  drawnDifferently?: (s: VectorStroke) => boolean
): StrokeDiff | null {
  const damaged: VectorStroke[] = [];
  let appendOnly = true;
  let prevSet: Set<VectorStroke> | null = null;
  let nextSet: Set<VectorStroke> | null = null;
  let i = 0;
  let j = 0;
  while (i < prev.length && j < next.length) {
    const a = prev[i];
    const b = next[j];
    if (a === b) {
      if (drawnDifferently?.(a)) {
        damaged.push(a);
        appendOnly = false;
      }
      i++;
      j++;
      continue;
    }
    appendOnly = false;
    prevSet ??= new Set(prev);
    nextSet ??= new Set(next);
    const removed = !nextSet.has(a);
    const added = !prevSet.has(b);
    if (!removed && !added) return null;
    if (removed) {
      damaged.push(a);
      i++;
    }
    if (added) {
      damaged.push(b);
      j++;
    }
  }
  if (i < prev.length) appendOnly = false;
  for (; i < prev.length; i++) damaged.push(prev[i]);
  for (; j < next.length; j++) damaged.push(next[j]);
  return { damaged, appendOnly };
}

/** Highlighter colors composite in order of first use; that order decides how overlaps blend. */
function highlighterColorOrder(strokes: VectorStroke[]): string[] {
  return [...new Set(strokes.map((s) => s.color))];
}

/** True when the colors both lists share still composite in the same order. */
function sameColorOrder(prev: string[], next: string[]): boolean {
  const kept = prev.filter((c) => next.includes(c));
  const shared = next.filter((c) => prev.includes(c));
  return kept.every((c, i) => c === shared[i]);
}

/** Whole-pixel canvas rect covering `damaged`, or null when it lies outside the canvas. */
function damagedPixelRect(
  canvas: HTMLCanvasElement,
  scaleX: number,
  scaleY: number,
  damaged: VectorStroke[]
): { x0: number; y0: number; x1: number; y1: number } | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of damaged) {
    const b = strokeInkBounds(s);
    minX = Math.min(minX, b.minX);
    minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX);
    maxY = Math.max(maxY, b.maxY);
  }
  const x0 = Math.max(0, Math.floor(minX * scaleX) - 1);
  const y0 = Math.max(0, Math.floor(minY * scaleY) - 1);
  const x1 = Math.min(canvas.width, Math.ceil(maxX * scaleX) + 1);
  const y1 = Math.min(canvas.height, Math.ceil(maxY * scaleY) + 1);
  if (!(x1 > x0 && y1 > y0)) return null;
  return { x0, y0, x1, y1 };
}

interface PageSlotProps {
  page: PageDescriptor;
  pageIndex: number;
  zoom: number;
  isVisible: boolean;
  effectivePaperTheme: PaperTheme;
  invertPdf: boolean;
  activeTool: ToolKind;
  fingerDrawMode: boolean;
  strokes: VectorStroke[];
  textBoxes: TextBoxItem[];
  images: ImageItem[];
  hiddenStrokeIds: Set<string>;
  selectedTextBoxId: string | null;
  selectedImageId: string | null;
  replaySessionId: string | null;
  replayTimeMs: number;
  onPointerDown: (e: PointerEvent, page: PageDescriptor, el: HTMLDivElement) => void;
  onPointerMove: (e: PointerEvent, page: PageDescriptor, el: HTMLDivElement) => void;
  onPointerUp: (e: PointerEvent, page: PageDescriptor, el: HTMLDivElement, cancelled?: boolean) => void;
  onSelectTextBox: (id: string | null) => void;
  onUpdateTextBox: (pageId: string, box: TextBoxItem) => void;
  onDeleteTextBox: (pageId: string, id: string) => void;
  onSelectImage: (id: string | null) => void;
  onUpdateImage: (pageId: string, img: ImageItem) => void;
  onDeleteImage: (pageId: string, id: string) => void;
  onJumpToPdfPage: (pdfPageNumber: number) => void;
  onDropFile: (file: File, pageId: string, xPt: number, yPt: number) => void;
}

/**
 * Narrows the editor-wide props (tool, selection) to what this page actually shows, so a tool or
 * selection change does not re-render every slot of a 300-page note.
 */
export const PageSlot = memo(function PageSlot(props: PageSlotProps) {
  const { isVisible, activeTool, fingerDrawMode, textBoxes, images, selectedTextBoxId, selectedImageId } =
    props;
  const drawingActive = activeTool !== 'pan' && activeTool !== 'text' && fingerDrawMode;
  const ownsTextBox =
    isVisible && selectedTextBoxId !== null && textBoxes.some((b) => b.id === selectedTextBoxId);
  const replaySessionId = isVisible ? props.replaySessionId : null;
  const replayTimeMs = useHeldReplayTime(props.strokes, replaySessionId, props.replayTimeMs);
  const ownsImage = isVisible && selectedImageId !== null && images.some((i) => i.id === selectedImageId);

  return (
    <PageSlotBody
      {...props}
      // Off-window slots only depend on whether touches draw, not on which tool draws
      activeTool={isVisible ? activeTool : drawingActive ? 'pen' : 'pan'}
      selectedTextBoxId={ownsTextBox ? selectedTextBoxId : null}
      selectedImageId={ownsImage ? selectedImageId : null}
      replaySessionId={replaySessionId}
      replayTimeMs={replayTimeMs}
    />
  );
});

const PageSlotBody = memo(function PageSlotBody({
  page,
  pageIndex,
  zoom,
  isVisible,
  effectivePaperTheme,
  invertPdf,
  activeTool,
  fingerDrawMode,
  strokes,
  textBoxes,
  images,
  hiddenStrokeIds,
  selectedTextBoxId,
  selectedImageId,
  replaySessionId,
  replayTimeMs,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onSelectTextBox,
  onUpdateTextBox,
  onDeleteTextBox,
  onSelectImage,
  onUpdateImage,
  onDeleteImage,
  onJumpToPdfPage,
  onDropFile,
}: PageSlotProps) {
  const slotRef = useRef<HTMLDivElement>(null);
  const [pdfCanvasRef, attachPdfCanvas] = useCanvasRef();
  const [pdfSubTileCanvasRef, attachPdfSubTileCanvas] = useCanvasRef();
  const [hlCanvasRef, attachHlCanvas] = useCanvasRef();
  const [penCanvasRef, attachPenCanvas] = useCanvasRef();
  const pdfBitmapRef = useRef<ImageBitmap | null>(null);
  // Viewport sub-tile owned by this component (not by pdfEngine's LRU): we must close it
  const pdfSubTileRef = useRef<{
    bitmap: ImageBitmap;
    leftPx: number;
    topPx: number;
    widthPx: number;
    heightPx: number;
  } | null>(null);
  // What pdfCanvas currently shows, so an identical full-page composite can be skipped
  const pdfShownRef = useRef<{
    canvas: HTMLCanvasElement;
    bitmap: ImageBitmap;
    withHighlighters: boolean;
  } | null>(null);

  const prevHlStateRef = useRef<{
    strokes: VectorStroke[];
    widthPt: number;
    heightPt: number;
    scale: number;
    paperTheme: PaperTheme;
    invertPdf: boolean;
  } | null>(null);

  const prevPenStateRef = useRef<{
    strokes: VectorStroke[];
    widthPt: number;
    heightPt: number;
    scale: number;
    paperTheme: PaperTheme;
    replaySessionId: string | null;
    replayTimeMs: number;
  } | null>(null);

  const [pdfLinks, setPdfLinks] = useState<PdfLinkAnnotation[]>([]);
  const imageUrlsRef = useRef(new Map<string, string>());
  const [, setImageUrlsEpoch] = useState(0);
  // Bumped to redraw layers whose pixels, tile or 2D context were lost
  const [redrawEpoch, setRedrawEpoch] = useState(0);

  // No PDF tile to composite highlighters into: show their own layer instead
  const [pdfTileMissing, setPdfTileMissing] = useState(false);
  const pdfTileFailuresRef = useRef(0);

  const redrawTimerRef = useRef(0);
  const redrawAttemptsRef = useRef(0);
  const scheduleRedraw = useCallback(() => {
    window.clearTimeout(redrawTimerRef.current);
    // Back off: each retry re-allocates tiles, which only adds to lasting memory pressure
    const delayMs = Math.min(30_000, 1000 * 2 ** redrawAttemptsRef.current);
    redrawTimerRef.current = window.setTimeout(() => {
      redrawAttemptsRef.current++;
      setRedrawEpoch((n) => n + 1);
    }, delayMs);
  }, []);
  useEffect(() => () => window.clearTimeout(redrawTimerRef.current), []);
  useEffect(() => {
    redrawAttemptsRef.current = 0;
    // The tile scale is quantized and capped, so a zoom alone may not re-request a tile given up on
    if (pdfTileFailuresRef.current >= MAX_TILE_RETRIES) setRedrawEpoch((n) => n + 1);
  }, [zoom, isVisible]);

  const paperTheme: PaperTheme = effectivePaperTheme;
  const paperClass =
    page.source.kind === 'template'
      ? `paper-theme-${effectivePaperTheme} paper-tpl-${page.source.template}`
      : invertPdf
      ? 'pdf-night-canvas'
      : 'paper-theme-light';

  const scaledW = Math.round(page.widthPt * zoom);
  const scaledH = Math.round(page.heightPt * zoom);
  const palette = PAPER_THEME_PALETTE[paperTheme] ?? PAPER_THEME_PALETTE.light;

  const templateSvgSpec = useMemo(() => {
    if (!isVisible || page.source.kind !== 'template' || page.source.template === 'blank') {
      return null;
    }
    return buildPaperTemplateSvgPaths(page.source.template, page.widthPt, page.heightPt);
  }, [isVisible, page.source, page.widthPt, page.heightPt]);

  const offscreenTemplateBg =
    !isVisible && page.source.kind === 'template' && page.source.template !== 'blank'
      ? getPaperTemplateSvgDataUri(page.source.template, paperTheme, page.widthPt, page.heightPt)
      : undefined;

  // Off-window slots have no ink canvases: skip scanning (and retaining) every page's strokes
  const visibleHlStrokes = useMemo(
    () =>
      isVisible
        ? strokes.filter(
            (s) => s.tool === 'highlighter' && (hiddenStrokeIds.size === 0 || !hiddenStrokeIds.has(s.id))
          )
        : NO_STROKES,
    [isVisible, strokes, hiddenStrokeIds]
  );

  const visiblePenStrokes = useMemo(
    () =>
      isVisible
        ? strokes.filter(
            (s) => s.tool === 'pen' && (hiddenStrokeIds.size === 0 || !hiddenStrokeIds.has(s.id))
          )
        : NO_STROKES,
    [isVisible, strokes, hiddenStrokeIds]
  );

  const compositePdfWithHighlighters = useCallback((
    hasHighlighters: boolean,
    shouldInvert: boolean,
    damage?: { strokes: VectorStroke[]; widthPt: number; heightPt: number }
  ) => {
    const pdfCanvas = pdfCanvasRef.current;
    const bitmap = pdfBitmapRef.current;
    if (!pdfCanvas || !bitmap) return;
    if (bitmap.width === 0 || bitmap.height === 0) {
      // The tile belongs to pdfEngine's LRU, which closes it on eviction and whenever the app is
      // backgrounded. Drawing a closed bitmap throws (and sizing to it blanks the page), so keep
      // the current pixels and fetch a fresh tile instead.
      pdfBitmapRef.current = null;
      setRedrawEpoch((n) => n + 1);
      return;
    }
    // In Night Canvas PDF mode, keep highlighters on the separate un-inverted hlCanvasRef layer
    // so CSS invert() on pdfCanvasRef does not invert highlighter hues.
    const hlCanvas = hlCanvasRef.current;
    const withHighlighters =
      !shouldInvert && hasHighlighters && hlCanvas !== null && hlCanvas.width > 1;
    const shown = pdfShownRef.current;
    if (
      !withHighlighters &&
      shown &&
      !shown.withHighlighters &&
      shown.canvas === pdfCanvas &&
      shown.bitmap === bitmap
    ) {
      return;
    }
    if (pdfCanvas.width !== bitmap.width || pdfCanvas.height !== bitmap.height) {
      pdfCanvas.width = bitmap.width;
      pdfCanvas.height = bitmap.height;
    }
    const ctx = pdfCanvas.getContext('2d');
    if (!ctx) {
      pdfShownRef.current = null;
      scheduleRedraw();
      return;
    }
    ctx.save();
    if (
      damage &&
      withHighlighters &&
      shown?.withHighlighters &&
      shown.canvas === pdfCanvas &&
      shown.bitmap === bitmap
    ) {
      const { width, height } = pdfCanvas;
      const rect = damagedPixelRect(pdfCanvas, width / damage.widthPt, height / damage.heightPt, damage.strokes);
      if (rect) {
        // Extra margin for the filtering that scales the highlighter layer onto the tile
        const m = 2 + 3 * Math.ceil(width / hlCanvas.width);
        ctx.beginPath();
        ctx.rect(rect.x0 - m, rect.y0 - m, rect.x1 - rect.x0 + 2 * m, rect.y1 - rect.y0 + 2 * m);
        ctx.clip();
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(bitmap, 0, 0);
    if (withHighlighters) {
      ctx.globalCompositeOperation = 'multiply';
      ctx.drawImage(hlCanvas, 0, 0, pdfCanvas.width, pdfCanvas.height);
    }
    ctx.restore();
    pdfShownRef.current = { canvas: pdfCanvas, bitmap, withHighlighters };
  }, [scheduleRedraw]);

  // The sub-tile sits above the full-page canvas, so it needs the highlighters composited in too
  const compositeSubTileWithHighlighters = useCallback((hasHighlighters: boolean, shouldInvert: boolean) => {
    const subCanvas = pdfSubTileCanvasRef.current;
    const tile = pdfSubTileRef.current;
    const slot = slotRef.current;
    if (!subCanvas || !tile || !slot) return;
    const ctx = subCanvas.getContext('2d');
    if (!ctx) return;
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(tile.bitmap, 0, 0);
    const hl = hlCanvasRef.current;
    if (!shouldInvert && hasHighlighters && hl && hl.width > 1) {
      const pageW = parseFloat(slot.style.width);
      const pageH = parseFloat(slot.style.height);
      if (!(pageW > 0) || !(pageH > 0)) return;
      ctx.save();
      ctx.globalCompositeOperation = 'multiply';
      ctx.drawImage(
        hl,
        (tile.leftPx / pageW) * hl.width,
        (tile.topPx / pageH) * hl.height,
        (tile.widthPx / pageW) * hl.width,
        (tile.heightPx / pageH) * hl.height,
        0,
        0,
        subCanvas.width,
        subCanvas.height
      );
      ctx.restore();
    }
  }, []);

  // Quantized like pdfEngine's tile cache key, so small zoom steps and pages already at the 2400px cap
  // keep the tile they have. The page cap wins over the 1x floor: posters and CAD sheets can be
  // 14400pt per side, and rasterizing those at 1x needs over 800 MB.
  let pdfTileScale = 0;
  if (isVisible && page.source.kind === 'pdf') {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const maxScaleForPage = Math.min(
      2400 / Math.max(1, page.widthPt),
      2400 / Math.max(1, page.heightPt)
    );
    pdfTileScale = Math.min(Math.max(1, Math.round(zoom * dpr * 4) / 4), maxScaleForPage);
  }

  // Render lazy PDF tile only when page is inside the visible ±2 virtualization window
  useEffect(() => {
    if (!isVisible || page.source.kind !== 'pdf') {
      pdfBitmapRef.current = null;
      pdfTileFailuresRef.current = 0;
      pdfShownRef.current = null;
      return;
    }
    let cancelled = false;
    const { blobKey, pdfPageNumber, rotation } = page.source;
    void pdfEngine.renderPageTile(blobKey, pdfPageNumber, pdfTileScale, rotation).then((bitmap) => {
      if (cancelled || !pdfCanvasRef.current) return;
      if (!bitmap) {
        // Usually transient (PDFium out of memory, storage busy): retry with backoff, then give up
        setPdfTileMissing(pdfBitmapRef.current === null);
        if (pdfTileFailuresRef.current < MAX_TILE_RETRIES) {
          const delayMs = 1000 * 2 ** pdfTileFailuresRef.current++;
          window.setTimeout(() => {
            if (!cancelled) setRedrawEpoch((n) => n + 1);
          }, delayMs);
        }
        return;
      }
      pdfTileFailuresRef.current = 0;
      setPdfTileMissing(false);
      pdfBitmapRef.current = bitmap;
      const hl = prevHlStateRef.current;
      compositePdfWithHighlighters((hl?.strokes.length ?? 0) > 0, hl?.invertPdf ?? false);
    });
    return () => {
      cancelled = true;
    };
  }, [isVisible, page.source, pdfTileScale, redrawEpoch, compositePdfWithHighlighters]);

  // Link rects are in page points, so zoom and theme changes never need another worker round-trip
  useEffect(() => {
    if (!isVisible || page.source.kind !== 'pdf') return;
    let cancelled = false;
    void pdfEngine.getPageLinks(page.source.blobKey, page.source.pdfPageNumber).then((links) => {
      if (!cancelled) setPdfLinks((prev) => (prev.length === 0 && links.length === 0 ? prev : links));
    });
    return () => {
      cancelled = true;
    };
  }, [isVisible, page.source, redrawEpoch]);

  // High-zoom crisp viewport sub-tile pass when zoom*dpr exceeds the 2400px full-page cap
  useEffect(() => {
    if (!isVisible || page.source.kind !== 'pdf') return;
    let cancelled = false;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const maxScaleForPage = Math.min(
      2400 / Math.max(1, page.widthPt),
      2400 / Math.max(1, page.heightPt)
    );
    const { blobKey, pdfPageNumber, rotation } = page.source;
    const subCanvas = pdfSubTileCanvasRef.current;
    if (subCanvas) {
      // A sub-tile left from the previous zoom is positioned for that zoom: drop it right away
      // instead of leaving misplaced PDF content up until (or unless) a replacement arrives.
      subCanvas.style.display = 'none';
      subCanvas.width = 1;
      subCanvas.height = 1;
      if (zoom * dpr > maxScaleForPage + 0.15) {
        const timer = window.setTimeout(() => {
          if (cancelled || !slotRef.current || !pdfSubTileCanvasRef.current) return;
          const rect = slotRef.current.getBoundingClientRect();
          const visLeft = Math.max(0, -rect.left);
          const visTop = Math.max(0, -rect.top);
          const visRight = Math.min(rect.width, window.innerWidth - rect.left);
          const visBottom = Math.min(rect.height, window.innerHeight - rect.top);
          if (visRight - visLeft < 16 || visBottom - visTop < 16) return;

          // Fit the size and scale caps by lowering the tile's pixel density as a whole. Clamping
          // the pixel rect or the scale on its own stretches or shifts the PDF under the ink.
          const density = Math.min(
            dpr,
            6 / zoom,
            MAX_SUB_TILE_PX / (visRight - visLeft),
            MAX_SUB_TILE_PX / (visBottom - visTop)
          );
          const targetScale = zoom * density;
          if (targetScale <= maxScaleForPage) return; // no sharper than the full-page tile
          const xPx = Math.floor(visLeft * density);
          const yPx = Math.floor(visTop * density);
          const wPx = Math.ceil((visRight - visLeft) * density);
          const hPx = Math.ceil((visBottom - visTop) * density);

          void pdfEngine
            .renderPageSubTile(blobKey, pdfPageNumber, targetScale, rotation, {
              xPx,
              yPx,
              wPx,
              hPx,
            })
            .then((bmp) => {
              if (!bmp) return;
              if (cancelled || !pdfSubTileCanvasRef.current) {
                bmp.close();
                return;
              }
              const sc = pdfSubTileCanvasRef.current;
              const tile = {
                bitmap: bmp,
                leftPx: xPx / density,
                topPx: yPx / density,
                widthPx: wPx / density,
                heightPx: hPx / density,
              };
              pdfSubTileRef.current = tile;
              sc.width = bmp.width;
              sc.height = bmp.height;
              sc.style.left = `${tile.leftPx}px`;
              sc.style.top = `${tile.topPx}px`;
              sc.style.width = `${tile.widthPx}px`;
              sc.style.height = `${tile.heightPx}px`;
              const hl = prevHlStateRef.current;
              compositeSubTileWithHighlighters((hl?.strokes.length ?? 0) > 0, hl?.invertPdf ?? false);
              sc.style.display = 'block';
            });
        }, 140);
        return () => {
          cancelled = true;
          window.clearTimeout(timer);
          pdfSubTileRef.current?.bitmap.close();
          pdfSubTileRef.current = null;
        };
      }
    }

    return () => {
      cancelled = true;
    };
  }, [isVisible, page.source, page.widthPt, page.heightPt, zoom, redrawEpoch, compositeSubTileWithHighlighters]);

  // Synchronously commit Dry Highlighter + Dry Pen updates BEFORE the next browser paint frame
  // (avoids Preact useEffect's rAF + setTimeout 2-frame blink and skips untouched layers in O(1))
  useLayoutEffect(() => {
    if (!isVisible) {
      prevHlStateRef.current = null;
      prevPenStateRef.current = null;
      return;
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const maxScaleForPage = Math.min(
      2400 / Math.max(1, page.widthPt),
      2400 / Math.max(1, page.heightPt)
    );
    const scale = Math.min(zoom * dpr, maxScaleForPage);

    if (hlCanvasRef.current) {
      const prevHl = prevHlStateRef.current;
      const hlUnchanged =
        prevHl !== null &&
        prevHl.widthPt === page.widthPt &&
        prevHl.heightPt === page.heightPt &&
        prevHl.scale === scale &&
        prevHl.paperTheme === paperTheme &&
        prevHl.invertPdf === invertPdf &&
        sameStrokeRefs(prevHl.strokes, visibleHlStrokes);

      if (!hlUnchanged) {
        // What changed since the last paint, so the PDF composite below can be limited to that area
        const hlDiff =
          prevHl !== null &&
          prevHl.widthPt === page.widthPt &&
          prevHl.heightPt === page.heightPt &&
          prevHl.scale === scale &&
          prevHl.paperTheme === paperTheme &&
          prevHl.strokes.length > 0 &&
          visibleHlStrokes.length > 0 &&
          sameColorOrder(highlighterColorOrder(prevHl.strokes), highlighterColorOrder(visibleHlStrokes))
            ? diffStrokes(prevHl.strokes, visibleHlStrokes)
            : null;
        // The renderer remembers what each canvas shows and repaints only the difference, so it must
        // always be given the complete list
        const drawn =
          hlDiff?.damaged.length === 0 ||
          renderDryHighlighterLayer(
            hlCanvasRef.current,
            visibleHlStrokes,
            page.widthPt,
            page.heightPt,
            scale,
            paperTheme
          ) !== false;
        // Never record a layer as current when it was not drawn, or it would stay blank until the
        // next edit or zoom: retry once Safari has had a chance to free canvas memory.
        prevHlStateRef.current = drawn
          ? {
              strokes: visibleHlStrokes,
              widthPt: page.widthPt,
              heightPt: page.heightPt,
              scale,
              paperTheme,
              invertPdf,
            }
          : null;
        if (!drawn) scheduleRedraw();
        if (page.source.kind === 'pdf') {
          compositePdfWithHighlighters(
            visibleHlStrokes.length > 0,
            invertPdf,
            hlDiff
              ? { strokes: hlDiff.damaged, widthPt: page.widthPt, heightPt: page.heightPt }
              : undefined
          );
          compositeSubTileWithHighlighters(visibleHlStrokes.length > 0, invertPdf);
        }
      }
    }

    if (penCanvasRef.current) {
      const prevPen = prevPenStateRef.current;
      const geometrySame =
        prevPen !== null &&
        prevPen.widthPt === page.widthPt &&
        prevPen.heightPt === page.heightPt &&
        prevPen.scale === scale &&
        prevPen.paperTheme === paperTheme;
      const penCanvas = penCanvasRef.current;
      // An empty layer is a 1x1 canvas, so it always goes through the full path
      const diff =
        geometrySame && prevPen && prevPen.strokes.length > 0 && visiblePenStrokes.length > 0
          ? diffStrokes(
              prevPen.strokes,
              visiblePenStrokes,
              replaySessionId || prevPen.replaySessionId
                ? (s) =>
                    isReplayGhost(s, prevPen.replaySessionId, prevPen.replayTimeMs) !==
                    isReplayGhost(s, replaySessionId, replayTimeMs)
                : undefined
            )
          : null;
      const bothEmpty = geometrySame && prevPen?.strokes.length === 0 && visiblePenStrokes.length === 0;

      let upToDate = bothEmpty || diff?.damaged.length === 0;
      if (!upToDate && diff?.appendOnly && !replaySessionId) {
        upToDate = diff.damaged.every((s) =>
          appendDryPenStroke(penCanvas, s, page.widthPt, page.heightPt, scale, paperTheme)
        );
      }
      let drawn = true;
      if (!upToDate) {
        drawn = renderDryPenLayer(
          penCanvas,
          visiblePenStrokes,
          page.widthPt,
          page.heightPt,
          scale,
          paperTheme,
          { replaySessionId, replayTimeMs }
        ) !== false;
      }

      prevPenStateRef.current = drawn
        ? {
            strokes: visiblePenStrokes,
            widthPt: page.widthPt,
            heightPt: page.heightPt,
            scale,
            paperTheme,
            replaySessionId,
            replayTimeMs: replaySessionId ? replayTimeMs : 0,
          }
        : null;
      if (!drawn) scheduleRedraw();
    }
  }, [
    isVisible,
    visibleHlStrokes,
    visiblePenStrokes,
    page,
    zoom,
    paperTheme,
    invertPdf,
    replaySessionId,
    replayTimeMs,
    redrawEpoch,
    scheduleRedraw,
    compositePdfWithHighlighters,
    compositeSubTileWithHighlighters,
  ]);

  // When the GPU process dies (memory pressure, backgrounding) the browser clears every 2D canvas and
  // fires `contextrestored` on it: repaint, or the page's ink looks deleted. The event does not
  // bubble, so listen in the capture phase.
  useEffect(() => {
    const el = slotRef.current;
    if (!el) return;
    const onContextRestored = () => {
      for (const canvas of [hlCanvasRef.current, penCanvasRef.current]) {
        if (canvas) forgetDryLayer(canvas);
      }
      pdfShownRef.current = null;
      prevHlStateRef.current = null;
      prevPenStateRef.current = null;
      setRedrawEpoch((n) => n + 1);
    };
    el.addEventListener('contextrestored', onContextRestored, true);
    return () => el.removeEventListener('contextrestored', onContextRestored, true);
  }, []);

  // Load object URLs for embedded images, once per blob: cropping or adding an image must not re-read
  // and re-decode the others
  useEffect(() => {
    const urls = imageUrlsRef.current;
    const wanted = new Set(isVisible ? images.map((img) => img.blobKey) : []);
    for (const [key, url] of urls) {
      if (!wanted.has(key)) {
        URL.revokeObjectURL(url);
        urls.delete(key);
      }
    }
    const missing = [...wanted].filter((key) => !urls.has(key));
    if (missing.length === 0) return;
    let active = true;

    void (async () => {
      for (const key of missing) {
        // Stop reading blobs for a page that has already scrolled away
        if (!active) return;
        let bytes: Uint8Array | null = null;
        try {
          bytes = await quireStorage.loadBlob(key);
        } catch (err) {
          // One unreadable image must not hide the others on the page
          logDiagnostic('warn', 'PageSlot', `Image blob ${key} could not be loaded`, err);
        }
        if (!active) return;
        if (!bytes) continue;
        urls.set(key, URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>])));
        setImageUrlsEpoch((n) => n + 1);
      }
    })();

    return () => {
      active = false;
    };
  }, [isVisible, images]);

  useEffect(() => {
    const urls = imageUrlsRef.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  const drawingActive = activeTool !== 'pan' && activeTool !== 'text' && fingerDrawMode;

  // Suppress iPadOS Scribble on stylus touchstart while keeping single-finger pan & 120 Hz touchmove asynchronous
  useEffect(() => {
    const el = slotRef.current;
    if (!el) return;
    const onTouchStart = (e: TouchEvent) => {
      // Always suppress iPadOS Scribble/scroll when a stylus lands, even if a palm or another
      // finger is already on screen (`e.touches.length >= 2`).
      for (let i = 0; i < e.changedTouches.length; i++) {
        const touch = e.changedTouches[i] as Touch & { touchType?: string };
        if (touch.touchType === 'stylus') {
          e.preventDefault();
          inputTraceRecorder.recordDecision(
            ArbitrationDecision.SCRIBBLE_PREVENTED,
            touch.identifier,
            touch.clientX,
            touch.clientY,
            InputTypeCode.STYLUS_TOUCH
          );
          return;
        }
      }
      if (e.targetTouches.length >= 2) return;
      if (drawingActive) {
        e.preventDefault();
      }
    };
    el.addEventListener('touchstart', onTouchStart, { passive: false });
    return () => el.removeEventListener('touchstart', onTouchStart);
  }, [drawingActive]);

  return (
    <div
      ref={slotRef}
      data-page-id={page.pageId}
      data-page-index={pageIndex}
      class={`page-slot ${paperClass} ${drawingActive ? 'drawing-active' : ''}`}
      style={{
        width: `${scaledW}px`,
        height: `${scaledH}px`,
        '--page-zoom': zoom,
        backgroundImage: offscreenTemplateBg,
      }}
      onPointerDown={(e) => slotRef.current && onPointerDown(e as unknown as PointerEvent, page, slotRef.current)}
      onPointerMove={(e) => slotRef.current && onPointerMove(e as unknown as PointerEvent, page, slotRef.current)}
      onPointerUp={(e) => slotRef.current && onPointerUp(e as unknown as PointerEvent, page, slotRef.current, false)}
      onPointerCancel={(e) => slotRef.current && onPointerUp(e as unknown as PointerEvent, page, slotRef.current, true)}
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer?.files?.[0];
        if (!file || !slotRef.current) return;
        const rect = slotRef.current.getBoundingClientRect();
        const xPt = (e.clientX - rect.left) / zoom;
        const yPt = (e.clientY - rect.top) / zoom;
        onDropFile(file, page.pageId, xPt, yPt);
      }}
    >
      {isVisible && (
        <>
          {page.source.kind === 'pdf' && (
            <>
              <canvas ref={attachPdfCanvas} class="page-layer pdf-canvas-layer" />
              <canvas
                ref={attachPdfSubTileCanvas}
                class="page-layer pdf-canvas-layer"
                style={{ display: 'none', position: 'absolute', pointerEvents: 'none' }}
              />
            </>
          )}

          {/* Embedded Croppable Images (FR-PDF-03) */}
          {images.map((img) => {
            const url = imageUrlsRef.current.get(img.blobKey);
            const isSel = selectedImageId === img.id;
            const crop = img.crop ?? { x: 0, y: 0, w: 1, h: 1 }; // absent in damaged imports
            const cropW = Math.max(0.1, crop.w);
            const cropH = Math.max(0.1, crop.h);
            return (
              <div
                key={img.id}
                class={`canvas-image-box ${isSel ? 'selected' : ''}`}
                style={{
                  left: `${img.x * zoom}px`,
                  top: `${img.y * zoom}px`,
                  width: `${img.width * zoom}px`,
                  height: `${img.height * zoom}px`,
                  transform: img.rotation ? `rotate(${img.rotation}deg)` : undefined,
                  pointerEvents: activeTool === 'pan' || activeTool === 'lasso' ? 'auto' : 'none',
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectImage(img.id);
                }}
              >
                {url && (
                  <img
                    src={url}
                    alt="Inserted media"
                    style={{
                      position: 'absolute',
                      left: `${-(crop.x / cropW) * 100}%`,
                      top: `${-(crop.y / cropH) * 100}%`,
                      width: `${100 / cropW}%`,
                      height: `${100 / cropH}%`,
                      objectFit: 'cover',
                    }}
                  />
                )}
                {isSel && (
                  <div
                    style={{
                      position: 'absolute',
                      top: '4px',
                      right: '4px',
                      display: 'flex',
                      gap: '4px',
                    }}
                  >
                    <button
                      type="button"
                      class="btn-secondary"
                      style={{ padding: '2px 6px', fontSize: '11px' }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onUpdateImage(page.pageId, {
                          ...img,
                          crop:
                            crop.w < 0.95
                              ? { x: 0, y: 0, w: 1, h: 1 }
                              : { x: 0.12, y: 0.12, w: 0.76, h: 0.76 },
                        });
                      }}
                    >
                      {crop.w < 0.95 ? 'Uncrop' : 'Crop'}
                    </button>
                    <button
                      type="button"
                      class="btn-secondary"
                      style={{ padding: '2px 6px', fontSize: '11px' }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteImage(page.pageId, img.id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {/* Single-Layer Non-Darkening Highlighter Canvas (Always BELOW Paper Rules & Pen Ink!) */}
          <canvas
            ref={attachHlCanvas}
            class="page-layer highlighter-layer"
            style={
              page.source.kind === 'pdf' && !invertPdf && !pdfTileMissing
                ? { display: 'none' }
                : undefined
            }
          />

          {/* Area-Antialiased Canonical Vector Paper Template (Zero Tile-Wrap Seam & Zero Beat Aliasing) */}
          {templateSvgSpec && (
            <svg
              class="page-layer page-template-svg"
              viewBox={`0 0 ${page.widthPt} ${page.heightPt}`}
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              {templateSvgSpec.dotted &&
              templateSvgSpec.dotted.xsPt.length > 0 &&
              templateSvgSpec.dotted.ysPt.length > 0 ? (
                <>
                  <defs>
                    <pattern
                      id={`dot-pat-${page.pageId}`}
                      x={templateSvgSpec.dotted.startXPt - templateSvgSpec.dotted.stepPt / 2}
                      y={templateSvgSpec.dotted.startYPt - templateSvgSpec.dotted.stepPt / 2}
                      width={templateSvgSpec.dotted.stepPt}
                      height={templateSvgSpec.dotted.stepPt}
                      patternUnits="userSpaceOnUse"
                    >
                      <circle
                        cx={templateSvgSpec.dotted.stepPt / 2}
                        cy={templateSvgSpec.dotted.stepPt / 2}
                        r={templateSvgSpec.dotted.radiusPt}
                        fill={palette.ruleHex}
                        fill-opacity={palette.ruleAlpha}
                      />
                    </pattern>
                  </defs>
                  <rect
                    x={templateSvgSpec.dotted.xsPt[0] - templateSvgSpec.dotted.stepPt / 2}
                    y={templateSvgSpec.dotted.ysPt[0] - templateSvgSpec.dotted.stepPt / 2}
                    width={
                      templateSvgSpec.dotted.xsPt[templateSvgSpec.dotted.xsPt.length - 1] -
                      templateSvgSpec.dotted.xsPt[0] +
                      templateSvgSpec.dotted.stepPt
                    }
                    height={
                      templateSvgSpec.dotted.ysPt[templateSvgSpec.dotted.ysPt.length - 1] -
                      templateSvgSpec.dotted.ysPt[0] +
                      templateSvgSpec.dotted.stepPt
                    }
                    fill={`url(#dot-pat-${page.pageId})`}
                  />
                </>
              ) : (
                <>
                  {templateSvgSpec.rulesPath && (
                    <path
                      d={templateSvgSpec.rulesPath}
                      stroke={palette.ruleHex}
                      stroke-opacity={palette.ruleAlpha}
                      stroke-width={templateSvgSpec.ruleStrokeWidthPt}
                      fill="none"
                    />
                  )}
                  {templateSvgSpec.marginPath && (
                    <path
                      d={templateSvgSpec.marginPath}
                      stroke={palette.marginHex}
                      stroke-opacity={palette.marginAlpha}
                      stroke-width={templateSvgSpec.marginStrokeWidthPt}
                      fill="none"
                    />
                  )}
                </>
              )}
            </svg>
          )}

          {/* Crisp Vector Dry Pen Canvas */}
          <canvas ref={attachPenCanvas} class="page-layer" />

          {/* Typed Text Boxes (FR-INK-06) */}
          {textBoxes.map((box) => {
            const isSel = selectedTextBoxId === box.id;
            const plainText = box.plainText ?? ''; // absent in damaged imports
            const fontMap = {
              sans: 'var(--font-sans)',
              serif: 'var(--font-serif)',
              mono: 'var(--font-mono)',
            };
            return (
              <div
                key={box.id}
                class={`canvas-textbox ${isSel ? 'selected' : ''}`}
                style={{
                  left: `${box.x * zoom}px`,
                  top: `${box.y * zoom}px`,
                  width: `${box.width * zoom}px`,
                  pointerEvents: activeTool === 'text' || isSel ? 'auto' : 'none',
                }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onSelectTextBox(box.id);
                }}
              >
                {isSel && (
                  <div
                    style={{
                      display: 'flex',
                      gap: '4px',
                      marginBottom: '4px',
                      background: 'var(--surface-1)',
                      padding: '3px 6px',
                      borderRadius: '6px',
                      border: '1px solid var(--border-subtle)',
                      width: 'fit-content',
                    }}
                  >
                    <button
                      type="button"
                      class={`btn-icon ${box.bold ? 'active' : ''}`}
                      style={{ width: '24px', height: '24px', fontWeight: 700, fontSize: '12px' }}
                      onClick={() => onUpdateTextBox(page.pageId, { ...box, bold: !box.bold })}
                      aria-label="Bold"
                    >
                      B
                    </button>
                    <button
                      type="button"
                      class={`btn-icon ${box.italic ? 'active' : ''}`}
                      style={{ width: '24px', height: '24px', fontStyle: 'italic', fontSize: '12px' }}
                      onClick={() => onUpdateTextBox(page.pageId, { ...box, italic: !box.italic })}
                      aria-label="Italic"
                    >
                      I
                    </button>
                    <button
                      type="button"
                      class={`btn-icon ${box.listMode === 'bullet' ? 'active' : ''}`}
                      style={{ width: '24px', height: '24px', fontSize: '12px' }}
                      onClick={() =>
                        onUpdateTextBox(page.pageId, {
                          ...box,
                          listMode: box.listMode === 'bullet' ? 'none' : 'bullet',
                        })
                      }
                      aria-label="Bullet list"
                    >
                      •
                    </button>
                    <button
                      type="button"
                      class="btn-icon"
                      style={{ width: '24px', height: '24px', fontSize: '12px' }}
                      onClick={() =>
                        onUpdateTextBox(page.pageId, {
                          ...box,
                          fontSize: Math.min(36, box.fontSize + 2),
                        })
                      }
                      aria-label="Increase font size"
                    >
                      A+
                    </button>
                    <button
                      type="button"
                      class="btn-icon"
                      style={{ width: '24px', height: '24px', fontSize: '12px' }}
                      onClick={() => onDeleteTextBox(page.pageId, box.id)}
                      aria-label="Delete text box"
                    >
                      ×
                    </button>
                  </div>
                )}
                <textarea
                  value={plainText}
                  placeholder="Type notes..."
                  aria-label="Typed text box"
                  rows={Math.max(2, plainText.split('\n').length)}
                  style={{
                    fontFamily: fontMap[box.fontFamily],
                    fontSize: `${box.fontSize * zoom}px`,
                    fontWeight: box.bold ? 700 : 400,
                    fontStyle: box.italic ? 'italic' : 'normal',
                    textDecoration: box.underline ? 'underline' : 'none',
                    color: resolveStrokeColor(box.color, paperTheme, 'pen'),
                  }}
                  onInput={(e) => {
                    const value = (e.target as HTMLTextAreaElement).value;
                    onUpdateTextBox(page.pageId, { ...box, plainText: value });
                  }}
                />
              </div>
            );
          })}

          {/* Internal PDF Hyperlinks (Active in Pan / Read mode, FR-PDF-05) */}
          {activeTool === 'pan' &&
            pdfLinks.map((link, idx) => {
              const href = pdfLinkHref(link.url);
              if (!href && !link.destPageNumber) return null;
              return (
              <a
                key={idx}
                class="pdf-link-region"
                title={link.url ?? `Jump to PDF page ${link.destPageNumber}`}
                href={href ?? '#'}
                target={href ? '_blank' : undefined}
                rel={href ? 'noopener noreferrer' : undefined}
                style={{
                  left: `${link.rectPt[0] * zoom}px`,
                  top: `${link.rectPt[1] * zoom}px`,
                  width: `${link.rectPt[2] * zoom}px`,
                  height: `${link.rectPt[3] * zoom}px`,
                }}
                onClick={(e) => {
                  if (link.destPageNumber) {
                    e.preventDefault();
                    onJumpToPdfPage(link.destPageNumber);
                  }
                }}
              />
              );
            })}
        </>
      )}

      <span class="page-number-badge">Page {pageIndex + 1}</span>
    </div>
  );
});
