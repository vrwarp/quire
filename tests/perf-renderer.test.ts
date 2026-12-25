import { describe, expect, it, vi } from 'vitest';
import type { StrokePoint, VectorStroke } from '../src/types';
import * as inkMath from '../src/engine/inkMath';
import {
  appendDryPenStroke,
  drawVectorStroke,
  renderDryHighlighterLayer,
  renderDryPenLayer,
} from '../src/engine/canvasRenderer';
import { drawPaperTemplateCanvas, getPaperTemplateGeometry } from '../src/engine/paperTemplate';

type Op = { op: string; args: number[]; fill?: string; alpha?: number };

/** Minimal recording 2D context: logs path/draw calls with the state that affects pixels. */
class FakeCtx {
  ops: Op[] = [];
  fillStyle = '#000000';
  strokeStyle = '#000000';
  globalAlpha = 1;
  lineWidth = 1;
  lineCap = 'butt';
  lineJoin = 'miter';
  private stack: Array<[string, number]> = [];
  private log(op: string, args: number[]) {
    this.ops.push({ op, args: args.map(Math.fround), fill: this.fillStyle, alpha: this.globalAlpha });
  }
  save() {
    this.stack.push([this.fillStyle, this.globalAlpha]);
  }
  restore() {
    const top = this.stack.pop();
    if (top) [this.fillStyle, this.globalAlpha] = top;
  }
  beginPath() {}
  closePath() {}
  scale() {}
  rect(...a: number[]) {
    this.log('rect', a);
  }
  clip() {
    this.log('clip', []);
  }
  clearRect(...a: number[]) {
    this.log('clearRect', a);
  }
  moveTo(...a: number[]) {
    this.log('moveTo', a);
  }
  lineTo(...a: number[]) {
    this.log('lineTo', a);
  }
  arc(...a: number[]) {
    this.log('arc', a);
  }
  fill() {
    this.log('fill', []);
  }
  stroke() {
    this.log('stroke', []);
  }
  drawImage(_img: unknown, ...a: number[]) {
    this.log('drawImage', a);
  }
}

function fakeCanvas(): { canvas: HTMLCanvasElement; ctx: FakeCtx } {
  const ctx = new FakeCtx();
  const canvas = { width: 300, height: 150, getContext: () => ctx } as unknown as HTMLCanvasElement;
  return { canvas, ctx };
}

function makeStroke(id: string, x: number, y: number, over: Partial<VectorStroke> = {}): VectorStroke {
  const points: StrokePoint[] = [];
  for (let i = 0; i < 12; i++) {
    points.push({
      x: x + i * 4.3,
      y: y + Math.sin(i * 0.9) * 9,
      pressure: 0.3 + (i % 5) * 0.12,
      altitude: 1,
      azimuth: 0,
      dtMs: i * 8,
    });
  }
  return {
    id,
    pageId: 'p',
    tool: 'pen',
    color: '#18181b',
    width: 2.8,
    points,
    bbox: inkMath.computeBBox(points, 2.8),
    ...over,
  };
}

const drawOps = (ctx: FakeCtx) => ctx.ops.filter((o) => o.op !== 'clearRect');

describe('dry pen layer geometry cache', () => {
  it('issues exactly the draw calls of drawVectorStroke, cold and cached', () => {
    const strokes = [
      makeStroke('a', 20, 20),
      makeStroke('b', 20, 80, { color: '#c85a32', width: 6 }),
      makeStroke('dot', 90, 90, { points: makeStroke('t', 90, 90).points.slice(0, 1) }),
      makeStroke('empty', 0, 0, { points: [] }),
      makeStroke('two', 40, 120, { points: makeStroke('t', 40, 120).points.slice(0, 2) }),
      makeStroke('ghost', 20, 160, { audioSessionId: 's', startAudioMs: 500, endAudioMs: 900 }),
    ];
    const expected = new FakeCtx();
    for (const s of strokes) {
      drawVectorStroke(expected as unknown as CanvasRenderingContext2D, s, 'dark', {
        opacityMultiplier: s.id === 'ghost' ? 0.22 : 1,
      });
    }
    for (let pass = 0; pass < 2; pass++) {
      const { canvas, ctx } = fakeCanvas();
      renderDryPenLayer(canvas, strokes, 200, 300, 2, 'dark', {
        replaySessionId: 's',
        replayTimeMs: 600,
      });
      expect(drawOps(ctx)).toEqual(expected.ops);
    }
  });

  it('tessellates an unchanged stroke once across redraws, and again when its width changes', () => {
    const spy = vi.spyOn(inkMath, 'buildStrokeOutline');
    const strokes = [makeStroke('a', 20, 20), makeStroke('b', 20, 80)];
    for (const scale of [1, 1.5, 2]) {
      renderDryPenLayer(fakeCanvas().canvas, strokes, 200, 300, scale, 'cream');
    }
    expect(spy).toHaveBeenCalledTimes(2);
    renderDryPenLayer(fakeCanvas().canvas, [{ ...strokes[0], width: 9 }], 200, 300, 1, 'cream');
    expect(spy).toHaveBeenCalledTimes(3);
    spy.mockRestore();
  });
});

