import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InkWorkerMessage } from '../src/workers/ink.worker';
import type { StrokePoint, VectorStroke } from '../src/types';

type InkScope = {
  onmessage: ((ev: { data: InkWorkerMessage }) => void) | null;
  postMessage: (msg: unknown) => void;
};

/** Minimal surface model: remembers what was painted since the last wipe that covered it. */
class FakeCanvas {
  ops: string[] = [];
  onFill: (() => void) | null = null;
  private w = 300;
  private h = 150;
  private readonly ctx: unknown;

  constructor() {
    const record = (name: string) => {
      this.ops.push(name);
      this.onFill?.();
    };
    this.ctx = new Proxy({} as Record<string, unknown>, {
      get: (target, key: string) => {
        if (key in target) return target[key];
        if (key === 'clearRect') return () => this.ops.push('clear');
        if (key === 'fill') return () => record(`paint:${String(target.fillStyle)}`);
        if (key === 'stroke') return () => record(`paint:${String(target.strokeStyle)}`);
        return () => undefined;
      },
    });
  }
  get width() {
    return this.w;
  }
  set width(v: number) {
    this.w = v;
    this.ops.push('clear');
  }
  get height() {
    return this.h;
  }
  set height(v: number) {
    this.h = v;
    this.ops.push('clear');
  }
  getContext() {
    return this.ctx;
  }
  /** Colours visible now, i.e. painted after the most recent wipe. */
  visible(): string[] {
    const painted = this.ops.slice(this.ops.lastIndexOf('clear') + 1);
    return [...new Set(painted.map((op) => op.slice('paint:'.length)))];
  }
}

const INK = '#123456';
const LIFTED = '#654321';
const camera = { offsetX: 0, offsetY: 0, zoom: 1 };
const pt = (x: number, y: number): StrokePoint => ({
  x,
  y,
  pressure: 0.5,
  altitude: 1,
  azimuth: 0,
  dtMs: 0,
});
const wetStart = (seq: number): InkWorkerMessage => ({
  type: 'wet-start',
  seq,
  tool: 'pen',
  color: INK,
  width: 3,
  paperTheme: 'cream',
  point: pt(20, 20),
  ...camera,
});
const wetAppend = (seq: number, x: number): InkWorkerMessage => ({
  type: 'wet-append',
  seq,
  newPoints: [pt(x, 20)],
  predicted: [],
  ...camera,
});
const liftedStroke = {
  id: 's1',
  pageId: 'p1',
  tool: 'pen',
  color: LIFTED,
  width: 3,
  points: [pt(10, 10), pt(40, 40)],
  bbox: { minX: 10, minY: 10, maxX: 40, maxY: 40 },
} as VectorStroke;
const lassoOverlay = (): InkWorkerMessage => ({
  type: 'lasso-overlay',
  paperTheme: 'cream',
  polygon: [],
  bbox: liftedStroke.bbox,
  liftedStrokes: [liftedStroke],
  dx: 0,
  dy: 0,
  scale: 1,
  anchorX: 25,
  anchorY: 25,
  ...camera,
});

