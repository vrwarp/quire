import type { BBox, StrokePoint, VectorStroke } from '../types';

/**
 * Adaptive 1€ Low-Pass Filter for stylus coordinates.
 * Eliminates slow-speed digitizer jitter while keeping near-zero lag during fast strokes.
 */
export class OneEuroFilter {
  private minCutoff: number;
  private beta: number;
  private dCutoff: number;
  private xPrev: number | null = null;
  private dxPrev = 0;
  private tPrev: number | null = null;

  constructor(minCutoff = 1.4, beta = 0.04, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
  }

  private alpha(cutoff: number, dtSec: number): number {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / Math.max(dtSec, 1e-4));
  }

  filter(x: number, timestampMs: number): number {
    if (this.xPrev === null || this.tPrev === null) {
      this.xPrev = x;
      this.tPrev = timestampMs;
      return x;
    }
    const dtSec = Math.max((timestampMs - this.tPrev) / 1000, 1 / 480);
    const dx = (x - this.xPrev) / dtSec;
    const aD = this.alpha(this.dCutoff, dtSec);
    const dxHat = aD * dx + (1 - aD) * this.dxPrev;
    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const a = this.alpha(cutoff, dtSec);
    const xHat = a * x + (1 - a) * this.xPrev;

    this.xPrev = xHat;
    this.dxPrev = dxHat;
    this.tPrev = timestampMs;
    return xHat;
  }

  reset(): void {
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }
}

export function computeBBox(points: StrokePoint[], pad = 4): BBox {
  if (points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    minX: minX - pad,
    minY: minY - pad,
    maxX: maxX + pad,
    maxY: maxY + pad,
  };
}