/**
 * Tiny non-antialiased rasterizer. Each pixel keeps the ordered list of paints that hit it, so two
 * canvases compare equal only if every pixel received the same paints in the same order.
 */
class RasterCanvas {
  pixels: string[] = [];
  private w = 0;
  private h = 0;
  readonly ctx = new RasterCtx(this);
  get width() {
    return this.w;
  }
  set width(v: number) {
    this.w = v;
    this.pixels = Array.from({ length: this.w * this.h }, () => '');
  }
  get height() {
    return this.h;
  }
  set height(v: number) {
    this.h = v;
    this.pixels = Array.from({ length: this.w * this.h }, () => '');
  }
  getContext() {
    return this.ctx;
  }
  /** Reported as one string: diffing whole pixel arrays on failure would take minutes. */
  firstDifference(other: RasterCanvas): string | null {
    if (this.w !== other.w || this.h !== other.h) return `size ${this.w}x${this.h}`;
    const i = this.pixels.findIndex((p, k) => p !== other.pixels[k]);
    return i < 0 ? null : `(${i % this.w},${Math.floor(i / this.w)}) ${this.pixels[i]} / ${other.pixels[i]}`;
  }
  asCanvas() {
    return this as unknown as HTMLCanvasElement;
  }
}

type Rect = [number, number, number, number];

