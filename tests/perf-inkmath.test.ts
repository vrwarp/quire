import { describe, expect, it } from 'vitest';
import {
  buildStrokeOutline,
  buildStrokeOutlineCoords,
  computeBBox,
  densifyStrokePoints,
  hitTestStroke,
  partialEraseStroke,
  pointToSegmentDistSq,
  strokeHalfWidth,
  strokeInLasso,
  StylusKinematicPredictor,
} from '../src/engine/inkMath';
import type { StrokePoint, VectorStroke } from '../src/types';

// Straightforward reference implementations the optimised code in inkMath.ts must match.
function refDensify(points: StrokePoint[], subdivisions = 3): StrokePoint[] {
  if (points.length < 3) return points;
  const out: StrokePoint[] = [points[0]];

  const knotDelta = (a: StrokePoint, b: StrokePoint): number => {
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    return Math.max(1e-3, Math.sqrt(d)); // alpha = 0.5 (centripetal)
  };

  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const segLen = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const steps = segLen < 2.2 ? 1 : Math.min(subdivisions, Math.ceil(segLen / 3.5));

    if (steps === 1) {
      out.push(p2);
      continue;
    }

    const segDx = p2.x - p1.x;
    const segDy = p2.y - p1.y;
    const prevLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const nextLen = Math.hypot(p3.x - p2.x, p3.y - p2.y);
    const prevDot =
      i === 0 || prevLen < 1e-4
        ? -1
        : ((p1.x - p0.x) * segDx + (p1.y - p0.y) * segDy) / (prevLen * segLen);
    const nextDot =
      i + 2 >= points.length || nextLen < 1e-4
        ? -1
        : (segDx * (p3.x - p2.x) + segDy * (p3.y - p2.y)) / (segLen * nextLen);

    const sharpStart = i === 0 || prevDot < 0.25;
    const sharpEnd = i + 2 >= points.length || nextDot < 0.25;

    const t0 = 0;
    const t1 = sharpStart ? t0 + knotDelta(p1, p2) : t0 + knotDelta(p0, p1);
    const t2 = t1 + knotDelta(p1, p2);
    const t3 = sharpEnd ? t2 + knotDelta(p1, p2) : t2 + knotDelta(p2, p3);

    const p0x = sharpStart ? p1.x - segDx : p0.x;
    const p0y = sharpStart ? p1.y - segDy : p0.y;
    const p3x = sharpEnd ? p2.x + segDx : p3.x;
    const p3y = sharpEnd ? p2.y + segDy : p3.y;

    for (let s = 1; s <= steps; s++) {
      if (s === steps) {
        out.push(p2);
        continue;
      }
      const frac = s / steps;
      const t = t1 + (t2 - t1) * frac;

      const a1x = ((t1 - t) / (t1 - t0)) * p0x + ((t - t0) / (t1 - t0)) * p1.x;
      const a1y = ((t1 - t) / (t1 - t0)) * p0y + ((t - t0) / (t1 - t0)) * p1.y;
      const a2x = ((t2 - t) / (t2 - t1)) * p1.x + ((t - t1) / (t2 - t1)) * p2.x;
      const a2y = ((t2 - t) / (t2 - t1)) * p1.y + ((t - t1) / (t2 - t1)) * p2.y;
      const a3x = ((t3 - t) / (t3 - t2)) * p2.x + ((t - t2) / (t3 - t2)) * p3x;
      const a3y = ((t3 - t) / (t3 - t2)) * p2.y + ((t - t2) / (t3 - t2)) * p3y;

      const b1x = ((t2 - t) / (t2 - t0)) * a1x + ((t - t0) / (t2 - t0)) * a2x;
      const b1y = ((t2 - t) / (t2 - t0)) * a1y + ((t - t0) / (t2 - t0)) * a2y;
      const b2x = ((t3 - t) / (t3 - t1)) * a2x + ((t - t1) / (t3 - t1)) * a3x;
      const b2y = ((t3 - t) / (t3 - t1)) * a2y + ((t - t1) / (t3 - t1)) * a3y;

      const x = ((t2 - t) / (t2 - t1)) * b1x + ((t - t1) / (t2 - t1)) * b2x;
      const y = ((t2 - t) / (t2 - t1)) * b1y + ((t - t1) / (t2 - t1)) * b2y;

      out.push({
        x,
        y,
        pressure: p1.pressure + (p2.pressure - p1.pressure) * frac,
        altitude: p1.altitude + (p2.altitude - p1.altitude) * frac,
        azimuth: p1.azimuth + (p2.azimuth - p1.azimuth) * frac,
        dtMs: Math.round(p1.dtMs + (p2.dtMs - p1.dtMs) * frac),
      });
    }
  }
  return out;
}