export function bboxesIntersect(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

export function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

/**
 * Computes pressure-modulated half-width for a stroke point.
 */
export function strokeHalfWidth(baseWidth: number, pressure: number, isHighlighter: boolean): number {
  if (isHighlighter) return baseWidth * 0.5;
  const clamped = Math.max(0.15, Math.min(1.0, pressure || 0.5));
  return baseWidth * (0.38 + 0.62 * Math.pow(clamped, 0.85)) * 0.5;
}

// Shared tessellation buffers, reused across calls so redrawing a dense page does not allocate
// an object per interpolated point. Only valid until the next call on the same thread.
const DENSE_STRIDE = 4; // x, y, pressure, position in raw samples (integer = raw sample itself)
let denseBuf = new Float64Array(1024 * DENSE_STRIDE);
let leftBuf = new Float64Array(2048 * 2);
let rightBuf = new Float64Array(2048 * 2);

/**
 * True Barry–Goldman Centripetal Catmull-Rom interpolation (alpha = 0.5).
 * Mathematically guaranteed never to form cusps, overshoot horns, or self-intersections
 * even when adjacent stylus segment lengths vary by >50x.
 *
 * Writes into `denseBuf` and returns the number of dense points.
 */
function densifyIntoBuffer(points: StrokePoint[], subdivisions: number): number {
  const n = points.length;
  if (n === 0) return 0;
  const maxFloats = (1 + (n - 1) * Math.max(1, subdivisions)) * DENSE_STRIDE;
  if (denseBuf.length < maxFloats) {
    denseBuf = new Float64Array(Math.max(maxFloats, denseBuf.length * 2));
  }
  const out = denseBuf;
  let p1 = points[0];
  out[0] = p1.x;
  out[1] = p1.y;
  out[2] = p1.pressure;
  out[3] = 0;
  let o = DENSE_STRIDE;
  const interpolate = n >= 3;

  // Each segment's delta and length are carried over as the next segment's "previous" ones.
  let prevDx = 0;
  let prevDy = 0;
  let prevLen = 0;
  let segDx = 0;
  let segDy = 0;
  let segLen = 0;
  if (n > 1) {
    segDx = points[1].x - p1.x;
    segDy = points[1].y - p1.y;
    segLen = Math.sqrt(segDx * segDx + segDy * segDy);
  }

  for (let i = 0; i < n - 1; i++) {
    const p2 = points[i + 1];
    const hasNext = i + 2 < n;
    let nextDx = 0;
    let nextDy = 0;
    let nextLen = 0;
    if (hasNext) {
      const p3 = points[i + 2];
      nextDx = p3.x - p2.x;
      nextDy = p3.y - p2.y;
      nextLen = Math.sqrt(nextDx * nextDx + nextDy * nextDy);
    }

    const steps =
      !interpolate || segLen < 2.2 ? 1 : Math.min(subdivisions, Math.ceil(segLen / 3.5));

    if (steps > 1) {
      const sharpStart =
        i === 0 ||
        prevLen < 1e-4 ||
        (prevDx * segDx + prevDy * segDy) / (prevLen * segLen) < 0.25;
      const sharpEnd =
        !hasNext ||
        nextLen < 1e-4 ||
        (segDx * nextDx + segDy * nextDy) / (segLen * nextLen) < 0.25;

      // Knot spacing is sqrt(chord length) (alpha = 0.5); t0 = 0
      const segKnot = Math.max(1e-3, Math.sqrt(segLen));
      const t1 = sharpStart ? segKnot : Math.max(1e-3, Math.sqrt(prevLen));
      const t2 = t1 + segKnot;
      const t3 = t2 + (sharpEnd ? segKnot : Math.max(1e-3, Math.sqrt(nextLen)));

      const p1x = p1.x;
      const p1y = p1.y;
      const p2x = p2.x;
      const p2y = p2.y;
      const p0x = sharpStart ? p1x - segDx : p1x - prevDx;
      const p0y = sharpStart ? p1y - segDy : p1y - prevDy;
      const p3x = sharpEnd ? p2x + segDx : p2x + nextDx;
      const p3y = sharpEnd ? p2y + segDy : p2y + nextDy;
      const p1p = p1.pressure;
      const dp = p2.pressure - p1p;

      const inv10 = 1 / t1;
      const inv21 = 1 / (t2 - t1);
      const inv32 = 1 / (t3 - t2);
      const inv20 = 1 / t2;
      const inv31 = 1 / (t3 - t1);

      for (let s = 1; s < steps; s++) {
        const frac = s / steps;
        const t = t1 + (t2 - t1) * frac;
        const d1 = t1 - t;
        const d2 = t2 - t;
        const d3 = t3 - t;

        const a1x = (d1 * p0x + t * p1x) * inv10;
        const a1y = (d1 * p0y + t * p1y) * inv10;
        const a2x = (d2 * p1x - d1 * p2x) * inv21;
        const a2y = (d2 * p1y - d1 * p2y) * inv21;
        const a3x = (d3 * p2x - d2 * p3x) * inv32;
        const a3y = (d3 * p2y - d2 * p3y) * inv32;

        const b1x = (d2 * a1x + t * a2x) * inv20;
        const b1y = (d2 * a1y + t * a2y) * inv20;
        const b2x = (d3 * a2x - d1 * a3x) * inv31;
        const b2y = (d3 * a2y - d1 * a3y) * inv31;

        out[o] = (d2 * b1x - d1 * b2x) * inv21;
        out[o + 1] = (d2 * b1y - d1 * b2y) * inv21;
        out[o + 2] = p1p + dp * frac;
        out[o + 3] = i + frac;
        o += DENSE_STRIDE;
      }
    }

    // steps is NaN next to a corrupt (non-finite) sample, which is dropped
    if (steps >= 1) {
      out[o] = p2.x;
      out[o + 1] = p2.y;
      out[o + 2] = p2.pressure;
      out[o + 3] = i + 1;
      o += DENSE_STRIDE;
    }

    p1 = p2;
    prevDx = segDx;
    prevDy = segDy;
    prevLen = segLen;
    segDx = nextDx;
    segDy = nextDy;
    segLen = nextLen;
  }
  return o / DENSE_STRIDE;
}

export function densifyStrokePoints(points: StrokePoint[], subdivisions = 3): StrokePoint[] {
  if (points.length < 3) return points;
  const count = densifyIntoBuffer(points, subdivisions);
  const buf = denseBuf;
  const out: StrokePoint[] = [points[0]];
  for (let i = 1; i < count; i++) {
    const o = i * DENSE_STRIDE;
    const seg = Math.floor(buf[o + 3]);
    const frac = buf[o + 3] - seg;
    if (frac === 0) {
      out.push(points[seg]);
      continue;
    }
    const p1 = points[seg];
    const p2 = points[seg + 1];
    out.push({
      x: buf[o],
      y: buf[o + 1],
      pressure: buf[o + 2],
      altitude: p1.altitude + (p2.altitude - p1.altitude) * frac,
      azimuth: p1.azimuth + (p2.azimuth - p1.azimuth) * frac,
      dtMs: Math.round(p1.dtMs + (p2.dtMs - p1.dtMs) * frac),
    });
  }
  return out;
}

/**
 * Allocation-free outline of a variable-width stroke ribbon: `left` / `right` hold `count`
 * interleaved x,y pairs. The arrays are shared scratch (longer than `count * 2`) and are
 * overwritten by the next outline call, so consume them immediately and never retain them.
 */
export function buildStrokeOutlineCoords(
  rawPoints: StrokePoint[],
  baseWidth: number,
  isHighlighter: boolean
): { count: number; left: Float64Array; right: Float64Array } {
  const n = densifyIntoBuffer(rawPoints, 3);
  const maxFloats = Math.max(9, n * 3) * 2;
  if (leftBuf.length < maxFloats) {
    const size = Math.max(maxFloats, leftBuf.length * 2);
    leftBuf = new Float64Array(size);
    rightBuf = new Float64Array(size);
  }
  const pts = denseBuf;
  const left = leftBuf;
  const right = rightBuf;
  if (n === 0) return { count: 0, left, right };
  let o = 0;

  if (n === 1) {
    const r = strokeHalfWidth(baseWidth, pts[2], isHighlighter);
    for (let i = 0; i <= 8; i++) {
      const a = (i / 8) * Math.PI;
      left[o] = pts[0] + Math.cos(a) * r;
      left[o + 1] = pts[1] + Math.sin(a) * r;
      right[o] = pts[0] + Math.cos(a + Math.PI) * r;
      right[o + 1] = pts[1] + Math.sin(a + Math.PI) * r;
      o += 2;
    }
    return { count: 9, left, right };
  }

  // Unit tangents of the segments entering / leaving point i; coincident points have none.
  let hasIn = false;
  let inX = 0;
  let inY = 0;
  let lastX = 1;
  let lastY = 0;
  for (let i = 0, p = 0; i < n - 1; i++, p += DENSE_STRIDE) {
    const dx = pts[p + DENSE_STRIDE] - pts[p];
    const dy = pts[p + DENSE_STRIDE + 1] - pts[p + 1];
    const len = Math.sqrt(dx * dx + dy * dy);
    if (!(len < 1e-4)) {
      lastX = dx / len;
      lastY = dy / len;
      break;
    }
  }

  // Mouse / finger ink and snapped shapes have constant pressure: skip the repeated Math.pow
  let hwPressure = pts[2];
  let hw = strokeHalfWidth(baseWidth, hwPressure, isHighlighter);

  for (let i = 0, p = 0; i < n; i++, p += DENSE_STRIDE) {
    const x = pts[p];
    const y = pts[p + 1];
    const pressure = pts[p + 2];
    if (pressure !== hwPressure) {
      hwPressure = pressure;
      hw = strokeHalfWidth(baseWidth, pressure, isHighlighter);
    }

    let hasOut = false;
    let outX = 0;
    let outY = 0;
    if (i + 1 < n) {
      const dx = pts[p + DENSE_STRIDE] - x;
      const dy = pts[p + DENSE_STRIDE + 1] - y;
      const len = Math.sqrt(dx * dx + dy * dy);
      if (!(len < 1e-4)) {
        hasOut = true;
        outX = dx / len;
        outY = dy / len;
      }
    }

    const uInX = hasIn ? inX : hasOut ? outX : lastX;
    const uInY = hasIn ? inY : hasOut ? outY : lastY;
    const uOutX = hasOut ? outX : hasIn ? inX : lastX;
    const uOutY = hasOut ? outY : hasIn ? inY : lastY;
    lastX = uOutX;
    lastY = uOutY;
    hasIn = hasOut;
    inX = outX;
    inY = outY;

    const bx = -uInY - uOutY;
    const by = uInX + uOutX;
    const bLen = Math.sqrt(bx * bx + by * by);

    if (bLen < 0.25) {
      // Near-180° hairpin fold-back (e.g. snapped arrow wing): emit rounded cap instead of 0-width pinch
      left[o] = x - uInY * hw;
      left[o + 1] = y + uInX * hw;
      right[o] = x + uInY * hw;
      right[o + 1] = y - uInX * hw;
      left[o + 2] = right[o + 2] = x + uInX * hw;
      left[o + 3] = right[o + 3] = y + uInY * hw;
      left[o + 4] = x - uOutY * hw;
      left[o + 5] = y + uOutX * hw;
      right[o + 4] = x + uOutY * hw;
      right[o + 5] = y - uOutX * hw;
      o += 6;
    } else {
      const nx = bx / bLen;
      const ny = by / bLen;
      const miterHw = hw / Math.max(0.65, ny * uOutX - nx * uOutY);
      left[o] = x + nx * miterHw;
      left[o + 1] = y + ny * miterHw;
      right[o] = x - nx * miterHw;
      right[o + 1] = y - ny * miterHw;
      o += 2;
    }
  }
  return { count: o / 2, left, right };
}

/**
 * Builds a closed polygon outline (left edge forward + right edge backward) for a variable-width
 * stroke ribbon. Used for both GPU triangle-strip tessellation and crisp vector PDF export.
 */
export function buildStrokeOutline(
  rawPoints: StrokePoint[],
  baseWidth: number,
  isHighlighter: boolean
): { left: Array<{ x: number; y: number }>; right: Array<{ x: number; y: number }> } {
  const coords = buildStrokeOutlineCoords(rawPoints, baseWidth, isHighlighter);
  const left: Array<{ x: number; y: number }> = [];
  const right: Array<{ x: number; y: number }> = [];
  for (let i = 0, end = coords.count * 2; i < end; i += 2) {
    left.push({ x: coords.left[i], y: coords.left[i + 1] });
    right.push({ x: coords.right[i], y: coords.right[i + 1] });
  }
  return { left, right };
}

/** Keeps the bounding-box rejects below conservative against rounding in the exact circle tests. */
const PROBE_SLACK = 1e-6;

/**
 * Hit-tests a stroke against a circular probe (eraser or audio tap-to-seek).
 */
export function hitTestStroke(stroke: VectorStroke, x: number, y: number, radius: number): boolean {
  const r = radius + stroke.width * 0.5;
  if (
    x < stroke.bbox.minX - r ||
    x > stroke.bbox.maxX + r ||
    y < stroke.bbox.minY - r ||
    y > stroke.bbox.maxY + r
  ) {
    return false;
  }
  const rSq = r * r;
  const pts = stroke.points;
  if (pts.length === 1) {
    const dx = x - pts[0].x;
    const dy = y - pts[0].y;
    return dx * dx + dy * dy <= rSq;
  }
  if (pts.length === 0) return false;
  return polylineWithin(pts, x, y, r);
}

/** True if any segment of `pts` (two points or more) comes within `r` of (x, y). */
function polylineWithin(pts: StrokePoint[], x: number, y: number, r: number): boolean {
  const rSq = r * r;
  // Most segments of a stroke under the eraser lie wholly beyond one side of the probe's box
  const x0 = x - r - PROBE_SLACK;
  const x1 = x + r + PROBE_SLACK;
  const y0 = y - r - PROBE_SLACK;
  const y1 = y + r + PROBE_SLACK;
  let a = pts[0];
  let ax = a.x;
  for (let i = 1; i < pts.length; i++) {
    const b = pts[i];
    const bx = b.x;
    if (!((ax < x0 && bx < x0) || (ax > x1 && bx > x1))) {
      const ay = a.y;
      const by = b.y;
      if (
        !((ay < y0 && by < y0) || (ay > y1 && by > y1)) &&
        pointToSegmentDistSq(x, y, ax, ay, bx, by) <= rSq
      ) {
        return true;
      }
    }
    a = b;
    ax = bx;
  }
  return false;
}

function lerpStrokePoint(a: StrokePoint, b: StrokePoint, t: number): StrokePoint {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    pressure: a.pressure + (b.pressure - a.pressure) * t,
    altitude: a.altitude + (b.altitude - a.altitude) * t,
    azimuth: a.azimuth + (b.azimuth - a.azimuth) * t,
    dtMs: Math.round(a.dtMs + (b.dtMs - a.dtMs) * t),
  };
}

