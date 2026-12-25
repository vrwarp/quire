import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { drawVectorStroke } from '../src/engine/canvasRenderer';
import { ProMotionGovernor } from '../src/engine/promotion';
import type { VectorStroke } from '../src/types';
import type { InkWorkerMessage } from '../src/workers/ink.worker';

type Op = [string, ...unknown[]];

/** Records every context call and property write, in order. */
function makeRecordingCanvas(width: number, height: number) {
  const ops: Op[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (_t, key) =>
      (...args: unknown[]) => {
        ops.push([String(key), ...args]);
      },
    set: (_t, key, value) => {
      ops.push([`set ${String(key)}`, value]);
      return true;
    },
  });
  return { ops, ctx, canvas: { width, height, getContext: () => ctx } };
}

let send: (msg: InkWorkerMessage) => void;
let posted: Array<{ type: string }>;
let surface: ReturnType<typeof makeRecordingCanvas>;

const cam = { offsetX: 40, offsetY: 30, zoom: 1.5 };

beforeAll(async () => {
  const prev = self.onmessage;
  await import('../src/workers/ink.worker');
  const handler = self.onmessage as unknown as (ev: { data: InkWorkerMessage }) => void;
  self.onmessage = prev;
  send = (data) => handler({ data });
});

beforeEach(() => {
  posted = [];
  vi.spyOn(self, 'postMessage').mockImplementation(((m: { type: string }) => {
    posted.push(m);
  }) as typeof self.postMessage);
  surface = makeRecordingCanvas(1600, 1200);
  send({
    type: 'init',
    canvas: surface.canvas as unknown as OffscreenCanvas,
    width: 800,
    height: 600,
    dpr: 2,
  });
  surface.ops.length = 0;
  posted.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const pt = (x: number, y: number, dtMs = 0, pressure = 0.5) => ({
  x,
  y,
  pressure,
  altitude: 1,
  azimuth: 0,
  dtMs,
});

describe('ink worker telemetry', () => {
  it('reports once per 12 presents at a steady frame rate', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const frames = 1200;
    // 61 presents in the window is where a length-based test used to report every frame
    for (let i = 0; i < frames; i++) {
      now += 1000 / 60.5;
      send({ type: 'eraser-cursor', ...cam, x: 100 + (i % 50), y: 100, radiusPt: 10 });
    }
    const count = posted.filter((m) => m.type === 'telemetry').length;
    expect(count).toBeGreaterThanOrEqual(frames / 12 - 1);
    expect(count).toBeLessThanOrEqual(frames / 12 + 1);
  });
});

describe('ink worker replay frames', () => {
  it('leaves a blank surface untouched while no stroke is being replayed', () => {
    const idle: InkWorkerMessage = {
      type: 'replay-frame',
      ...cam,
      paperTheme: 'cream',
      activeStrokes: [],
    };
    send(idle);
    expect(surface.ops).toEqual([]);

    const stroke = {
      id: 's',
      pageId: 'p',
      tool: 'pen' as const,
      color: '#18181b',
      width: 2.8,
      points: [pt(10, 10), pt(20, 12, 8), pt(30, 20, 16)],
      bbox: { minX: 0, minY: 0, maxX: 40, maxY: 30 },
    } as unknown as VectorStroke;
    send({ ...idle, activeStrokes: [{ stroke, elapsedDtMs: 20 }] } as InkWorkerMessage);
    expect(surface.ops.some(([op]) => op === 'fill')).toBe(true);

    surface.ops.length = 0;
    send(idle);
    expect(surface.ops.map(([op]) => op)).toEqual(['clearRect']);
    // Tight around the stroke (page 10..30 x 10..20) and its glow, not the whole 1600x1200 surface
    const [, x, y, w, h] = surface.ops[0] as [string, number, number, number, number];
    expect(x).toBeLessThanOrEqual((cam.offsetX + 10 * cam.zoom) * 2 - 24);
    expect(y).toBeLessThanOrEqual((cam.offsetY + 10 * cam.zoom) * 2 - 24);
    expect(x + w).toBeGreaterThanOrEqual((cam.offsetX + 30 * cam.zoom) * 2 + 24);
    expect(y + h).toBeGreaterThanOrEqual((cam.offsetY + 20 * cam.zoom) * 2 + 24);
    expect(w * h).toBeLessThan(1600 * 1200 * 0.1);
    surface.ops.length = 0;
    send(idle);
    expect(surface.ops).toEqual([]);
  });
});

describe('ink worker replay clear bounds', () => {
  it('covers the spline where it bulges past the samples of long straight edges', () => {
    // Flat-topped hexagon, as a snapped shape: the curve overshoots the top and bottom edges
    const points = Array.from({ length: 8 }, (_, i) =>
      pt(300 + 200 * Math.cos((i * Math.PI) / 3), 220 + 200 * Math.sin((i * Math.PI) / 3), i)
    );
    const stroke = { tool: 'pen', color: '#18181b', width: 2, points } as unknown as VectorStroke;
    const zoom = 2;
    const frame: InkWorkerMessage = {
      type: 'replay-frame',
      offsetX: 0,
      offsetY: 0,
      zoom,
      paperTheme: 'cream',
      activeStrokes: [{ stroke, elapsedDtMs: 100 }],
    };
    send({ type: 'resize', width: 2000, height: 2000, dpr: 1 });
    send(frame);
    const drawn = surface.ops.filter(([op]) => op === 'lineTo' || op === 'moveTo');
    const ys = drawn.map((op) => (op[2] as number) * zoom);
    surface.ops.length = 0;
    send({ ...frame, activeStrokes: [] } as InkWorkerMessage);
    const [, , y, , h] = surface.ops[0] as [string, number, number, number, number];
    // 12 px is how far the 8 px glow reaches
    expect(y).toBeLessThanOrEqual(Math.max(0, Math.min(...ys) - 12));
    expect(y + h).toBeGreaterThanOrEqual(Math.max(...ys) + 12);
  });
});

describe('ProMotion governor hold', () => {
  it('keeps one pending timer across a burst of wakes and still parks holdMs after the last', () => {
    vi.useFakeTimers();
    try {
      const host = document.createElement('div');
      const gov = new ProMotionGovernor(host, { holdMs: 500 });
      gov.wake();
      const timers = vi.spyOn(window, 'setTimeout');
      for (let i = 0; i < 100; i++) {
        vi.advanceTimersByTime(8);
        gov.wake();
      }
      expect(timers.mock.calls.length).toBeLessThanOrEqual(2);
      vi.advanceTimersByTime(490);
      expect(gov.isActive).toBe(true);
      vi.advanceTimersByTime(20);
      expect(gov.isActive).toBe(false);

      gov.setPinned(true);
      vi.advanceTimersByTime(5000);
      expect(gov.isActive).toBe(true);
      gov.setPinned(false);
      vi.advanceTimersByTime(490);
      expect(gov.isActive).toBe(true);
      vi.advanceTimersByTime(20);
      expect(gov.isActive).toBe(false);
      gov.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

type Pt = ReturnType<typeof pt>;

/** Loops back over itself, with slow and fast parts, sharp reversals and varying pressure. */
function scribble(n: number): Pt[] {
  const out: Pt[] = [];
  let x = 120;
  let y = 90;
  let heading = 0;
  for (let i = 0; i < n; i++) {
    out.push(pt(x, y, i * 4, 0.2 + 0.7 * Math.abs(Math.sin(i * 0.13))));
    heading += i % 37 === 36 ? Math.PI : 0.16 + 0.1 * Math.sin(i * 0.05);
    const step = 0.4 + 9 * Math.abs(Math.sin(i * 0.071));
    x += Math.cos(heading) * step + 0.12;
    y += Math.sin(heading) * step * 0.8;
  }
  return out;
}

describe.each(['pen', 'highlighter'] as const)('ink worker incremental wet %s stroke', (tool) => {
  const color = tool === 'pen' ? '#18181b' : '#facc15';
  const width = tool === 'pen' ? 2.8 : 14;
  // Opens with a dwell: identical coordinates, so the first tangent only appears later
  const body = scribble(400);
  const all = [...Array.from({ length: 8 }, (_, i) => pt(body[0].x, body[0].y, i)), ...body];
  const start: InkWorkerMessage = {
    type: 'wet-start',
    seq: 1,
    tool,
    color,
    width,
    paperTheme: 'cream',
    ...cam,
    point: all[0],
  };
  const predictedAt = (n: number): Pt[] => {
    const a = all[n - 1];
    const b = all[Math.max(0, n - 2)];
    const k = n % 3;
    return Array.from({ length: k }, (_, i) =>
      pt(a.x + (a.x - b.x) * (i + 1) * 0.7, a.y + (a.y - b.y) * (i + 1) * 0.7, a.dtMs, a.pressure)
    );
  };
  const reference = (points: Pt[]): Op[] => {
    const rec = makeRecordingCanvas(1600, 1200);
    drawVectorStroke(
      rec.ctx as unknown as CanvasRenderingContext2D,
      { tool, color, width, points },
      'cream'
    );
    return rec.ops;
  };

  it('issues the same drawing calls as drawVectorStroke after every append', () => {
    // A first, longer stroke must leave nothing behind in the outline cache
    send(start);
    send({ type: 'wet-append', seq: 1, ...cam, newPoints: all.slice(200).reverse(), predicted: [] });
    send(start);
    let n = 1;
    while (n < 200) {
      const step = 1 + (n % 4);
      const newPoints = all.slice(n, n + step);
      n += step;
      const predicted = predictedAt(n);
      surface.ops.length = 0;
      send({ type: 'wet-append', seq: 1, ...cam, newPoints, predicted });
      const from = surface.ops.map(([op]) => op).lastIndexOf('scale') + 1;
      const got = surface.ops.slice(from, -1);
      const want = reference([...all.slice(0, n), ...predicted]).filter(
        ([op]) => op !== 'save' && op !== 'restore'
      );
      const clean = got.filter(([op]) => op !== 'save' && op !== 'restore');
      expect(clean.map(([op]) => op)).toEqual(want.map(([op]) => op));
      let worst = 0;
      clean.forEach((op, i) => {
        for (let a = 1; a < op.length; a++) {
          if (typeof op[a] === 'number') {
            worst = Math.max(worst, Math.abs((op[a] as number) - (want[i][a] as number)));
          } else {
            expect(op[a]).toBe(want[i][a]);
          }
        }
      });
      expect(worst).toBeLessThan(1e-9);
    }
  });
});