function refOutline(
  rawPoints: StrokePoint[],
  baseWidth: number,
  isHighlighter: boolean
): { left: Array<{ x: number; y: number }>; right: Array<{ x: number; y: number }> } {
  const pts = refDensify(rawPoints, 3);
  if (pts.length === 0) return { left: [], right: [] };
  if (pts.length === 1) {
    const r = strokeHalfWidth(baseWidth, pts[0].pressure, isHighlighter);
    const left: Array<{ x: number; y: number }> = [];
    const right: Array<{ x: number; y: number }> = [];
    for (let i = 0; i <= 8; i++) {
      const a = (i / 8) * Math.PI;
      left.push({ x: pts[0].x + Math.cos(a) * r, y: pts[0].y + Math.sin(a) * r });
      right.push({ x: pts[0].x + Math.cos(a + Math.PI) * r, y: pts[0].y + Math.sin(a + Math.PI) * r });
    }
    return { left, right };
  }

  const left: Array<{ x: number; y: number }> = [];
  const right: Array<{ x: number; y: number }> = [];

  const segUnit = (a: StrokePoint, b: StrokePoint): { x: number; y: number } | null => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) return null;
    return { x: dx / len, y: dy / len };
  };

  let lastValidTangent = { x: 1, y: 0 };
  for (let i = 0; i < pts.length - 1; i++) {
    const u = segUnit(pts[i], pts[i + 1]);
    if (u) {
      lastValidTangent = u;
      break;
    }
  }

  for (let i = 0; i < pts.length; i++) {
    const hw = strokeHalfWidth(baseWidth, pts[i].pressure, isHighlighter);
    const tIn = i > 0 ? segUnit(pts[i - 1], pts[i]) : null;
    const tOut = i + 1 < pts.length ? segUnit(pts[i], pts[i + 1]) : null;
    const uIn = tIn ?? tOut ?? lastValidTangent;
    const uOut = tOut ?? tIn ?? lastValidTangent;
    lastValidTangent = uOut;

    const nInX = -uIn.y;
    const nInY = uIn.x;
    const nOutX = -uOut.y;
    const nOutY = uOut.x;

    const bx = nInX + nOutX;
    const by = nInY + nOutY;
    const bLen = Math.hypot(bx, by);

    if (bLen < 0.25) {
      // Near-180° hairpin fold-back (e.g. snapped arrow wing): emit rounded cap instead of 0-width pinch
      left.push(
        { x: pts[i].x + nInX * hw, y: pts[i].y + nInY * hw },
        { x: pts[i].x + uIn.x * hw, y: pts[i].y + uIn.y * hw },
        { x: pts[i].x + nOutX * hw, y: pts[i].y + nOutY * hw }
      );
      right.push(
        { x: pts[i].x - nInX * hw, y: pts[i].y - nInY * hw },
        { x: pts[i].x + uIn.x * hw, y: pts[i].y + uIn.y * hw },
        { x: pts[i].x - nOutX * hw, y: pts[i].y - nOutY * hw }
      );
    } else {
      const nx = bx / bLen;
      const ny = by / bLen;
      const cosHalf = Math.max(0.65, nx * nOutX + ny * nOutY);
      const miterHw = hw / cosHalf;
      left.push({ x: pts[i].x + nx * miterHw, y: pts[i].y + ny * miterHw });
      right.push({ x: pts[i].x - nx * miterHw, y: pts[i].y - ny * miterHw });
    }
  }
  return { left, right };
}