class RasterCtx {
  fillStyle = '';
  strokeStyle = '';
  globalAlpha = 1;
  lineWidth = 1;
  lineCap = '';
  lineJoin = '';
  painted = 0;
  private k = 1;
  private clipRect: Rect | null = null;
  private lastRect: Rect | null = null;
  private poly: Array<[number, number]> = [];
  private arcs: Array<[number, number, number]> = [];
  private stack: Array<[number, Rect | null, number]> = [];
  private readonly canvas: RasterCanvas;
  constructor(canvas: RasterCanvas) {
    this.canvas = canvas;
  }
  save() {
    this.stack.push([this.k, this.clipRect, this.globalAlpha]);
  }
  restore() {
    const top = this.stack.pop();
    if (top) [this.k, this.clipRect, this.globalAlpha] = top;
  }
  scale(k: number) {
    this.k *= k;
  }
  beginPath() {
    this.poly = [];
    this.arcs = [];
    this.lastRect = null;
  }
  closePath() {}
  rect(...r: Rect) {
    this.lastRect = r;
  }
  clip() {
    this.clipRect = this.lastRect;
  }
  moveTo(x: number, y: number) {
    this.poly.push([Math.fround(x), Math.fround(y)]);
  }
  lineTo(x: number, y: number) {
    this.moveTo(x, y);
  }
  arc(x: number, y: number, r: number) {
    this.arcs.push([x, y, r]);
  }
  clearRect(x: number, y: number, w: number, h: number) {
    this.each([x, y, w, h], (i) => (this.canvas.pixels[i] = ''));
  }
  private each(r: Rect, fn: (i: number, x: number, y: number) => void) {
    const { width, height } = this.canvas;
    for (let y = Math.max(0, r[1]); y < Math.min(height, r[1] + r[3]); y++) {
      for (let x = Math.max(0, r[0]); x < Math.min(width, r[0] + r[2]); x++) {
        fn(y * width + x, x, y);
      }
    }
  }
  private paint(style: string, hit: (x: number, y: number) => boolean) {
    this.painted++;
    const pad = this.lineWidth + 1;
    const xs = [...this.poly.map((p) => p[0]), ...this.arcs.flatMap((a) => [a[0] - a[2], a[0] + a[2]])];
    const ys = [...this.poly.map((p) => p[1]), ...this.arcs.flatMap((a) => [a[1] - a[2], a[1] + a[2]])];
    const x0 = Math.floor((Math.min(...xs) - pad) * this.k);
    const y0 = Math.floor((Math.min(...ys) - pad) * this.k);
    const x1 = Math.ceil((Math.max(...xs) + pad) * this.k);
    const y1 = Math.ceil((Math.max(...ys) + pad) * this.k);
    const [cx, cy, cw, ch] = this.clipRect ?? [0, 0, this.canvas.width, this.canvas.height];
    this.each([x0, y0, x1 - x0, y1 - y0], (i, px, py) => {
      if (px < cx || py < cy || px >= cx + cw || py >= cy + ch) return;
      if (hit((px + 0.5) / this.k, (py + 0.5) / this.k)) {
        this.canvas.pixels[i] += `${style}@${this.globalAlpha};`;
      }
    });
  }
  fill() {
    const { poly, arcs } = this;
    this.paint(this.fillStyle, (x, y) => {
      if (arcs.some(([ax, ay, r]) => Math.hypot(x - ax, y - ay) <= r)) return true;
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i];
        const b = poly[j];
        if (a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) {
          inside = !inside;
        }
      }
      return inside;
    });
  }
  stroke() {
    const { poly } = this;
    const rSq = (this.lineWidth / 2) ** 2;
    this.paint(this.strokeStyle, (x, y) =>
      poly.some(
        ([bx, by], i) =>
          i > 0 && inkMath.pointToSegmentDistSq(x, y, poly[i - 1][0], poly[i - 1][1], bx, by) <= rSq
      )
    );
  }
  drawImage(src: RasterCanvas, ...a: number[]) {
    const area = (a.length > 2 ? a.slice(4) : [0, 0, src.width, src.height]) as Rect;
    this.each(area, (i, x, y) => {
      // Flat single-layer highlighter: overlapping passes in the scratch collapse to one paint
      const hit = src.pixels[y * src.width + x];
      if (hit) this.canvas.pixels[i] += `${hit.split(';')[0]}@${this.globalAlpha};`;
    });
  }
}

const COLORS = ['#18181b', '#c85a32', '#2563eb'];

function scribble(count: number, tool: 'pen' | 'highlighter'): VectorStroke[] {
  return Array.from({ length: count }, (_, i) =>
    makeStroke(`s${i}`, 4 + ((i * 37) % 70), 8 + ((i * 23) % 80), {
      tool,
      color: COLORS[(i * 7) % 3],
      width: tool === 'pen' ? 3 : 9,
      audioSessionId: i % 2 ? 'rec' : undefined,
      startAudioMs: i * 100,
      endAudioMs: i * 100 + 80,
    })
  );
}

