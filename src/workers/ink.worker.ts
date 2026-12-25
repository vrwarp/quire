/// <reference lib="webworker" />
import type { BBox, PaperTheme, StrokePoint, VectorStroke } from '../types';
import { drawVectorStroke } from '../engine/canvasRenderer';

/**
 * 120 Hz Dedicated InkRenderWorker (Single-Surface Desynchronized 2D OffscreenCanvas).
 *
 * Built directly on the proven single-canvas 2D OffscreenCanvas architecture (zero secondary
 * OffscreenCanvas `drawImage` -> `copyNativeImage()` readbacks, zero WebGL2 `surfaceBufferToImageBuffer`
 * IPC stalls, and zero microtask deferral), enhanced with:
 * - Delta point streaming (`wet-start` / `wet-append`) so `postMessage` payload is O(1).
 * - Tight dirty-rect `clearRect` (`lastDirtyRect`) instead of clearing the entire viewport.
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
    }
  | {
      type: 'wet-append';
      seq: number;
      offsetX: number;
      offsetY: number;
      zoom: number;
      newPoints: StrokePoint[];
      predicted: StrokePoint[];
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
let catchUpTimer = 0;

const presentTimestamps: number[] = [];

function recordPresent(startAt: number) {
  const now = performance.now();
  presentTimestamps.push(now);
  while (presentTimestamps.length > 0 && now - presentTimestamps[0] > 1000) {
    presentTimestamps.shift();
  }
  const latencyMs = Math.max(0.1, now - startAt);
  if (presentTimestamps.length % 12 === 1) {
    self.postMessage({
      type: 'telemetry',
      fps: presentTimestamps.length,
      renderMs: Number(latencyMs.toFixed(2)),
    });
  }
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
  lastDirtyRect = x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

function drawLassoOverlay(msg: LassoOverlayMessage) {
  if (!ctx || !canvas) return;
  fullSurfaceDirty = true;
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
  if (!ctx || !canvas) return;
  fullSurfaceDirty = true;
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

  const combinedPoints =
    wetPredicted.length > 0 ? [...wetPoints, ...wetPredicted] : wetPoints;

  drawVectorStroke(
    ctx,
    {
      tool: wetTool,
      color: wetColor,
      width: wetWidth,
      points: combinedPoints,
    },
    wetPaperTheme
  );

  lastDirtyRect = computeDirtyRect(wetPredicted, wetOffsetX, wetOffsetY, wetZoom);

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
  lastPaintMs = performance.now() - t0;
  recordPresent(t0);
}

/** Paints right away, or once after the already queued messages when painting cannot keep up. */
function requestPaint() {
  // During audio replay frames arrive on top of the pen's messages, so each gets half the budget
  const budgetMs = replay ? PAINT_BUDGET_MS / 2 : PAINT_BUDGET_MS;
  if (lastPaintMs <= budgetMs) paintScene();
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
      wetPoints = [];
    } else {
      overlay = null;
      replay = null;
    }
    if (overlay || replay) paintScene();
    else clearPreviousDirty();
    return;
  }

  if (msg.type === 'wet-start') {
    activeSeq = msg.seq;
    overlay = null;
    lastPaintMs = 0; // A new stroke is cheap again: its first dot must not wait
    wetTool = msg.tool;
    wetColor = msg.color;
    wetWidth = msg.width;
    wetPaperTheme = msg.paperTheme;
    wetPoints = [msg.point];
    wetMinX = msg.point.x;
    wetMinY = msg.point.y;
    wetMaxX = msg.point.x;
    wetMaxY = msg.point.y;
    renderWetFrame(msg.offsetX, msg.offsetY, msg.zoom, []);
    return;
  }

  if (msg.type === 'wet-append') {
    if (msg.seq !== activeSeq || wetPoints.length === 0) return;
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
    replay = msg;
    requestPaint();
    return;
  }

  // Eraser ring or lasso: takes the surface over from a finished or cancelled stroke
  overlay = msg;
  wetVisible = false;
  requestPaint();
};
