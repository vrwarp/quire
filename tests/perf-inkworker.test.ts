import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