/**
 * Analytical Precision / Partial Vector Eraser (FR-INK-03).
 * Clips continuous stroke segments against the eraser circle (computing exact ray-circle
 * entry/exit intersections), returning 0, 1, or N clean vector child strokes even across
 * long 2-point snapped shafts or fast stylus sweeps.
 */
export function partialEraseStroke(
  stroke: VectorStroke,
  cx: number,
  cy: number,
  radius: number,
  makeId: () => string
): VectorStroke[] | null {
  if (!hitTestStroke(stroke, cx, cy, radius)) return null;
  const r = radius + stroke.width * 0.35;
  const rSq = r * r;
  const pts = stroke.points;
  if (pts.length === 0) return null;

  if (pts.length === 1) {
    const dx = pts[0].x - cx;
    const dy = pts[0].y - cy;
    return dx * dx + dy * dy <= rSq ? [] : null;
  }

  // The hit test above is wider than the clip radius: skip copying a stroke that nothing will cut.
  // The margin covers segments under 1e-3 long, which the distance test treats as a single point.
  if (!polylineWithin(pts, cx, cy, r + 2e-3)) return null;

  const chunks: StrokePoint[][] = [];
  let current: StrokePoint[] = [];
  let anyClipped = false;

  const flushCurrent = () => {
    if (current.length >= 2) {
      const first = current[0];
      const last = current[current.length - 1];
      if (current.length > 2 || Math.hypot(last.x - first.x, last.y - first.y) >= 0.4) {
        chunks.push(current);
      }
    }
    current = [];
  };

  for (let i = 0; i < pts.length - 1; i++) {
    const pA = pts[i];
    const pB = pts[i + 1];
    const dx = pB.x - pA.x;
    const dy = pB.y - pA.y;
    const fx = pA.x - cx;
    const fy = pA.y - cy;
    const a = dx * dx + dy * dy;
    const c = fx * fx + fy * fy - rSq;

    if (a < 1e-8) {
      if (c <= 0) {
        anyClipped = true;
        flushCurrent();
      } else if (current.length === 0) {
        current.push(pA);
      }
      continue;
    }

    const b = 2 * (fx * dx + fy * dy);
    const disc = b * b - 4 * a * c;

    if (disc <= 0) {
      if (current.length === 0) current.push(pA);
      current.push(pB);
      continue;
    }

    const sqrtD = Math.sqrt(disc);
    const t1 = (-b - sqrtD) / (2 * a);
    const t2 = (-b + sqrtD) / (2 * a);
    const u1 = Math.max(0, t1);
    const u2 = Math.min(1, t2);

    // A cut end lies exactly on the eraser circle, so rounding makes a resting eraser "clip" a
    // ~1e-14 pt sliver of it on every move event. Nothing is erased: report the segment untouched.
    const sliver = u2 - u1 < 1 && (u2 - u1) * Math.sqrt(a) < 1e-3;
    if (u1 >= u2 || sliver) {
      if (current.length === 0) current.push(pA);
      current.push(pB);
      continue;
    }

    anyClipped = true;

    if (u1 > 1e-4) {
      if (current.length === 0) current.push(pA);
      current.push(lerpStrokePoint(pA, pB, u1));
    }
    flushCurrent();

    if (u2 < 1 - 1e-4) {
      current = [lerpStrokePoint(pA, pB, u2), pB];
    }
  }

  flushCurrent();

  if (!anyClipped) return null;

  return chunks.map((chunkPts) => ({
    ...stroke,
    id: makeId(),
    points: chunkPts,
    bbox: computeBBox(chunkPts, stroke.width),
  }));
}

