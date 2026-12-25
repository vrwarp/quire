import { describe, expect, it } from 'vitest';
import { computeBBox } from '../src/engine/inkMath';
import { PageSpatialIndex } from '../src/engine/spatialIndex';
import type { StrokePoint, VectorStroke } from '../src/types';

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
});
