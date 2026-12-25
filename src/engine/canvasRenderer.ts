import type { PaperTheme, StrokePoint, VectorStroke } from '../types';
import { buildStrokeOutline } from './inkMath';

/**
 * Resolves semantic ink colors for Dark Paper mode (CUJ 2):
 * Default near-black ink inverts cleanly to crisp off-white on dark paper,
 * while colored inks and highlighters retain their hue.
 */
export function resolveStrokeColor(
  color: string,
  paperTheme: PaperTheme,
  tool: 'pen' | 'highlighter'
): string {
  if (tool === 'highlighter') return color;
  // Imported archives are not validated: ink without a color must not take the renderer down
  if (typeof color !== 'string') return paperTheme === 'dark' ? '#f2efe9' : '#18181b';
  const normalized = color.toLowerCase();
  if (paperTheme === 'dark') {
    if (normalized === '#18181b' || normalized === '#111827' || normalized === '#000000' || normalized === '#1e2430') {
      return '#f2efe9';
    }
  } else {
    if (normalized === '#f2efe9' || normalized === '#ffffff' || normalized === '#f3f4f6') {
      return '#18181b';
    }
  }
  return color;
}

/**
 * Draws a single vector stroke onto a 2D canvas context (main thread or OffscreenCanvas).
 * Uses variable-width ribbon outline for pressure-sensitive Pen strokes, and uniform-alpha
 * round-cap strokes for Highlighter.
 */