/**
 * Point-in-polygon ray casting for freeform Lasso selection (FR-INK-04).
 */
export function pointInPolygon(x: number, y: number, polygon: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  const n = polygon.length;
  if (n === 0) return false;
  let xj = polygon[n - 1].x;
  let yj = polygon[n - 1].y;
  for (let i = 0; i < n; i++) {
    const p = polygon[i];
    const xi = p.x;
    const yi = p.y;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi) {
      inside = !inside;
    }
    xj = xi;
    yj = yi;
  }
  return inside;
}

let lassoEdgeBuf = new Float64Array(256 * 4);

export function strokeInLasso(stroke: VectorStroke, polygon: Array<{ x: number; y: number }>): boolean {
  const pts = stroke.points;
  const vertexCount = polygon.length;
  if (vertexCount < 3 || pts.length === 0) return false;
  if (pts.length === 1) {
    return pointInPolygon(pts[0].x, pts[0].y, polygon);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }

  // A freehand lasso has 1,000+ vertices, so testing every stroke sample against every edge is
  // O(samples x vertices) per stroke. Keep only the edges a rightward ray from this stroke can hit.
  if (lassoEdgeBuf.length < vertexCount * 4) {
    lassoEdgeBuf = new Float64Array(vertexCount * 4 * 2);
  }
  const edges = lassoEdgeBuf;
  let edgeFloats = 0;
  let mayCrossStroke = false;
  let prev = polygon[vertexCount - 1];
  let yj = prev.y;
  for (let i = 0; i < vertexCount; i++) {
    const vertex = polygon[i];
    const yi = vertex.y;
    if (!((yi > maxY && yj > maxY) || (yi <= minY && yj <= minY))) {
      const xi = vertex.x;
      const xj = prev.x;
      // Slack for the 1e-9 divide guard in the crossing formula; near-flat edges are always kept
      const slack = Math.abs(yj - yi) > 1e-6 ? Math.abs(xj - xi) * 0.002 + 1e-6 : Infinity;
      if (!(Math.max(xi, xj) + slack < minX)) {
        edges[edgeFloats] = xi;
        edges[edgeFloats + 1] = yi;
        edges[edgeFloats + 2] = xj;
        edges[edgeFloats + 3] = yj;
        edgeFloats += 4;
        if (!(Math.min(xi, xj) - slack > maxX)) mayCrossStroke = true;
      }
    }
    prev = vertex;
    yj = yi;
  }
  if (edgeFloats === 0) return false;

  const inside = (x: number, y: number): boolean => {
    let odd = false;
    for (let e = 0; e < edgeFloats; e += 4) {
      const yi = edges[e + 1];
      const yk = edges[e + 3];
      if (yi > y !== yk > y) {
        const xi = edges[e];
        if (x < ((edges[e + 2] - xi) * (y - yi)) / (yk - yi + 1e-9) + xi) odd = !odd;
      }
    }
    return odd;
  };

  // No edge reaches the stroke's bounds: the whole stroke is on one side of the lasso
  if (!mayCrossStroke) return inside(pts[0].x, pts[0].y);

  let hits = 0;
  let checked = 0;

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const subSteps =
      dx * dx + dy * dy < 99.9 ? 1 : Math.max(1, Math.min(24, Math.ceil(Math.hypot(dx, dy) / 10)));
    for (let s = 0; s < subSteps; s++) {
      const t = s / subSteps;
      checked++;
      if (inside(a.x + dx * t, a.y + dy * t)) {
        hits++;
      }
    }
  }
  const last = pts[pts.length - 1];
  checked++;
  if (inside(last.x, last.y)) {
    hits++;
  }

  return checked > 0 && hits / checked >= 0.45;
}

