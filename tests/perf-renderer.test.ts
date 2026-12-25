import { describe, expect, it, vi } from 'vitest';
import type { StrokePoint, VectorStroke } from '../src/types';
import * as inkMath from '../src/engine/inkMath';
import { drawVectorStroke, renderDryPenLayer } from '../src/engine/canvasRenderer';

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