function refPointInPolygon(x: number, y: number, polygon: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function refStrokeInLasso(stroke: VectorStroke, polygon: Array<{ x: number; y: number }>): boolean {
  if (polygon.length < 3 || stroke.points.length === 0) return false;
  if (stroke.points.length === 1) {
    return refPointInPolygon(stroke.points[0].x, stroke.points[0].y, polygon);
  }

  let hits = 0;
  let checked = 0;

  for (let i = 0; i < stroke.points.length - 1; i++) {
    const a = stroke.points[i];
    const b = stroke.points[i + 1];
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    const subSteps = Math.max(1, Math.min(24, Math.ceil(segLen / 10)));
    for (let s = 0; s < subSteps; s++) {
      const t = s / subSteps;
      checked++;
      if (refPointInPolygon(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, polygon)) {
        hits++;
      }
    }
  }
  const last = stroke.points[stroke.points.length - 1];
  checked++;
  if (refPointInPolygon(last.x, last.y, polygon)) {
    hits++;
  }

  return checked > 0 && hits / checked >= 0.45;
}

function makeRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

/** Wobbly stroke with occasional hairpins, coincident samples and constant-pressure variants. */
function randomStroke(rnd: () => number, count: number, step: number, flatPressure: boolean): StrokePoint[] {
  const pts: StrokePoint[] = [];
  let x = rnd() * 600;
  let y = rnd() * 800;
  let heading = rnd() * 6;
  for (let i = 0; i < count; i++) {
    pts.push({
      x,
      y,
      pressure: flatPressure ? 0.5 : rnd(),
      altitude: rnd(),
      azimuth: rnd() * 6,
      dtMs: i * 4,
    });
    heading += rnd() < 0.06 ? Math.PI : rnd() - 0.5;
    const len = rnd() < 0.05 ? 0 : rnd() * step;
    x += Math.cos(heading) * len;
    y += Math.sin(heading) * len;
  }
  return pts;
}

function makeStroke(points: StrokePoint[], width = 3): VectorStroke {
  return {
    id: 's',
    pageId: 'p',
    tool: 'pen',
    color: '#18181b',
    width,
    points,
    bbox: computeBBox(points, width),
  };
}

function expectClose(actual: number[], expected: number[]): void {
  expect(actual.length).toBe(expected.length);
  let worst = 0;
  for (let i = 0; i < expected.length; i++) {
    worst = Math.max(worst, Math.abs(actual[i] - expected[i]));
  }
  expect(worst).toBeLessThan(1e-9);
}

const STEPS = [1, 5, 20, 200];

describe('inkMath performance rewrites stay equivalent', () => {
  it('tessellates random strokes to the same dense points and outline', () => {
    const rnd = makeRandom(7);
    for (let k = 0; k < 600; k++) {
      const pts = randomStroke(rnd, k % 30, STEPS[k % 4], k % 3 === 0);
      const flat = (list: StrokePoint[]) =>
        list.flatMap((p) => [p.x, p.y, p.pressure, p.altitude, p.azimuth, p.dtMs]);
      expectClose(flat(densifyStrokePoints(pts, 3)), flat(refDensify(pts, 3)));

      const xy = (list: Array<{ x: number; y: number }>) => list.flatMap((p) => [p.x, p.y]);
      const want = refOutline(pts, 4, k % 5 === 0);
      const got = buildStrokeOutline(pts, 4, k % 5 === 0);
      expectClose(xy(got.left), xy(want.left));
      expectClose(xy(got.right), xy(want.right));
    }
  });

  it('keeps earlier outlines intact when the shared buffers are reused or grown', () => {
    const rnd = makeRandom(11);
    const small = randomStroke(rnd, 12, 6, false);
    const first = buildStrokeOutline(small, 4, false);
    const snapshot = JSON.stringify(first);
    const big = buildStrokeOutline(randomStroke(rnd, 6000, 30, false), 4, false);
    expect(big.left.length).toBeGreaterThan(6000);
    expect(big.left.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    expect(JSON.stringify(first)).toBe(snapshot);

    const a = buildStrokeOutlineCoords(small, 4, false);
    expect(a.count).toBe(first.left.length);
    expect(buildStrokeOutlineCoords(small, 4, false).left).toBe(a.left);
  });

  it('selects exactly the same strokes with a freeform lasso', () => {
    const rnd = makeRandom(23);
    let selected = 0;
    for (let k = 0; k < 150; k++) {
      // Every other round snaps to a grid so vertices, samples and edges coincide exactly
      const snap = (v: number) => (k % 2 === 0 ? v : Math.round(v / 10) * 10);
      const cx = rnd() * 600;
      const cy = rnd() * 800;
      const radius = 40 + rnd() * 300;
      const vertices = 3 + Math.floor(rnd() * 90);
      const lasso = Array.from({ length: vertices }, (_, i) => {
        const a = (i / vertices) * Math.PI * 2;
        const r = radius * (0.75 + 0.25 * Math.sin(a * 5) + rnd() * 0.05);
        return { x: snap(cx + Math.cos(a) * r), y: snap(cy + Math.sin(a) * r) };
      });
      for (let j = 0; j < 40; j++) {
        const pts = randomStroke(rnd, j % 25, STEPS[j % 4], true).map((p) => ({
          ...p,
          x: snap(p.x),
          y: snap(p.y),
        }));
        const stroke = makeStroke(pts);
        const want = refStrokeInLasso(stroke, lasso);
        expect(strokeInLasso(stroke, lasso)).toBe(want);
        if (want) selected++;
      }
    }
    expect(selected).toBeGreaterThan(200);
  });

  it('hit-tests the same strokes when segments are rejected by the probe box first', () => {
    const rnd = makeRandom(31);
    let hits = 0;
    for (let k = 0; k < 8000; k++) {
      // Integer coordinates make exact tangents (distance === radius) common
      const pts = randomStroke(rnd, 1 + (k % 25), STEPS[k % 4], true).map((p) => ({
        ...p,
        x: k % 2 === 0 ? p.x / 4 : Math.round(p.x / 4),
        y: k % 2 === 0 ? p.y / 4 : Math.round(p.y / 4),
      }));
      const stroke = makeStroke(pts, 2 + (k % 6));
      const x = Math.round(rnd() * 150);
      const y = Math.round(rnd() * 200);
      const radius = 2 + (k % 20);
      const r = radius + stroke.width * 0.5;
      const { minX, minY, maxX, maxY } = stroke.bbox;
      const want =
        x >= minX - r &&
        x <= maxX + r &&
        y >= minY - r &&
        y <= maxY + r &&
        pts.some((a, i) => {
          const b = pts[i + 1] ?? (pts.length === 1 ? a : null);
          return b !== null && pointToSegmentDistSq(x, y, a.x, a.y, b.x, b.y) <= r * r;
        });
      expect(hitTestStroke(stroke, x, y, radius)).toBe(want);
      if (want) hits++;
    }
    expect(hits).toBeGreaterThan(200);
  });

  it('partially erases the same strokes when uncut ones are rejected early', () => {
    const rnd = makeRandom(43);
    let cut = 0;
    let grazed = 0;
    for (let k = 0; k < 6000; k++) {
      const pts = randomStroke(rnd, 2 + (k % 25), STEPS[k % 4], true);
      const stroke = makeStroke(pts, 4 + (k % 24));
      const radius = 2 + (k % 12);
      // Aim close to a sample so grazes inside the hit margin but outside the clip radius are common
      const at = pts[k % pts.length];
      const angle = rnd() * 7;
      const dist = rnd() * (radius + stroke.width * 0.6);
      const cx = at.x + Math.cos(angle) * dist;
      const cy = at.y + Math.sin(angle) * dist;
      const r = radius + stroke.width * 0.35;
      // A cut happens exactly when some segment enters the open clip circle
      const touches = pts.slice(1).some((b, i) => {
        const a = pts[i];
        return pointToSegmentDistSq(cx, cy, a.x, a.y, b.x, b.y) < r * r;
      });
      let ids = 0;
      const split = partialEraseStroke(stroke, cx, cy, radius, () => `c${ids++}`);
      expect(split !== null).toBe(touches);
      if (split) cut++;
      else if (hitTestStroke(stroke, cx, cy, radius)) grazed++;
    }
    expect(cut).toBeGreaterThan(500);
    expect(grazed).toBeGreaterThan(50);
  });

  it('predicts from the last sample only, and starts over after reset', () => {
    const rnd = makeRandom(53);
    const pts = randomStroke(rnd, 40, 5, false);
    const reused = new StylusKinematicPredictor();
    pts.forEach((p, i) => reused.pushSample(p, i * 4));
    reused.reset();
    expect(reused.predict(pts[0], [], 16)).toEqual([]);

    const fresh = new StylusKinematicPredictor();
    pts.forEach((p, i) => {
      reused.pushSample(p, 1000 + i * 4);
      fresh.pushSample(p, 1000 + i * 4);
      expect(reused.predict(p, [], 16)).toEqual(fresh.predict(p, [], 16));
    });

    // Constant velocity has no curvature or acceleration, so the lead is exactly v * horizon
    const line = new StylusKinematicPredictor();
    for (let i = 0; i < 10; i++) line.pushSample({ ...pts[0], x: i * 2, y: 0 }, i * 4);
    const out = line.predict({ ...pts[0], x: 18, y: 0 }, [], 12);
    expect(out.map((p) => p.x)).toEqual([20, 22, 24].map((x) => expect.closeTo(x, 9)));
  });
});