/**
 * Fractional indexing helper for O(1) page insertion & reordering without re-indexing strokes.
 */
export function generateOrderKey(prev?: string | null, next?: string | null): string {
  const a = prev ? parseFloat(prev) : 0;
  const b = next ? parseFloat(next) : a + 1000;
  return String((a + b) / 2);
}

/**
 * 2nd-Order Curvature-Damped Kinematic Stylus Predictor.
 *
 * Compensates for the ~12–16 ms WebProcess -> GPUProcess -> UIProcess presentation pipeline
 * AND works around WebKit Bug 284852 (WKTouchEventsGestureRecognizer.mm:372), where iPadOS
 * drops `getPredictedEvents()` whenever a resting palm occupies `touchIndex == 0`.
 *
 * Strictly transient: predicted points are rendered only at the live wet-ink tip and
 * replaced on the very next frame by true 240 Hz Apple Pencil samples.
 */
export class StylusKinematicPredictor {
  // Only the previous sample feeds the estimator, so keep it in fields: this runs per 240 Hz sample
  private sampleCount = 0;
  private prevX = 0;
  private prevY = 0;
  private prevT = 0;
  private vx = 0;
  private vy = 0;
  private ax = 0;
  private ay = 0;

  reset(): void {
    this.sampleCount = 0;
    this.vx = 0;
    this.vy = 0;
    this.ax = 0;
    this.ay = 0;
  }

