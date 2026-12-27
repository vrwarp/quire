/// <reference lib="webworker" />
import type { BBox, PaperTheme, StrokePoint, VectorStroke } from '../types';
import { drawVectorStroke, resolveStrokeColor } from '../engine/canvasRenderer';
import { strokeHalfWidth } from '../engine/inkMath';

/**
 * 120 Hz Dedicated InkRenderWorker (Single-Surface Desynchronized 2D OffscreenCanvas).
 *
 * Built directly on the proven single-canvas 2D OffscreenCanvas architecture (zero secondary
 * OffscreenCanvas `drawImage` -> `copyNativeImage()` readbacks, zero WebGL2 `surfaceBufferToImageBuffer`
 * IPC stalls, and zero microtask deferral), enhanced with:
 * - Delta point streaming (`wet-start` / `wet-append`) so `postMessage` payload is O(1).
 * - Tight dirty-rect `clearRect` (`lastDirtyRect`) instead of clearing the entire viewport.
 * - Incremental pen outline: an append only re-tessellates the last few vertices, however long
 *   the stroke already is.
 */

export type InkWorkerMessage =
  | {
      type: 'init';
      canvas: OffscreenCanvas;
      width: number;
      height: number;
      dpr: number;
    }
  | {
      type: 'resize';
      width: number;
      height: number;
      dpr: number;
    }
  | {
      type: 'wet-start';
      seq: number;
      tool: 'pen' | 'highlighter';
      color: string;
      width: number;
      paperTheme: PaperTheme;
      offsetX: number;
      offsetY: number;
      zoom: number;
      point: StrokePoint;
      /** Wall clock, set only while an input trace is recorded: late paints are then reported. */
      sentAt?: number;
    }
  | {
      type: 'wet-append';
      seq: number;
      offsetX: number;
      offsetY: number;
      zoom: number;
      newPoints: StrokePoint[];
      predicted: StrokePoint[];
      sentAt?: number;
    }
  | {
      type: 'wet-trim';
      seq: number;
      offsetX: number;
      offsetY: number;
      zoom: number;
    }
  | {
      type: 'eraser-cursor';
      offsetX: number;
      offsetY: number;
      zoom: number;
      x: number;
      y: number;
      radiusPt: number;
    }
  | {
      type: 'lasso-overlay';
      offsetX: number;
      offsetY: number;
      zoom: number;
      paperTheme: PaperTheme;
      polygon: Array<{ x: number; y: number }>;
      bbox: BBox | null;
      liftedStrokes: VectorStroke[];
      dx: number;
      dy: number;
      scale: number;
      anchorX: number;
      anchorY: number;
    }
  | {
      type: 'replay-frame';
      offsetX: number;
      offsetY: number;
      zoom: number;
      paperTheme: PaperTheme;
      activeStrokes: Array<{ stroke: VectorStroke; elapsedDtMs: number }>;
    }
  | { type: 'clear'; seq?: number };

type EraserCursorMessage = Extract<InkWorkerMessage, { type: 'eraser-cursor' }>;
type LassoOverlayMessage = Extract<InkWorkerMessage, { type: 'lasso-overlay' }>;
type ReplayFrameMessage = Extract<InkWorkerMessage, { type: 'replay-frame' }>;

interface DirtyRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let dpr = 1;
let cssWidth = 1;
let cssHeight = 1;

// Active Wet Stroke State
let activeSeq = 0;
let wetTool: 'pen' | 'highlighter' = 'pen';
let wetColor = '#18181b';
let wetWidth = 2.8;
let wetPaperTheme: PaperTheme = 'cream';
let wetPoints: StrokePoint[] = [];
let wetMinX = Infinity;
let wetMinY = Infinity;
let wetMaxX = -Infinity;
let wetMaxY = -Infinity;
let wetVisible = false;
let wetOffsetX = 0;
let wetOffsetY = 0;
let wetZoom = 1;
let wetPredicted: StrokePoint[] = [];

// Other elements sharing the surface with the wet stroke until the next clear
let overlay: EraserCursorMessage | LassoOverlayMessage | null = null;
let replay: ReplayFrameMessage | null = null;

let lastDirtyRect: DirtyRect | null = null;
let fullSurfaceDirty = false;