describe('ink worker stability', () => {
  const scope = self as unknown as InkScope;
  const realPost = scope.postMessage;
  let canvas: FakeCanvas;
  const send = (msg: InkWorkerMessage) => scope.onmessage?.({ data: msg });

  beforeEach(async () => {
    vi.resetModules();
    // Painting is instant unless a test says otherwise, so a slow host never defers a paint
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    scope.postMessage = () => undefined;
    await import('../src/workers/ink.worker');
    canvas = new FakeCanvas();
    send({
      type: 'init',
      canvas: canvas as unknown as OffscreenCanvas,
      width: 200,
      height: 100,
      dpr: 2,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    scope.onmessage = null;
    scope.postMessage = realPost;
  });

  it('still clears wet ink after a sub-pixel resize that keeps the same backing store', () => {
    send(wetStart(1));
    expect(canvas.visible()).toContain(INK);
    send({ type: 'resize', width: 200.1, height: 100, dpr: 2 });
    send({ type: 'clear', seq: 1 });
    expect(canvas.visible()).toEqual([]);
  });

  it('restores a live stroke when an unrelated clear lands in the middle of it', () => {
    send(wetStart(1));
    send(wetAppend(1, 30));
    send({ type: 'clear' });
    expect(canvas.visible()).toEqual([]);
    send(wetAppend(1, 40));
    expect(canvas.visible()).toContain(INK);
    // The post-commit clear still ends the stroke for good
    send({ type: 'clear', seq: 1 });
    send(wetAppend(1, 50));
    expect(canvas.visible()).toEqual([]);
  });

  it('keeps live ink and a lifted selection on screen while audio replay frames stream in', () => {
    const replayFrame: InkWorkerMessage = {
      type: 'replay-frame',
      paperTheme: 'cream',
      activeStrokes: [],
      ...camera,
    };
    send(wetStart(1));
    send(wetAppend(1, 30));
    send(replayFrame);
    expect(canvas.visible()).toContain(INK);
    send({ type: 'clear', seq: 1 });
    expect(canvas.visible()).toEqual([]);

    // Lifted strokes are hidden on the dry layer: wiping them here makes them vanish entirely
    send(lassoOverlay());
    send(replayFrame);
    expect(canvas.visible()).toContain(LIFTED);
    send({ type: 'clear' });
    expect(canvas.visible()).toEqual([]);
  });

  it('does not let a late post-commit clear wipe the lasso selection that followed the stroke', () => {
    send(wetStart(1));
    send(lassoOverlay());
    send({ type: 'clear', seq: 1 });
    expect(canvas.visible()).toContain(LIFTED);
    expect(canvas.visible()).not.toContain(INK);
  });

  it('repaints the wet stroke and the lifted selection after a resize wiped the surface', () => {
    send(wetStart(1));
    send({ type: 'resize', width: 200, height: 160, dpr: 2 });
    expect(canvas.visible()).toContain(INK);
    send({ type: 'clear', seq: 1 });
    send(lassoOverlay());
    send({ type: 'resize', width: 200, height: 100, dpr: 2 });
    expect(canvas.visible()).toContain(LIFTED);
    send({ type: 'clear' });
    send({ type: 'resize', width: 200, height: 160, dpr: 2 });
    expect(canvas.visible()).toEqual([]);
  });

  it('coalesces queued appends into one paint once painting falls behind the pen', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    canvas.onFill = () => {
      now += 20;
    };
    const paints = () => canvas.ops.filter((op) => op === 'clear').length;

    send(wetStart(1));
    const before = paints();
    for (let i = 0; i < 50; i++) send(wetAppend(1, 30 + i));
    expect(paints() - before).toBeLessThanOrEqual(1);
    vi.runAllTimers();
    expect(paints() - before).toBeLessThanOrEqual(2);
    expect(canvas.visible()).toContain(INK);

    // A paint still pending when the stroke is cleared must not bring the ink back
    send(wetAppend(1, 90));
    send({ type: 'clear', seq: 1 });
    vi.runAllTimers();
    expect(canvas.visible()).toEqual([]);

    // Back within budget: every message paints immediately again
    canvas.onFill = null;
    send(wetStart(2));
    const settled = paints();
    send(wetAppend(2, 30));
    send(wetAppend(2, 40));
    expect(paints() - settled).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces sooner during audio replay, when frames and pen messages share the worker', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    canvas.onFill = () => {
      now += 3; // A two-point stroke paints in 6 ms: fine alone, too slow with replay on top
    };
    const paints = () => canvas.ops.filter((op) => op === 'clear').length;

    send(wetStart(1));
    send(wetAppend(1, 30));
    send({ type: 'replay-frame', paperTheme: 'cream', activeStrokes: [], ...camera });
    const before = paints();
    for (let i = 0; i < 20; i++) send(wetAppend(1, 40 + i));
    expect(paints() - before).toBe(0);
    vi.runAllTimers();
    expect(paints() - before).toBe(1);
    expect(canvas.visible()).toContain(INK);
  });
});