describe('partial dry-layer repaint', () => {
  const W = 120;
  const H = 110;

  it('leaves the pen layer identical to a full render after erase, undo, split, reorder and append', () => {
    const live = new RasterCanvas();
    const all = scribble(12, 'pen');
    const child = makeStroke('child', 30, 40, { color: COLORS[1] });
    const steps: VectorStroke[][] = [
      all,
      all.filter((_, i) => i !== 5),
      all,
      all.flatMap((s, i) => (i === 7 ? [child] : i === 9 ? [] : [s])),
      [...all.slice(3), ...all.slice(0, 3)],
      all.slice(0, 1),
      all,
    ];
    const check = (strokes: VectorStroke[], opts?: { replaySessionId: string; replayTimeMs: number }) => {
      const fresh = new RasterCanvas();
      renderDryPenLayer(fresh.asCanvas(), strokes, W, H, 0.5, 'cream', opts);
      expect(live.firstDifference(fresh)).toBe(null);
    };
    for (const strokes of steps) {
      renderDryPenLayer(live.asCanvas(), strokes, W, H, 0.5, 'cream');
      check(strokes);
    }
    expect(appendDryPenStroke(live.asCanvas(), child, W, H, 0.5, 'cream')).toBe(true);
    check([...all, child]);
    renderDryPenLayer(live.asCanvas(), all, W, H, 0.5, 'cream');
    check(all);
    for (const replayTimeMs of [0, 350, 900]) {
      const opts = { replaySessionId: 'rec', replayTimeMs };
      renderDryPenLayer(live.asCanvas(), all, W, H, 0.5, 'cream', opts);
      check(all, opts);
    }
  }, 30_000);

  it('leaves the highlighter layer identical to a full render after add, erase, undo and recolour', () => {
    const create = vi
      .spyOn(document, 'createElement')
      .mockImplementation(() => new RasterCanvas() as unknown as HTMLElement);
    const live = new RasterCanvas();
    const all = scribble(12, 'highlighter');
    const steps: VectorStroke[][] = [
      all.slice(0, 11),
      all,
      all.filter((_, i) => i !== 5),
      all.slice(1), // first colour group moves later in the compositing order
      all,
      all.map((s, i) => (i === 4 ? { ...s, color: '#22c55e' } : s)),
      [],
      all.slice(0, 2),
    ];
    for (const strokes of steps) {
      renderDryHighlighterLayer(live.asCanvas(), strokes, W, H, 0.5, 'cream');
      const fresh = new RasterCanvas();
      renderDryHighlighterLayer(fresh.asCanvas(), strokes, W, H, 0.5, 'cream');
      expect(live.firstDifference(fresh)).toBe(null);
      expect(live.pixels.some((p) => p !== '')).toBe(strokes.length > 0);
    }
    create.mockRestore();
  }, 30_000);

  it('repaints only the erased area and nothing at all when a replay tick changes no stroke', () => {
    const live = new RasterCanvas();
    const strokes = Array.from({ length: 24 }, (_, i) => makeStroke(`r${i}`, 10, 10 + i * 30));
    renderDryPenLayer(live.asCanvas(), strokes, 100, 740, 0.5, 'light');
    live.ctx.painted = 0;
    renderDryPenLayer(live.asCanvas(), strokes.filter((_, i) => i !== 12), 100, 740, 0.5, 'light');
    expect(live.ctx.painted).toBeLessThanOrEqual(4);

    const opts = { replaySessionId: 'other', replayTimeMs: 0 };
    renderDryPenLayer(live.asCanvas(), strokes, 100, 740, 0.5, 'light', opts);
    live.ctx.painted = 0;
    renderDryPenLayer(live.asCanvas(), strokes, 100, 740, 0.5, 'light', { ...opts, replayTimeMs: 100 });
    expect(live.ctx.painted).toBe(0);
  }, 30_000);
});

describe('lost canvas contents', () => {
  it.each(['contextlost', 'contextrestored'])('repaints every stroke after %s', (type) => {
    const live = new RasterCanvas();
    const listeners = new Map<string, () => void>();
    const canvas = Object.assign(live, {
      addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
    });
    const strokes = scribble(6, 'pen');
    renderDryPenLayer(canvas.asCanvas(), strokes, 120, 110, 0.5, 'cream');
    const painted = canvas.pixels.join('|');
    canvas.pixels.fill('');
    listeners.get(type)!();
    renderDryPenLayer(canvas.asCanvas(), strokes, 120, 110, 0.5, 'cream');
    expect(canvas.pixels.join('|')).toBe(painted);
  });
});

describe('dotted template canvas', () => {
  it('fills every dot once, as separate subpaths of a single fill', () => {
    const ctx = new FakeCtx();
    drawPaperTemplateCanvas(
      ctx as unknown as CanvasRenderingContext2D,
      'dotted',
      'cream',
      612,
      792,
      1,
      { fillBackground: false }
    );
    const geom = getPaperTemplateGeometry('dotted', 612, 792);
    if (geom.kind !== 'dotted') throw new Error('expected dotted geometry');
    const { radiusPt: r } = geom;
    const expected = geom.ysPt.flatMap((y) =>
      geom.xsPt.flatMap((x) => [
        { op: 'moveTo', args: [x + r, y].map(Math.fround) },
        { op: 'arc', args: [x, y, r, 0, Math.PI * 2].map(Math.fround) },
      ])
    );
    expect(ctx.ops.map(({ op, args }) => ({ op, args }))).toEqual([
      ...expected,
      { op: 'fill', args: [] },
    ]);
  });
});