// A very long stroke or a page-sized lasso selection can cost more than one 120 Hz frame to paint.
// Painting once per message would then grow the queue without bound: ink trails seconds behind the
// pen and stays on screen long after lift. While over budget, queued messages share one paint.
const PAINT_BUDGET_MS = 8;
let lastPaintMs = 0;
let prevPaintMs = 0;
let catchUpTimer = 0;

/** Ink on screen later than this after the main thread sent it is reported to the input trace. */
const LATE_INK_MS = 25;
/** `sentAt` of the oldest ink not painted yet, 0 when untracked. */
let unpaintedSince = 0;

/** Present times of the last second as a ring (240 Hz worst case fits comfortably). */
const PRESENT_RING = 512;
const TELEMETRY_EVERY = 12;
const presentTimes = new Float64Array(PRESENT_RING);
let presentHead = 0;
let presentCount = 0;
let presentsUntilTelemetry = 0;

function recordPresent(startAt: number) {
  const now = performance.now();
  presentTimes[(presentHead + presentCount) % PRESENT_RING] = now;
  if (presentCount < PRESENT_RING) presentCount++;
  else presentHead = (presentHead + 1) % PRESENT_RING;
  while (presentCount > 0 && now - presentTimes[presentHead] > 1000) {
    presentHead = (presentHead + 1) % PRESENT_RING;
    presentCount--;
  }
  // Count presents, not the window length: at a steady rate the length stops changing, so a
  // test on it reports either never or on every single frame.
  if (presentsUntilTelemetry > 0) {
    presentsUntilTelemetry--;
    return;
  }
  presentsUntilTelemetry = TELEMETRY_EVERY - 1;
  self.postMessage({
    type: 'telemetry',
    fps: presentCount,
    renderMs: Number(Math.max(0.1, now - startAt).toFixed(2)),
  });
}

function resizeBackingStore(w: number, h: number, nextDpr: number) {
  cssWidth = Math.max(1, w);
  cssHeight = Math.max(1, h);
  dpr = Math.max(1, nextDpr);
  if (!canvas) return;
  const pxW = Math.max(1, Math.round(cssWidth * dpr));
  const pxH = Math.max(1, Math.round(cssHeight * dpr));
  // A resize that rounds to the same backing store wipes nothing, so what is on screen is still
  // dirty: forgetting it here would leave that ink behind as a ghost no later clear can remove.
  if (canvas.width === pxW && canvas.height === pxH) return;
  canvas.width = pxW;
  canvas.height = pxH;
  lastDirtyRect = null;
  fullSurfaceDirty = false;
  // Resizing wiped the surface. The main thread only posts again on the next pointer event, and
  // strokes lifted by the lasso are not drawn anywhere else, so bring the content back now.
  if (wetVisible || overlay || replay) requestPaint();
}

function clearPreviousDirty() {
  if (!ctx || !canvas) return;
  if (fullSurfaceDirty) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    fullSurfaceDirty = false;
    lastDirtyRect = null;
    return;
  }
  if (lastDirtyRect) {
    ctx.clearRect(lastDirtyRect.x, lastDirtyRect.y, lastDirtyRect.w, lastDirtyRect.h);
    lastDirtyRect = null;
  }
}

/** Several elements can share one frame, so their bounds add up until the next clear. */
function markDirty(rect: DirtyRect | null) {
  if (!rect) return;
  if (!lastDirtyRect) {
    lastDirtyRect = rect;
    return;
  }
  const x = Math.min(lastDirtyRect.x, rect.x);
  const y = Math.min(lastDirtyRect.y, rect.y);
  const x1 = Math.max(lastDirtyRect.x + lastDirtyRect.w, rect.x + rect.w);
  const y1 = Math.max(lastDirtyRect.y + lastDirtyRect.h, rect.y + rect.h);
  lastDirtyRect = { x, y, w: x1 - x, h: y1 - y };
}

function expandWetBounds(pt: StrokePoint) {
  if (pt.x < wetMinX) wetMinX = pt.x;
  if (pt.y < wetMinY) wetMinY = pt.y;
  if (pt.x > wetMaxX) wetMaxX = pt.x;
  if (pt.y > wetMaxY) wetMaxY = pt.y;
}

