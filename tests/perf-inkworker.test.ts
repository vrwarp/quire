import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
    surface.ops.length = 0;
    send(idle);
    expect(surface.ops).toEqual([]);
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