export function drawVectorStroke(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  stroke: {
    tool: 'pen' | 'highlighter';
    color: string;
    width: number;
    points: StrokePoint[];
  },
  paperTheme: PaperTheme,
  options?: {
    opacityMultiplier?: number;
    maxDtMs?: number;
    glowColor?: string;
  }
): void {
  let pts = stroke.points;
  if (options?.maxDtMs !== undefined) {
    pts = pts.filter((p) => p.dtMs <= options.maxDtMs!);
  }
  if (pts.length === 0) return;

  const resolvedColor = resolveStrokeColor(stroke.color, paperTheme, stroke.tool);
  const opacity = options?.opacityMultiplier ?? 1;

  ctx.save();
  if (stroke.tool === 'highlighter') {
    const baseHlAlpha = paperTheme === 'dark' ? 0.28 : 0.34;
    ctx.globalAlpha = baseHlAlpha * opacity;
    if (pts.length === 1) {
      ctx.fillStyle = resolvedColor;
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, Math.max(0, stroke.width * 0.5), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }
    ctx.strokeStyle = resolvedColor;
    ctx.lineWidth = stroke.width;
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    ctx.stroke();
    ctx.restore();
    return;
  }

  ctx.globalAlpha = opacity;
  if (options?.glowColor) {
    ctx.shadowColor = options.glowColor;
    ctx.shadowBlur = 8;
  }
  ctx.fillStyle = resolvedColor;

  if (pts.length === 1) {
    const r = Math.max(0.75, stroke.width * 0.45);
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  const { left, right } = buildStrokeOutline(pts, stroke.width, false);
  if (left.length === 0) {
    ctx.restore();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(left[0].x, left[0].y);
  for (let i = 1; i < left.length; i++) {
    ctx.lineTo(left[i].x, left[i].y);
  }
  for (let i = right.length - 1; i >= 0; i--) {
    ctx.lineTo(right[i].x, right[i].y);
  }
  ctx.closePath();
  ctx.fill();

  // Smooth round endcaps
  const startR = Math.max(0.5, Math.hypot(left[0].x - right[0].x, left[0].y - right[0].y) * 0.5);
  const endIdx = left.length - 1;
  const endR = Math.max(
    0.5,
    Math.hypot(left[endIdx].x - right[endIdx].x, left[endIdx].y - right[endIdx].y) * 0.5
  );
  ctx.beginPath();
  ctx.arc(pts[0].x, pts[0].y, startR, 0, Math.PI * 2);
  ctx.arc(pts[pts.length - 1].x, pts[pts.length - 1].y, endR, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

interface PxBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Tessellated geometry of a committed pen stroke, in page points. */
interface PenGeometry extends PxBounds {
  width: number;
  pointCount: number;
  /** Closed ribbon polygon as x,y pairs (Canvas path coordinates are float32 anyway); null for a dot. */
  outline: Float32Array | null;
  startX: number;
  startY: number;
  startR: number;
  endX: number;
  endY: number;
  endR: number;
}

// Committed strokes are immutable (edits always build a new points array), so their outline is reused
// across redraws. Two WeakMap generations bound the memory: once the young one holds ~20 MB it becomes
// the old one, and entries not drawn again before the next rotation are dropped.
const PEN_GEOMETRY_GENERATION_FLOATS = 5_000_000;
let youngPenGeometry = new WeakMap<StrokePoint[], PenGeometry>();
let oldPenGeometry = new WeakMap<StrokePoint[], PenGeometry>();
let youngPenGeometryFloats = 0;
// Bounds outlive evicted outlines so culling a partial repaint never re-tessellates the whole page
const penBounds = new WeakMap<StrokePoint[], PxBounds & { width: number; pointCount: number }>();

function buildPenGeometry(pts: StrokePoint[], width: number): PenGeometry {
  const first = pts[0];
  const last = pts[pts.length - 1];
  const geom: PenGeometry = {
    width,
    pointCount: pts.length,
    outline: null,
    startX: first.x,
    startY: first.y,
    startR: Math.max(0.75, width * 0.45),
    endX: last.x,
    endY: last.y,
    endR: 0,
    minX: 0,
    minY: 0,
    maxX: 0,
    maxY: 0,
  };
  if (pts.length > 1) {
    const { left, right } = buildStrokeOutline(pts, width, false);
    const n = left.length;
    const outline = new Float32Array((n + right.length) * 2);
    let o = 0;
    for (let i = 0; i < n; i++) {
      outline[o++] = left[i].x;
      outline[o++] = left[i].y;
    }
    for (let i = right.length - 1; i >= 0; i--) {
      outline[o++] = right[i].x;
      outline[o++] = right[i].y;
    }
    const e = n - 1;
    geom.outline = outline;
    geom.startR = Math.max(0.5, Math.hypot(left[0].x - right[0].x, left[0].y - right[0].y) * 0.5);
    geom.endR = Math.max(0.5, Math.hypot(left[e].x - right[e].x, left[e].y - right[e].y) * 0.5);
  }
  geom.minX = Math.min(first.x - geom.startR, last.x - geom.endR);
  geom.minY = Math.min(first.y - geom.startR, last.y - geom.endR);
  geom.maxX = Math.max(first.x + geom.startR, last.x + geom.endR);
  geom.maxY = Math.max(first.y + geom.startR, last.y + geom.endR);
  if (geom.outline) {
    for (let i = 0; i < geom.outline.length; i += 2) {
      const x = geom.outline[i];
      const y = geom.outline[i + 1];
      if (x < geom.minX) geom.minX = x;
      if (x > geom.maxX) geom.maxX = x;
      if (y < geom.minY) geom.minY = y;
      if (y > geom.maxY) geom.maxY = y;
    }
  }
  return geom;
}

/** Cached geometry of a committed pen stroke with at least one point. Never pass an in-progress stroke. */
function getPenGeometry(stroke: VectorStroke): PenGeometry {
  const pts = stroke.points;
  let geom = youngPenGeometry.get(pts);
  if (geom && geom.width === stroke.width && geom.pointCount === pts.length) return geom;
  geom = oldPenGeometry.get(pts);
  if (!geom || geom.width !== stroke.width || geom.pointCount !== pts.length) {
    geom = buildPenGeometry(pts, stroke.width);
    const { minX, minY, maxX, maxY, width, pointCount } = geom;
    penBounds.set(pts, { minX, minY, maxX, maxY, width, pointCount });
  }
  youngPenGeometry.set(pts, geom);
  youngPenGeometryFloats += (geom.outline?.length ?? 0) + 32;
  if (youngPenGeometryFloats > PEN_GEOMETRY_GENERATION_FLOATS) {
    oldPenGeometry = youngPenGeometry;
    youngPenGeometry = new WeakMap();
    youngPenGeometryFloats = 0;
  }
  return geom;
}

function getPenBounds(stroke: VectorStroke): PxBounds {
  const b = penBounds.get(stroke.points);
  return b && b.width === stroke.width && b.pointCount === stroke.points.length
    ? b
    : getPenGeometry(stroke);
}

function fillPenGeometry(ctx: CanvasRenderingContext2D, geom: PenGeometry): void {
  const outline = geom.outline;
  ctx.beginPath();
  if (!outline) {
    ctx.arc(geom.startX, geom.startY, geom.startR, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.moveTo(outline[0], outline[1]);
  for (let i = 2; i < outline.length; i += 2) {
    ctx.lineTo(outline[i], outline[i + 1]);
  }
  ctx.closePath();
  ctx.fill();

  // Smooth round endcaps
  ctx.beginPath();
  ctx.arc(geom.startX, geom.startY, geom.startR, 0, Math.PI * 2);
  ctx.arc(geom.endX, geom.endY, geom.endR, 0, Math.PI * 2);
  ctx.fill();
}

/** Integer device-pixel rectangle. */
interface PxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a dry canvas currently shows, so the next render can repaint only what changed. */
interface DryLayerState {
  strokes: VectorStroke[];
  /** Per-stroke opacity, parallel to `strokes`; null when every stroke is opaque. */
  alphas: number[] | null;
  scale: number;
  paperTheme: PaperTheme;
}

const dryLayerStates = new WeakMap<HTMLCanvasElement, DryLayerState>();
const lossWatched = new WeakSet<HTMLCanvasElement>();

/** Makes the next render of a dry canvas a full one, whatever it is believed to show. */
export function forgetDryLayer(canvas: HTMLCanvasElement): void {
  dryLayerStates.delete(canvas);
}

/** A lost backing store (GPU or memory pressure) comes back blank: the next render must be a full one. */
function watchContextLoss(canvas: HTMLCanvasElement): void {
  if (lossWatched.has(canvas)) return;
  lossWatched.add(canvas);
  const forget = () => forgetDryLayer(canvas);
  canvas.addEventListener?.('contextlost', forget);
  canvas.addEventListener?.('contextrestored', forget);
}

/**
 * Strokes whose pixels differ between two renders of a layer, or null when strokes kept by both
 * changed their relative order (which matters wherever they overlap).
 */
function changedStrokes(prev: DryLayerState, next: DryLayerState): VectorStroke[] | null {
  const a = prev.strokes;
  const b = next.strokes;
  const alphaOf = (state: DryLayerState, i: number) => (state.alphas ? state.alphas[i] : 1);
  let start = 0;
  const shared = Math.min(a.length, b.length);
  while (start < shared && a[start] === b[start] && alphaOf(prev, start) === alphaOf(next, start)) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (
    endA > start &&
    endB > start &&
    a[endA - 1] === b[endB - 1] &&
    alphaOf(prev, endA - 1) === alphaOf(next, endB - 1)
  ) {
    endA--;
    endB--;
  }

  const inB = new Set<VectorStroke>();
  for (let j = start; j < endB; j++) inB.add(b[j]);
  const changed: VectorStroke[] = [];
  let j = start;
  for (let i = start; i < endA; i++) {
    if (!inB.has(a[i])) {
      changed.push(a[i]);
      continue;
    }
    while (j < endB && b[j] !== a[i]) changed.push(b[j++]);
    if (j >= endB) return null;
    if (alphaOf(prev, i) !== alphaOf(next, j)) changed.push(b[j]);
    j++;
  }
  while (j < endB) changed.push(b[j++]);
  return changed;
}

/** Page-point bounds to device pixels, with room for antialiasing, clamped to the canvas. */
function toPxRect(b: PxBounds, scale: number, pxW: number, pxH: number): PxRect | null {
  // Unknown extent (damaged coordinates): treat it as covering everything, never as absent
  if (Number.isNaN(b.minX + b.minY) || Number.isNaN(b.maxX + b.maxY)) {
    return { x: 0, y: 0, w: pxW, h: pxH };
  }
  const x0 = Math.max(0, Math.floor(b.minX * scale) - 2);
  const y0 = Math.max(0, Math.floor(b.minY * scale) - 2);
  const x1 = Math.min(pxW, Math.ceil(b.maxX * scale) + 2);
  const y1 = Math.min(pxH, Math.ceil(b.maxY * scale) + 2);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

function rectsOverlap(a: PxRect, b: PxRect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function unionBounds(
  strokes: VectorStroke[],
  boundsOf: (stroke: VectorStroke) => PxBounds
): PxBounds {
  const out = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const stroke of strokes) {
    if (stroke.points.length === 0) continue;
    const b = boundsOf(stroke);
    // Math.min/max rather than comparisons: they carry a NaN through to toPxRect
    out.minX = Math.min(out.minX, b.minX);
    out.minY = Math.min(out.minY, b.minY);
    out.maxX = Math.max(out.maxX, b.maxX);
    out.maxY = Math.max(out.maxY, b.maxY);
  }
  return out;
}

function clipToRect(ctx: CanvasRenderingContext2D, r: PxRect): void {
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.clip();
}

const SCRATCH_IDLE_RELEASE_MS = 8000;
let sharedHighlighterScratch: HTMLCanvasElement | null = null;
let scratchReleaseTimer: ReturnType<typeof setTimeout> | undefined;

/** Shared scratch of at least pxW x pxH; callers must clear the area they use. */
function getHighlighterScratch(pxW: number, pxH: number): HTMLCanvasElement {
  if (!sharedHighlighterScratch) {
    sharedHighlighterScratch = document.createElement('canvas');
  }
  const scratch = sharedHighlighterScratch;
  if (scratch.width < pxW || scratch.height < pxH) {
    scratch.width = pxW;
    scratch.height = pxH;
  }
  // A full-page backing store is ~18 MB: do not hold it against iPad's canvas memory limit when idle
  clearTimeout(scratchReleaseTimer);
  scratchReleaseTimer = setTimeout(() => {
    scratch.width = 1;
    scratch.height = 1;
  }, SCRATCH_IDLE_RELEASE_MS);
  return scratch;
}

function dropHighlighterScratch(): void {
  if (!sharedHighlighterScratch) return;
  sharedHighlighterScratch.width = 0;
  sharedHighlighterScratch.height = 0;
  sharedHighlighterScratch = null;
  clearTimeout(scratchReleaseTimer);
}

function highlighterBounds(stroke: VectorStroke): PxBounds {
  // Damaged imports can lack a usable width; the canvas then draws with some other line width
  const r = stroke.width > 0 ? stroke.width * 0.5 : Infinity;
  const out = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const p of stroke.points) {
    if (p.x - r < out.minX) out.minX = p.x - r;
    if (p.y - r < out.minY) out.minY = p.y - r;
    if (p.x + r > out.maxX) out.maxX = p.x + r;
    if (p.y + r > out.maxY) out.maxY = p.y + r;
  }
  return out;
}

function groupByColor(strokes: VectorStroke[]): Map<string, VectorStroke[]> {
  const byColor = new Map<string, VectorStroke[]>();
  for (const s of strokes) {
    const list = byColor.get(s.color);
    if (list) list.push(s);
    else byColor.set(s.color, [s]);
  }
  return byColor;
}

/** Colour groups composite in first-use order, so a partial repaint is only valid if that order holds. */
function sameColorOrder(prev: Map<string, unknown>, next: Map<string, unknown>): boolean {
  const a = [...prev.keys()].filter((c) => next.has(c));
  const b = [...next.keys()].filter((c) => prev.has(c));
  return a.every((c, i) => c === b[i]);
}

/**
 * Renders a page's dry Highlighter layer with single-layer non-darkening semantics (FR-INK-02):
 * Each color group is rendered at full alpha into a shared scratch buffer and composited once,
 * so overlapping passes never darken or muddy underlying dark ink / PDF text.
 * Returns false when the browser refused a 2D context (memory pressure) and nothing was drawn.
 */
export function renderDryHighlighterLayer(
  canvas: HTMLCanvasElement,
  strokes: VectorStroke[],
  widthPt: number,
  heightPt: number,
  scale: number,
  paperTheme: PaperTheme,
  hiddenIds?: Set<string>
): boolean {
  const highlighters = strokes.filter(
    (s) => s.tool === 'highlighter' && (!hiddenIds || hiddenIds.size === 0 || !hiddenIds.has(s.id))
  );
  watchContextLoss(canvas);
  const prev = dryLayerStates.get(canvas);
  dryLayerStates.delete(canvas);
  if (highlighters.length === 0) {
    if (canvas.width !== 1 || canvas.height !== 1) {
      canvas.width = 1;
      canvas.height = 1;
    } else {
      canvas.getContext('2d')?.clearRect(0, 0, 1, 1);
    }
    return true;
  }

  // Group by color so repeated passes of the same highlighter color stay single-layer flat alpha
  const byColor = groupByColor(highlighters);
  const next: DryLayerState = { strokes: highlighters, alphas: null, scale, paperTheme };
  // `|| 1`: a damaged page without dimensions yields NaN, which a canvas turns into a size of 0,
  // and drawing a 0-size scratch buffer throws
  const pxW = Math.max(1, Math.round(widthPt * scale)) || 1;
  const pxH = Math.max(1, Math.round(heightPt * scale)) || 1;
  let region: PxRect | null = { x: 0, y: 0, w: pxW, h: pxH };
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  } else if (
    prev &&
    prev.scale === scale &&
    prev.paperTheme === paperTheme &&
    sameColorOrder(groupByColor(prev.strokes), byColor)
  ) {
    const changed = changedStrokes(prev, next);
    if (changed) region = toPxRect(unionBounds(changed, highlighterBounds), scale, pxW, pxH);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  if (sharedHighlighterScratch?.getContext('2d')?.isContextLost?.()) {
    // Compositing a dead scratch buffer would paint nothing and still look like a success. Its
    // restore event is not tied to the page canvases, so start over with a new one on the retry.
    dropHighlighterScratch();
    return false;
  }
  if (!region) {
    dryLayerStates.set(canvas, next);
    return true;
  }
  ctx.clearRect(region.x, region.y, region.w, region.h);

  const scratch = getHighlighterScratch(pxW, pxH);
  const sctx = scratch.getContext('2d');
  if (!sctx) {
    dropHighlighterScratch();
    return false;
  }
  dryLayerStates.set(canvas, next);

  for (const [color, group] of byColor.entries()) {
    // Clear and composite only the part of the page this colour covers inside the repainted region
    const cover = toPxRect(unionBounds(group, highlighterBounds), scale, pxW, pxH);
    if (!cover || !rectsOverlap(cover, region)) continue;
    const x = Math.max(cover.x, region.x);
    const y = Math.max(cover.y, region.y);
    const w = Math.min(cover.x + cover.w, region.x + region.w) - x;
    const h = Math.min(cover.y + cover.h, region.y + region.h) - y;
    const area: PxRect = { x, y, w, h };

    sctx.clearRect(x, y, w, h);
    sctx.save();
    clipToRect(sctx, area);
    sctx.scale(scale, scale);
    sctx.strokeStyle = color;
    sctx.fillStyle = color;
    sctx.lineCap = 'butt';
    sctx.lineJoin = 'round';
    for (const stroke of group) {
      const pts = stroke.points;
      if (pts.length === 0) continue;
      const r = toPxRect(highlighterBounds(stroke), scale, pxW, pxH);
      if (!r || !rectsOverlap(r, area)) continue;
      sctx.beginPath();
      if (pts.length === 1) {
        sctx.arc(pts[0].x, pts[0].y, Math.max(0, stroke.width * 0.5), 0, Math.PI * 2);
        sctx.fill();
        continue;
      }
      sctx.lineWidth = stroke.width;
      sctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) {
        sctx.lineTo(pts[i].x, pts[i].y);
      }
      sctx.stroke();
    }
    sctx.restore();

    ctx.save();
    ctx.globalAlpha = paperTheme === 'dark' ? 0.28 : 0.34;
    ctx.drawImage(scratch, x, y, w, h, x, y, w, h);
    ctx.restore();
  }
  return true;
}

/**
 * Appends a single newly committed Pen stroke onto an initialized Dry Pen layer in O(1) time,
 * avoiding O(N) full-page clearing and Barry-Goldman Catmull-Rom re-tessellation on every pen lift.
 */
export function appendDryPenStroke(
  canvas: HTMLCanvasElement,
  stroke: VectorStroke,
  widthPt: number,
  heightPt: number,
  scale: number,
  paperTheme: PaperTheme
): boolean {
  if (stroke.tool !== 'pen') return false;
  const state = dryLayerStates.get(canvas);
  const pxW = Math.max(1, Math.round(widthPt * scale)) || 1;
  const pxH = Math.max(1, Math.round(heightPt * scale)) || 1;
  if (canvas.width !== pxW || canvas.height !== pxH) {
    return false;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  ctx.save();
  ctx.scale(scale, scale);
  if (stroke.points.length > 0) {
    ctx.fillStyle = resolveStrokeColor(stroke.color, paperTheme, 'pen');
    fillPenGeometry(ctx, getPenGeometry(stroke));
  }
  ctx.restore();
  if (state && state.scale === scale && state.paperTheme === paperTheme) {
    state.strokes.push(stroke);
    state.alphas?.push(1);
  } else {
    dryLayerStates.delete(canvas);
  }
  return true;
}

/**
 * Strokes not yet finished at the replay position are ghosted; the active one's progress is
 * animated at 120 FPS on the Wet OffscreenCanvas.
 */
function dryPenOpacity(
  stroke: VectorStroke,
  replaySessionId: string | null | undefined,
  replayTimeMs = 0
): number {
  if (
    !replaySessionId ||
    stroke.audioSessionId !== replaySessionId ||
    stroke.startAudioMs === undefined
  ) {
    return 1;
  }
  if (replayTimeMs < stroke.startAudioMs) return 0.22;
  return stroke.endAudioMs !== undefined && replayTimeMs <= stroke.endAudioMs ? 0.22 : 1;
}

/**
 * Renders a page's dry Pen layer with optional audio replay ghosting.
 * Returns false when the browser refused a 2D context (memory pressure) and nothing was drawn.
 */
export function renderDryPenLayer(
  canvas: HTMLCanvasElement,
  strokes: VectorStroke[],
  widthPt: number,
  heightPt: number,
  scale: number,
  paperTheme: PaperTheme,
  options?: {
    hiddenIds?: Set<string>;
    replaySessionId?: string | null;
    replayTimeMs?: number;
  }
): boolean {
  const penStrokes = strokes.filter(
    (s) => s.tool === 'pen' && (!options?.hiddenIds || !options.hiddenIds.has(s.id))
  );
  watchContextLoss(canvas);
  const prev = dryLayerStates.get(canvas);
  dryLayerStates.delete(canvas);
  if (penStrokes.length === 0) {
    if (canvas.width !== 1 || canvas.height !== 1) {
      canvas.width = 1;
      canvas.height = 1;
    } else {
      canvas.getContext('2d')?.clearRect(0, 0, 1, 1);
    }
    return true;
  }

  const next: DryLayerState = {
    strokes: penStrokes,
    alphas: options?.replaySessionId
      ? penStrokes.map((s) => dryPenOpacity(s, options.replaySessionId, options.replayTimeMs))
      : null,
    scale,
    paperTheme,
  };
  const pxW = Math.max(1, Math.round(widthPt * scale)) || 1;
  const pxH = Math.max(1, Math.round(heightPt * scale)) || 1;
  let region: PxRect | null = { x: 0, y: 0, w: pxW, h: pxH };
  let partial = false;
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  } else if (prev && prev.scale === scale && prev.paperTheme === paperTheme) {
    // Undo, erase and replay ticks touch a few strokes: repaint only the area those cover
    const changed = changedStrokes(prev, next);
    if (changed) {
      region = toPxRect(unionBounds(changed, getPenBounds), scale, pxW, pxH);
      partial = true;
    }
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  dryLayerStates.set(canvas, next);
  if (!region) return true;
  ctx.clearRect(region.x, region.y, region.w, region.h);

  ctx.save();
  if (partial) clipToRect(ctx, region);
  ctx.scale(scale, scale);
  // Canvas state only changes when the colour or opacity does, not once per stroke
  let color: string | null = null;
  let alpha = 1;
  for (let i = 0; i < penStrokes.length; i++) {
    const stroke = penStrokes[i];
    if (stroke.points.length === 0) continue;
    if (partial) {
      const r = toPxRect(getPenBounds(stroke), scale, pxW, pxH);
      if (!r || !rectsOverlap(r, region)) continue;
    }
    if (stroke.color !== color) {
      color = stroke.color;
      ctx.fillStyle = resolveStrokeColor(color, paperTheme, 'pen');
    }
    const strokeAlpha = next.alphas ? next.alphas[i] : 1;
    if (strokeAlpha !== alpha) {
      alpha = strokeAlpha;
      ctx.globalAlpha = alpha;
    }
    fillPenGeometry(ctx, getPenGeometry(stroke));
  }
  ctx.restore();
  return true;
}