function computeDirtyRect(
  predicted: StrokePoint[],
  offsetX: number,
  offsetY: number,
  zoom: number
): DirtyRect | null {
  if (!canvas || wetPoints.length === 0) return null;
  let minX = wetMinX;
  let minY = wetMinY;
  let maxX = wetMaxX;
  let maxY = wetMaxY;
  for (let i = 0; i < predicted.length; i++) {
    const p = predicted[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const padPx = Math.ceil((wetWidth * zoom + 8) * dpr);
  const x0 = Math.max(0, Math.floor((offsetX + minX * zoom) * dpr) - padPx);
  const y0 = Math.max(0, Math.floor((offsetY + minY * zoom) * dpr) - padPx);
  const x1 = Math.min(canvas.width, Math.ceil((offsetX + maxX * zoom) * dpr) + padPx);
  const y1 = Math.min(canvas.height, Math.ceil((offsetY + maxY * zoom) * dpr) + padPx);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Device-pixel bounds of the replayed strokes including their 8 px glow. */
function computeReplayDirtyRect(msg: ReplayFrameMessage): DirtyRect | null {
  if (!canvas) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxWidth = 0;
  let maxSeg = 0;
  for (const { stroke } of msg.activeStrokes) {
    if (stroke.width > maxWidth) maxWidth = stroke.width;
    for (let i = 0; i < stroke.points.length; i++) {
      const p = stroke.points[i];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
      if (i > 0) {
        const q = stroke.points[i - 1];
        const len = Math.hypot(p.x - q.x, p.y - q.y);
        if (len > maxSeg) maxSeg = len;
      }
    }
  }
  // The spline can bulge past its samples by a fraction of the segment (long snapped edges)
  const pad = Math.ceil(((maxWidth + maxSeg / 4) * msg.zoom + 24) * dpr);
  const x0 = Math.max(0, Math.floor((msg.offsetX + minX * msg.zoom) * dpr) - pad);
  const y0 = Math.max(0, Math.floor((msg.offsetY + minY * msg.zoom) * dpr) - pad);
  const x1 = Math.min(canvas.width, Math.ceil((msg.offsetX + maxX * msg.zoom) * dpr) + pad);
  const y1 = Math.min(canvas.height, Math.ceil((msg.offsetY + maxY * msg.zoom) * dpr) + pad);
  if (!(x1 > x0) || !(y1 > y0)) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Device-pixel bounds of the lasso marquee; the pad covers its 1.5 px line at miter limit 10. */
function computeMarqueeDirtyRect(msg: LassoOverlayMessage): DirtyRect | null {
  if (!canvas || msg.polygon.length < 2) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < msg.polygon.length; i++) {
    const p = msg.polygon[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const pad = Math.ceil(12 * dpr);
  const ox = msg.offsetX + msg.dx * msg.zoom;
  const oy = msg.offsetY + msg.dy * msg.zoom;
  const x0 = Math.max(0, Math.floor((ox + minX * msg.zoom) * dpr) - pad);
  const y0 = Math.max(0, Math.floor((oy + minY * msg.zoom) * dpr) - pad);
  const x1 = Math.min(canvas.width, Math.ceil((ox + maxX * msg.zoom) * dpr) + pad);
  const y1 = Math.min(canvas.height, Math.ceil((oy + maxY * msg.zoom) * dpr) + pad);
  if (!(x1 > x0) || !(y1 > y0)) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Pen outline cache for the active wet stroke: the same vertices as
 * `buildStrokeOutline(points, width, false)`, kept across appends. Appending a point only
 * affects the last two raw segments, so everything before them is final ("frozen").
 */
let denseX = new Float64Array(1024);
let denseY = new Float64Array(1024);
let densePressure = new Float64Array(1024);
let denseCount = 0;
let frozenSegs = 0;
let frozenDense = 0;

let leftX = new Float64Array(1024);
let leftY = new Float64Array(1024);
let rightX = new Float64Array(1024);
let rightY = new Float64Array(1024);
let vertCount = 0;
let frozenVertDense = 0;
let frozenVerts = 0;
let frozenTanX = 1;
let frozenTanY = 0;

function grow(arr: Float64Array<ArrayBuffer>): Float64Array<ArrayBuffer> {
  const next = new Float64Array(arr.length * 2);
  next.set(arr);
  return next;
}

function resetWetCache() {
  denseCount = 0;
  frozenSegs = 0;
  frozenDense = 0;
  vertCount = 0;
  frozenVertDense = 0;
  frozenVerts = 0;
  frozenTanX = 1;
  frozenTanY = 0;
}

function pushDense(x: number, y: number, pressure: number) {
  if (denseCount === denseX.length) {
    denseX = grow(denseX);
    denseY = grow(denseY);
    densePressure = grow(densePressure);
  }
  denseX[denseCount] = x;
  denseY[denseCount] = y;
  densePressure[denseCount] = pressure;
  denseCount++;
}

function pushVert(lx: number, ly: number, rx: number, ry: number) {
  if (vertCount === leftX.length) {
    leftX = grow(leftX);
    leftY = grow(leftY);
    rightX = grow(rightX);
    rightY = grow(rightY);
  }
  leftX[vertCount] = lx;
  leftY[vertCount] = ly;
  rightX[vertCount] = rx;
  rightY[vertCount] = ry;
  vertCount++;
}

const knotDelta = (len: number) => Math.max(1e-3, Math.sqrt(len));

/** One segment of `densifyStrokePoints(points, 3)`: everything after p1, up to and incl. p2. */
function densifySegment(
  p0: StrokePoint,
  p1: StrokePoint,
  p2: StrokePoint,
  p3: StrokePoint,
  isFirst: boolean,
  isLast: boolean
) {
  const segDx = p2.x - p1.x;
  const segDy = p2.y - p1.y;
  const segLen = Math.hypot(segDx, segDy);
  const steps = segLen < 2.2 ? 1 : Math.min(3, Math.ceil(segLen / 3.5));
  if (steps > 1) {
    const prevLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const nextLen = Math.hypot(p3.x - p2.x, p3.y - p2.y);
    const prevDot =
      isFirst || prevLen < 1e-4
        ? -1
        : ((p1.x - p0.x) * segDx + (p1.y - p0.y) * segDy) / (prevLen * segLen);
    const nextDot =
      isLast || nextLen < 1e-4
        ? -1
        : (segDx * (p3.x - p2.x) + segDy * (p3.y - p2.y)) / (segLen * nextLen);
    const sharpStart = isFirst || prevDot < 0.25;
    const sharpEnd = isLast || nextDot < 0.25;

    const t1 = sharpStart ? knotDelta(segLen) : knotDelta(prevLen);
    const t2 = t1 + knotDelta(segLen);
    const t3 = t2 + (sharpEnd ? knotDelta(segLen) : knotDelta(nextLen));
    const p0x = sharpStart ? p1.x - segDx : p0.x;
    const p0y = sharpStart ? p1.y - segDy : p0.y;
    const p3x = sharpEnd ? p2.x + segDx : p3.x;
    const p3y = sharpEnd ? p2.y + segDy : p3.y;

    for (let k = 1; k < steps; k++) {
      const frac = k / steps;
      const t = t1 + (t2 - t1) * frac;
      const a1x = ((t1 - t) / t1) * p0x + (t / t1) * p1.x;
      const a1y = ((t1 - t) / t1) * p0y + (t / t1) * p1.y;
      const a2x = ((t2 - t) / (t2 - t1)) * p1.x + ((t - t1) / (t2 - t1)) * p2.x;
      const a2y = ((t2 - t) / (t2 - t1)) * p1.y + ((t - t1) / (t2 - t1)) * p2.y;
      const a3x = ((t3 - t) / (t3 - t2)) * p2.x + ((t - t2) / (t3 - t2)) * p3x;
      const a3y = ((t3 - t) / (t3 - t2)) * p2.y + ((t - t2) / (t3 - t2)) * p3y;
      const b1x = ((t2 - t) / t2) * a1x + (t / t2) * a2x;
      const b1y = ((t2 - t) / t2) * a1y + (t / t2) * a2y;
      const b2x = ((t3 - t) / (t3 - t1)) * a2x + ((t - t1) / (t3 - t1)) * a3x;
      const b2y = ((t3 - t) / (t3 - t1)) * a2y + ((t - t1) / (t3 - t1)) * a3y;
      pushDense(
        ((t2 - t) / (t2 - t1)) * b1x + ((t - t1) / (t2 - t1)) * b2x,
        ((t2 - t) / (t2 - t1)) * b1y + ((t - t1) / (t2 - t1)) * b2y,
        p1.pressure + (p2.pressure - p1.pressure) * frac
      );
    }
  }
  pushDense(p2.x, p2.y, p2.pressure);
}

/** Brings the outline up to date with `wetPoints` + `predicted` (at least 3 points in all). */
function updateWetOutline(predicted: StrokePoint[]) {
  const committed = wetPoints.length;
  const total = committed + predicted.length;
  const at = (i: number) => (i < committed ? wetPoints[i] : predicted[i - committed]);

  denseCount = frozenDense;
  if (denseCount === 0) {
    pushDense(wetPoints[0].x, wetPoints[0].y, wetPoints[0].pressure);
    frozenDense = 1;
  }
  for (let i = frozenSegs; i < total - 1; i++) {
    const isLast = i + 2 >= total;
    densifySegment(
      at(Math.max(0, i - 1)),
      at(i),
      at(i + 1),
      at(isLast ? total - 1 : i + 2),
      i === 0,
      isLast
    );
    if (i + 2 < committed) {
      frozenSegs = i + 1;
      frozenDense = denseCount;
    }
  }

  vertCount = frozenVerts;
  let tanX = frozenTanX;
  let tanY = frozenTanY;
  // Vertices can only be frozen once the tangent leading points borrow is itself final
  let tanFinal = frozenVertDense > 0;
  if (frozenVertDense === 0) {
    tanX = 1;
    tanY = 0;
    for (let i = 0; i < denseCount - 1; i++) {
      const dx = denseX[i + 1] - denseX[i];
      const dy = denseY[i + 1] - denseY[i];
      const len = Math.hypot(dx, dy);
      if (len >= 1e-4) {
        tanX = dx / len;
        tanY = dy / len;
        tanFinal = i + 1 < frozenDense;
        break;
      }
    }
  }

  for (let i = frozenVertDense; i < denseCount; i++) {
    const x = denseX[i];
    const y = denseY[i];
    const hw = strokeHalfWidth(wetWidth, densePressure[i], false);
    let inX = 0;
    let inY = 0;
    let hasIn = false;
    let outX = 0;
    let outY = 0;
    let hasOut = false;
    if (i > 0) {
      const dx = x - denseX[i - 1];
      const dy = y - denseY[i - 1];
      const len = Math.hypot(dx, dy);
      if (len >= 1e-4) {
        inX = dx / len;
        inY = dy / len;
        hasIn = true;
      }
    }
    if (i + 1 < denseCount) {
      const dx = denseX[i + 1] - x;
      const dy = denseY[i + 1] - y;
      const len = Math.hypot(dx, dy);
      if (len >= 1e-4) {
        outX = dx / len;
        outY = dy / len;
        hasOut = true;
      }
    }
    if (!hasIn) {
      inX = hasOut ? outX : tanX;
      inY = hasOut ? outY : tanY;
    }
    if (!hasOut) {
      outX = inX;
      outY = inY;
    }
    tanX = outX;
    tanY = outY;

    const bx = -inY - outY;
    const by = inX + outX;
    const bLen = Math.hypot(bx, by);
    if (bLen < 0.25) {
      // Near-180 degree fold-back: rounded cap, as in buildStrokeOutline
      pushVert(x - inY * hw, y + inX * hw, x + inY * hw, y - inX * hw);
      pushVert(x + inX * hw, y + inY * hw, x + inX * hw, y + inY * hw);
      pushVert(x - outY * hw, y + outX * hw, x + outY * hw, y - outX * hw);
    } else {
      const nx = bx / bLen;
      const ny = by / bLen;
      const miterHw = hw / Math.max(0.65, ny * outX - nx * outY);
      pushVert(x + nx * miterHw, y + ny * miterHw, x - nx * miterHw, y - ny * miterHw);
    }
    if (tanFinal && i + 1 < frozenDense) {
      frozenVertDense = i + 1;
      frozenVerts = vertCount;
      frozenTanX = tanX;
      frozenTanY = tanY;
    }
  }
}

function drawWetPenOutline(c: OffscreenCanvasRenderingContext2D, tip: StrokePoint) {
  c.globalAlpha = 1;
  c.fillStyle = resolveStrokeColor(wetColor, wetPaperTheme, 'pen');
  c.beginPath();
  c.moveTo(leftX[0], leftY[0]);
  for (let i = 1; i < vertCount; i++) c.lineTo(leftX[i], leftY[i]);
  for (let i = vertCount - 1; i >= 0; i--) c.lineTo(rightX[i], rightY[i]);
  c.closePath();
  c.fill();

  const e = vertCount - 1;
  const startR = Math.max(0.5, Math.hypot(leftX[0] - rightX[0], leftY[0] - rightY[0]) * 0.5);
  const endR = Math.max(0.5, Math.hypot(leftX[e] - rightX[e], leftY[e] - rightY[e]) * 0.5);
  c.beginPath();
  c.arc(wetPoints[0].x, wetPoints[0].y, startR, 0, Math.PI * 2);
  c.arc(tip.x, tip.y, endR, 0, Math.PI * 2);
  c.fill();
}

function drawEraserCursor(msg: EraserCursorMessage) {
  if (!ctx || !canvas) return;
  const cx = msg.offsetX + msg.x * msg.zoom;
  const cy = msg.offsetY + msg.y * msg.zoom;
  const rCss = Math.max(4, msg.radiusPt * msg.zoom);

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.beginPath();
  ctx.arc(cx, cy, rCss, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(200, 90, 50, 0.12)';
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
  ctx.stroke();
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = 'rgba(24, 24, 27, 0.82)';
  ctx.stroke();
  ctx.restore();

  const padPx = Math.ceil((rCss + 6) * dpr);
  const x0 = Math.max(0, Math.floor(cx * dpr) - padPx);
  const y0 = Math.max(0, Math.floor(cy * dpr) - padPx);
  const x1 = Math.min(canvas.width, Math.ceil(cx * dpr) + padPx);
  const y1 = Math.min(canvas.height, Math.ceil(cy * dpr) + padPx);
  if (x1 > x0 && y1 > y0) markDirty({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
}

function drawLassoOverlay(msg: LassoOverlayMessage) {
  if (!ctx || !canvas) return;
  if (msg.liftedStrokes.length === 0) markDirty(computeMarqueeDirtyRect(msg));
  else fullSurfaceDirty = true;
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.translate(msg.offsetX, msg.offsetY);
  ctx.scale(msg.zoom, msg.zoom);

  if (msg.liftedStrokes.length > 0) {
    ctx.save();
    ctx.translate(msg.anchorX + msg.dx, msg.anchorY + msg.dy);
    ctx.scale(msg.scale, msg.scale);
    ctx.translate(-msg.anchorX, -msg.anchorY);
    for (const stroke of msg.liftedStrokes) {
      drawVectorStroke(ctx, stroke, msg.paperTheme);
    }
    ctx.restore();
  }

  const invZoom = 1 / Math.max(0.5, msg.zoom);

  if (msg.liftedStrokes.length > 0 && msg.bbox) {
    // Draw crisp selection bounding box + 4 corner resize handles
    const pad = 6 * invZoom;
    const minX = msg.anchorX + (msg.bbox.minX - msg.anchorX) * msg.scale + msg.dx - pad;
    const minY = msg.anchorY + (msg.bbox.minY - msg.anchorY) * msg.scale + msg.dy - pad;
    const maxX = msg.anchorX + (msg.bbox.maxX - msg.anchorX) * msg.scale + msg.dx + pad;
    const maxY = msg.anchorY + (msg.bbox.maxY - msg.anchorY) * msg.scale + msg.dy + pad;

    ctx.save();
    ctx.fillStyle = 'rgba(200, 90, 50, 0.06)';
    ctx.strokeStyle = '#c85a32';
    ctx.lineWidth = 1.5 * invZoom;
    ctx.setLineDash([5 * invZoom, 4 * invZoom]);
    ctx.beginPath();
    ctx.rect(minX, minY, maxX - minX, maxY - minY);
    ctx.fill();
    ctx.stroke();

    ctx.setLineDash([]);
    const handleR = 5.5 * invZoom;
    const corners = [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
    ];
    for (const c of corners) {
      ctx.beginPath();
      ctx.arc(c.x, c.y, handleR, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 1.8 * invZoom;
      ctx.strokeStyle = '#c85a32';
      ctx.stroke();
    }
    ctx.restore();
  } else if (msg.polygon.length >= 2) {
    ctx.save();
    ctx.translate(msg.dx, msg.dy);
    ctx.strokeStyle = '#c85a32';
    ctx.fillStyle = 'rgba(200, 90, 50, 0.08)';
    ctx.lineWidth = 1.5 * invZoom;
    ctx.setLineDash([5 * invZoom, 4 * invZoom]);
    ctx.beginPath();
    ctx.moveTo(msg.polygon[0].x, msg.polygon[0].y);
    for (let i = 1; i < msg.polygon.length; i++) {
      ctx.lineTo(msg.polygon[i].x, msg.polygon[i].y);
    }
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
}

function drawReplay(msg: ReplayFrameMessage) {
  if (!ctx || !canvas || msg.activeStrokes.length === 0) return;
  markDirty(computeReplayDirtyRect(msg));
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.translate(msg.offsetX, msg.offsetY);
  ctx.scale(msg.zoom, msg.zoom);

  for (const item of msg.activeStrokes) {
    drawVectorStroke(ctx, item.stroke, msg.paperTheme, {
      maxDtMs: item.elapsedDtMs,
      glowColor: 'rgba(200, 90, 50, 0.55)',
    });
  }

  ctx.restore();
}

function drawWetStroke() {
  if (!ctx || !canvas || wetPoints.length === 0) return;
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.translate(wetOffsetX, wetOffsetY);
  ctx.scale(wetZoom, wetZoom);

  const committed = wetPoints.length;
  if (wetTool === 'pen' && committed + wetPredicted.length >= 3) {
    updateWetOutline(wetPredicted);
    const last = wetPredicted[wetPredicted.length - 1] ?? wetPoints[committed - 1];
    drawWetPenOutline(ctx, last);
  } else {
    // Borrow the array for the transient tip rather than copying the whole stroke each frame
    for (let i = 0; i < wetPredicted.length; i++) wetPoints.push(wetPredicted[i]);
    drawVectorStroke(
      ctx,
      { tool: wetTool, color: wetColor, width: wetWidth, points: wetPoints },
      wetPaperTheme
    );
    wetPoints.length = committed;
  }

  markDirty(computeDirtyRect(wetPredicted, wetOffsetX, wetOffsetY, wetZoom));

  ctx.restore();
}

/** Repaints everything that shares the surface, so no element's frame wipes another one. */
function paintScene() {
  self.clearTimeout(catchUpTimer);
  catchUpTimer = 0;
  const t0 = performance.now();
  clearPreviousDirty();
  if (replay) drawReplay(replay);
  if (overlay?.type === 'lasso-overlay') drawLassoOverlay(overlay);
  else if (overlay) drawEraserCursor(overlay);
  if (wetVisible) drawWetStroke();
  prevPaintMs = lastPaintMs;
  lastPaintMs = performance.now() - t0;
  recordPresent(t0);
  if (unpaintedSince > 0) {
    const delayMs = Date.now() - unpaintedSince;
    unpaintedSince = 0;
    if (delayMs >= LATE_INK_MS) self.postMessage({ type: 'ink-late', delayMs, paintMs: lastPaintMs });
  }
}

/** Paints right away, or once after the already queued messages when painting cannot keep up. */
function requestPaint() {
  // During audio replay frames arrive on top of the pen's messages, so each gets half the budget
  const budgetMs = replay ? PAINT_BUDGET_MS / 2 : PAINT_BUDGET_MS;
  // One slow paint right after a cheap one is a hiccup (GC, cold code), not a scene too big to keep
  // up with: holding the next frame back for it would only add latency.
  if (lastPaintMs <= budgetMs || prevPaintMs <= budgetMs / 4) paintScene();
  else if (catchUpTimer === 0) catchUpTimer = self.setTimeout(paintScene, 0);
}

function renderWetFrame(
  offsetX: number,
  offsetY: number,
  zoom: number,
  predicted: StrokePoint[]
) {
  wetOffsetX = offsetX;
  wetOffsetY = offsetY;
  wetZoom = zoom;
  wetPredicted = predicted;
  wetVisible = true;
  requestPaint();
}

self.onmessage = (event: MessageEvent<InkWorkerMessage>) => {
  const msg = event.data;

  if (msg.type === 'init') {
    canvas = msg.canvas;
    ctx = canvas.getContext('2d', { desynchronized: true } as CanvasRenderingContext2DSettings);
    // Out of canvas memory: failing here makes the editor draw live ink on the main thread instead
    if (!ctx) throw new Error('2D context unavailable in the ink worker');
    // A fresh surface shows nothing yet
    overlay = null;
    replay = null;
    wetVisible = false;
    wetPoints = [];
    resetWetCache();
    lastDirtyRect = null;
    fullSurfaceDirty = false;
    lastPaintMs = prevPaintMs = 0;
    resizeBackingStore(msg.width, msg.height, msg.dpr);
    self.postMessage({ type: 'ready', backend: '2d-offscreen' });
    return;
  }

  if (msg.type === 'resize') {
    resizeBackingStore(msg.width, msg.height, msg.dpr);
    return;
  }

  if (!ctx || !canvas) return;

  if (msg.type === 'clear') {
    // Ignore delayed post-commit clear if a newer wet stroke has already started
    if (msg.seq !== undefined && msg.seq !== activeSeq) return;
    wetVisible = false;
    // A clear without seq only wipes the surface: the replay effect also posts one when playback
    // ends or the active page / zoom changes, possibly in the middle of a stroke. Keep the points,
    // so the next append for this seq (never sent once a stroke was cancelled) restores the ink.
    if (msg.seq !== undefined) {
      resetWetCache();
      wetPoints = [];
    } else {
      overlay = null;
      replay = null;
    }
    if (overlay || replay?.activeStrokes.length) paintScene();
    else clearPreviousDirty();
    return;
  }

  if (msg.type === 'wet-start') {
    activeSeq = msg.seq;
    resetWetCache();
    overlay = null;
    lastPaintMs = prevPaintMs = 0; // A new stroke is cheap again: its first dot must not wait
    wetTool = msg.tool;
    wetColor = msg.color;
    wetWidth = msg.width;
    wetPaperTheme = msg.paperTheme;
    wetPoints = [msg.point];
    unpaintedSince = msg.sentAt ?? 0;
    wetMinX = msg.point.x;
    wetMinY = msg.point.y;
    wetMaxX = msg.point.x;
    wetMaxY = msg.point.y;
    renderWetFrame(msg.offsetX, msg.offsetY, msg.zoom, []);
    return;
  }

  if (msg.type === 'wet-append') {
    if (msg.seq !== activeSeq || wetPoints.length === 0) return;
    if (unpaintedSince === 0) unpaintedSince = msg.sentAt ?? 0;
    for (let i = 0; i < msg.newPoints.length; i++) {
      const p = msg.newPoints[i];
      wetPoints.push(p);
      expandWetBounds(p);
    }
    renderWetFrame(msg.offsetX, msg.offsetY, msg.zoom, msg.predicted);
    return;
  }

  if (msg.type === 'wet-trim') {
    if (msg.seq !== activeSeq || wetPoints.length === 0) return;
    renderWetFrame(msg.offsetX, msg.offsetY, msg.zoom, []);
    return;
  }

  if (msg.type === 'replay-frame') {
    const wasBlank = !replay?.activeStrokes.length;
    replay = msg;
    if (msg.activeStrokes.length === 0) {
      // Most of a recording has no stroke in progress: leave the surface alone so playback does
      // not re-present (and re-composite) an unchanged layer ~120 times a second.
      if (wasBlank) return;
      if (!wetVisible && !overlay) {
        clearPreviousDirty();
        return;
      }
    }
    requestPaint();
    return;
  }

  // Eraser ring or lasso: takes the surface over from a finished or cancelled stroke
  overlay = msg;
  wetVisible = false;
  requestPaint();
};