  pushSample(pt: StrokePoint, tMs: number): void {
    if (this.sampleCount > 0) {
      const dt = Math.max(2.5, tMs - this.prevT);
      const instVx = (pt.x - this.prevX) / dt;
      const instVy = (pt.y - this.prevY) / dt;

      if (this.sampleCount === 1) {
        this.vx = instVx;
        this.vy = instVy;
      } else {
        const nextVx = 0.62 * instVx + 0.38 * this.vx;
        const nextVy = 0.62 * instVy + 0.38 * this.vy;
        const instAx = (nextVx - this.vx) / dt;
        const instAy = (nextVy - this.vy) / dt;
        this.ax = 0.45 * instAx + 0.55 * this.ax;
        this.ay = 0.45 * instAy + 0.55 * this.ay;
        this.vx = nextVx;
        this.vy = nextVy;
      }
    }

    this.prevX = pt.x;
    this.prevY = pt.y;
    this.prevT = tMs;
    this.sampleCount++;
  }

  predict(
    lastPoint: StrokePoint,
    nativePredicted: StrokePoint[],
    lookaheadMs: number
  ): StrokePoint[] {
    if (lookaheadMs <= 0 || this.sampleCount < 2) {
      return nativePredicted;
    }

    const speed = Math.hypot(this.vx, this.vy); // pt / ms (e.g. 0.5 = 500 pt/s)
    if (speed < 0.035) {
      // Near-stationary (<35 pt/s): avoid micro-jitter while holding to snap shapes
      return [];
    }

    // Curvature attenuation so sharp corners/hooks never overshoot
    const cross = Math.abs(this.vx * this.ay - this.vy * this.ax);
    const curvature = cross / Math.max(speed * speed * speed, 1e-4);
    const turnDamping = Math.max(0.28, Math.min(1.0, 1 / (1 + 140 * curvature * speed)));

    const horizonMs = lookaheadMs * turnDamping;
    const accelWeight = 0.32 * turnDamping;
    const maxLeadPt = Math.min(34, speed * horizonMs * 1.25 + 2);

    const steps = 3;
    const out: StrokePoint[] = [];

    for (let i = 1; i <= steps; i++) {
      const frac = i / steps;
      const dt = horizonMs * frac;
      let dx = this.vx * dt + 0.5 * this.ax * accelWeight * dt * dt;
      let dy = this.vy * dt + 0.5 * this.ay * accelWeight * dt * dt;

      const dist = Math.hypot(dx, dy);
      const stepCap = maxLeadPt * frac;
      if (dist > stepCap && dist > 1e-5) {
        dx = (dx / dist) * stepCap;
        dy = (dy / dist) * stepCap;
      }

      let px = lastPoint.x + dx;
      let py = lastPoint.y + dy;

      // Blend with UIKit's native predictedTouches when available (e.g. first ~8ms step)
      if (i <= nativePredicted.length) {
        const np = nativePredicted[i - 1];
        px = 0.45 * np.x + 0.55 * px;
        py = 0.45 * np.y + 0.55 * py;
      }

      // Gently taper tip pressure slightly on final predicted sub-point for natural nib feel
      const tipPressure = Math.max(0.15, lastPoint.pressure * (1 - 0.08 * frac));

      out.push({
        x: px,
        y: py,
        pressure: tipPressure,
        altitude: lastPoint.altitude,
        azimuth: lastPoint.azimuth,
        dtMs: lastPoint.dtMs + Math.round(dt),
      });
    }

    return out;
  }
}
