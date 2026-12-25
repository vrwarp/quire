import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeBBox, partialEraseStroke } from '../src/engine/inkMath';
import {
  PageSpatialIndex,
  computePageLayoutOffsets,
  findActivePageIndexBinary,
} from '../src/engine/spatialIndex';
import type { PageDescriptor, StrokePoint, VectorStroke } from '../src/types';

const makePt = (x: number, y: number, dtMs = 0): StrokePoint => ({
  x,
  y,
  pressure: 0.5,
  altitude: 1.2,
  azimuth: 0,
  dtMs,
});

const makeStroke = (id: string, points: StrokePoint[], width = 2.2): VectorStroke => ({
  id,
  pageId: 'pg',
  tool: 'pen',
  color: '#18181b',
  width,
  points,
  bbox: computeBBox(points, width),
});

describe('PageSpatialIndex stability', () => {
  it('re-indexes a moved stroke when another stroke was drawn before the next query', () => {
    const a = makeStroke('a', [makePt(20, 20), makePt(40, 20)]);
    const b = makeStroke('b', [makePt(20, 300), makePt(40, 300)]);
    const index = new PageSpatialIndex(48);
    index.sync([a, b]);

    // Lasso-move `a`, then draw `c`: one stroke longer and the previous last stroke is unchanged
    const movedA = makeStroke('a', [makePt(420, 520), makePt(440, 520)]);
    const c = makeStroke('c', [makePt(20, 600), makePt(40, 600)]);
    index.sync([movedA, b, c]);

    expect(index.queryPoint(30, 20, 8)).toEqual([]);
    expect(index.queryPoint(430, 520, 8)).toEqual([movedA]);
    expect(index.queryPoint(30, 600, 8)).toEqual([c]);
  });

  it('indexes strokes with absurd bounds from a damaged archive without hanging', () => {
    const normal = makeStroke('n', [makePt(20, 20), makePt(40, 20)]);
    const huge: VectorStroke = {
      ...makeStroke('h', [makePt(200, 200), makePt(240, 200)]),
      bbox: { minX: -2e5, minY: -2e5, maxX: 2e5, maxY: 2e5 },
    };
    const infinite: VectorStroke = {
      ...makeStroke('i', [makePt(300, 300), makePt(340, 300)]),
      bbox: { minX: 0, minY: 0, maxX: Infinity, maxY: Infinity },
    };
    const index = new PageSpatialIndex(48);
    const t0 = performance.now();
    index.sync([normal, huge, infinite]);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(index.queryPoint(30, 20, 8).map((s) => s.id).sort()).toEqual(['h', 'i', 'n']);
    expect(index.queryPoint(-5000, 20, 8).map((s) => s.id)).toEqual(['h']);
  });
});

describe('PageSpatialIndex inverted bounds', () => {
  it('does not walk a huge row range when the x bounds are inverted', () => {
    const inverted: VectorStroke = {
      ...makeStroke('v', [makePt(20, 20), makePt(40, 20)]),
      bbox: { minX: 500, minY: 0, maxX: 0, maxY: 1e10 },
    };
    const index = new PageSpatialIndex(48);
    const t0 = performance.now();
    index.sync([inverted]);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('partialEraseStroke stability', () => {
  it('reports no change when a resting eraser hits the same spot again', () => {
    let seq = 0;
    for (let k = 0; k < 200; k++) {
      const pts: StrokePoint[] = [];
      let x = 100 + k * 1.37;
      let y = 200 + k * 0.73;
      for (let i = 0; i < 40; i++) {
        pts.push(makePt(x, y, i * 4));
        const angle = k * 0.31 + Math.sin(i * 0.4 + k) * 0.9;
        x += Math.cos(angle) * 3;
        y += Math.sin(angle) * 3;
      }
      const cx = pts[20].x + 0.3;
      const cy = pts[20].y - 0.2;
      const cut = partialEraseStroke(makeStroke('s', pts), cx, cy, 8, () => `c_${++seq}`);
      expect(cut).not.toBeNull();
      expect(cut!.length).toBeGreaterThan(0);
      for (const child of cut!) {
        expect(partialEraseStroke(child, cx, cy, 8, () => `c_${++seq}`)).toBeNull();
      }
    }
  });

  it('still erases segments shorter than the sliver tolerance that lie inside the eraser', () => {
    const pts = Array.from({ length: 5 }, (_, i) => makePt(100 + i * 5e-4, 100, i));
    expect(partialEraseStroke(makeStroke('tiny', pts), 100, 100, 8, () => 'x')).toEqual([]);
  });
});

describe('page layout offsets stability', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/styles/index.css'), 'utf8');
  const px = (selector: string, prop: string): number[] => {
    const start = css.indexOf(`\n${selector} {`);
    const rule = css.slice(start, css.indexOf('}', start));
    const value = new RegExp(`\\b${prop}: ([^;]+);`).exec(rule)![1];
    return value.split(' ').map(parseFloat);
  };

  it('resolves the page really on screen at the end of a 400-page note', () => {
    const pages: PageDescriptor[] = Array.from({ length: 400 }, (_, i) => ({
      pageId: `p_${i}`,
      orderKey: String(i),
      widthPt: 612,
      heightPt: 792,
      source: { kind: 'template', template: 'lined', theme: 'cream' },
    }));
    const zoom = 0.5;
    for (const direction of ['vertical', 'horizontal'] as const) {
      const gap = px(`.stage-pages-track.dir-${direction}`, 'gap')[0];
      const padding = px(
        direction === 'vertical' ? '.stage-scroller' : '.stage-scroller.dir-horizontal',
        'padding'
      );
      const lead = direction === 'vertical' ? padding[0] : padding[3];
      const dim = (direction === 'vertical' ? 792 : 612) * zoom;
      const offsets = computePageLayoutOffsets(pages, zoom, direction);
      for (const i of [0, 1, 200, 390]) {
        const start = lead + i * (dim + gap);
        expect(offsets.starts[i]).toBe(start);
        expect(findActivePageIndexBinary(offsets, start + dim / 2)).toBe(i);
      }
    }
  });
});
