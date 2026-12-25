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
      ctx.arc(pts[0].x, pts[0].y, stroke.width * 0.5, 0, Math.PI * 2);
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
// across redraws. Two WeakMap generations bound the memory: once the young one holds ~10 MB it becomes
// the old one, and entries not drawn again before the next rotation are dropped.
const PEN_GEOMETRY_GENERATION_FLOATS = 2_500_000;
let youngPenGeometry = new WeakMap<StrokePoint[], PenGeometry>();
let oldPenGeometry = new WeakMap<StrokePoint[], PenGeometry>();
let youngPenGeometryFloats = 0;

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

let sharedHighlighterScratch: HTMLCanvasElement | null = null;

function getHighlighterScratch(pxW: number, pxH: number): HTMLCanvasElement {
  if (!sharedHighlighterScratch) {
    sharedHighlighterScratch = document.createElement('canvas');
  }
  if (sharedHighlighterScratch.width !== pxW || sharedHighlighterScratch.height !== pxH) {
    sharedHighlighterScratch.width = pxW;
    sharedHighlighterScratch.height = pxH;
  }
  return sharedHighlighterScratch;
}

/**
 * Renders a page's dry Highlighter layer with single-layer non-darkening semantics (FR-INK-02):
 * Each color group is rendered at full alpha into a shared scratch buffer and composited once,
 * so overlapping passes never darken or muddy underlying dark ink / PDF text.
 */
export function renderDryHighlighterLayer(
  canvas: HTMLCanvasElement,
  strokes: VectorStroke[],
  widthPt: number,
  heightPt: number,
  scale: number,
  paperTheme: PaperTheme,
  hiddenIds?: Set<string>
): void {
  const highlighters = strokes.filter(
    (s) => s.tool === 'highlighter' && (!hiddenIds || hiddenIds.size === 0 || !hiddenIds.has(s.id))
  );
  if (highlighters.length === 0) {
    if (canvas.width !== 1 || canvas.height !== 1) {
      canvas.width = 1;
      canvas.height = 1;
    } else {
      canvas.getContext('2d')?.clearRect(0, 0, 1, 1);
    }
    return;
  }

  const pxW = Math.max(1, Math.round(widthPt * scale));
  const pxH = Math.max(1, Math.round(heightPt * scale));
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, pxW, pxH);

  // Group by color so repeated passes of the same highlighter color stay single-layer flat alpha
  const byColor = new Map<string, VectorStroke[]>();
  for (const s of highlighters) {
    const list = byColor.get(s.color) ?? [];
    list.push(s);
    byColor.set(s.color, list);
  }

  const scratch = getHighlighterScratch(pxW, pxH);
  const sctx = scratch.getContext('2d');
  if (!sctx) return;

  for (const [color, group] of byColor.entries()) {
    sctx.clearRect(0, 0, pxW, pxH);
    sctx.save();
    sctx.scale(scale, scale);
    sctx.strokeStyle = color;
    sctx.fillStyle = color;
    sctx.lineCap = 'butt';
    sctx.lineJoin = 'round';
    for (const stroke of group) {
      if (stroke.points.length === 0) continue;
      if (stroke.points.length === 1) {
        sctx.beginPath();
        sctx.arc(stroke.points[0].x, stroke.points[0].y, stroke.width * 0.5, 0, Math.PI * 2);
        sctx.fill();
        continue;
      }
      sctx.lineWidth = stroke.width;
      sctx.beginPath();
      sctx.moveTo(stroke.points[0].x, stroke.points[0].y);
      for (let i = 1; i < stroke.points.length; i++) {
        sctx.lineTo(stroke.points[i].x, stroke.points[i].y);
      }
      sctx.stroke();
    }
    sctx.restore();

    ctx.save();
    ctx.globalAlpha = paperTheme === 'dark' ? 0.28 : 0.34;
    ctx.drawImage(scratch, 0, 0);
    ctx.restore();
  }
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
  const pxW = Math.max(1, Math.round(widthPt * scale));
  const pxH = Math.max(1, Math.round(heightPt * scale));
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
): void {
  const penStrokes = strokes.filter(
    (s) => s.tool === 'pen' && (!options?.hiddenIds || !options.hiddenIds.has(s.id))
  );
  if (penStrokes.length === 0) {
    if (canvas.width !== 1 || canvas.height !== 1) {
      canvas.width = 1;
      canvas.height = 1;
    } else {
      canvas.getContext('2d')?.clearRect(0, 0, 1, 1);
    }
    return;
  }

  const pxW = Math.max(1, Math.round(widthPt * scale));
  const pxH = Math.max(1, Math.round(heightPt * scale));
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, pxW, pxH);

  ctx.save();
  ctx.scale(scale, scale);
  // Canvas state only changes when the colour or opacity does, not once per stroke
  let color: string | null = null;
  let alpha = 1;
  for (const stroke of penStrokes) {
    if (stroke.points.length === 0) continue;
    if (stroke.color !== color) {
      color = stroke.color;
      ctx.fillStyle = resolveStrokeColor(color, paperTheme, 'pen');
    }
    const strokeAlpha = dryPenOpacity(stroke, options?.replaySessionId, options?.replayTimeMs);
    if (strokeAlpha !== alpha) {
      alpha = strokeAlpha;
      ctx.globalAlpha = alpha;
    }
    fillPenGeometry(ctx, getPenGeometry(stroke));
  }
  ctx.restore();
}
