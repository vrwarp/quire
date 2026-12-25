import { describe, expect, it } from 'vitest';
import { ReplayTimeTracker } from '../src/engine/replayTime';
import type { VectorStroke } from '../src/types';

const stroke = (
  id: string,
  startAudioMs?: number,
  endAudioMs?: number,
  over: Partial<VectorStroke> = {}
): VectorStroke => ({
  id,
  pageId: 'p1',
  tool: 'pen',
  color: '#000',
  width: 2,
  points: [],
  bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
  shapeKind: 'freehand',
  audioSessionId: 'aud',
  startAudioMs,
  endAudioMs,
  ...over,
});

/** The per-stroke branch renderDryPenLayer takes during replay. */
const isSolid = (s: VectorStroke, t: number): boolean => {
  if (s.audioSessionId !== 'aud' || s.startAudioMs === undefined) return true;
  if (t < s.startAudioMs) return false;
  return !(s.endAudioMs !== undefined && t <= s.endAudioMs);
};

describe('ReplayTimeTracker', () => {
  const strokes = [
    stroke('a', 100, 220),
    stroke('b', 220, 220),
    stroke('c', 300, 280), // clock skew: ends before it starts
    stroke('d', 220, undefined),
    stroke('e', 500, 900),
    stroke('f', 600, 700),
    stroke('g', undefined, undefined),
    stroke('h', 100, 150, { audioSessionId: 'other' }),
  ];

  it('holds a time that draws every stroke exactly like the live time, including after seeks', () => {
    const tracker = new ReplayTimeTracker();
    const times: number[] = [];
    for (let t = 0; t <= 1000; t += 4) times.push(t);
    times.push(220, 219.99, 220.01, 300, 0, 950, 280, 700, 700.5, 100);
    for (const t of times) {
      const held = tracker.resolve(['p1'], { p1: strokes }, 'aud', t).p1;
      for (const s of strokes) expect(isSolid(s, held), `${s.id}@${t}`).toBe(isSolid(s, t));
    }
  });

  it('changes identity only when a stroke changes state', () => {
    const tracker = new ReplayTimeTracker();
    const seen = new Set<unknown>();
    for (let t = 0; t <= 1000; t += 8) seen.add(tracker.resolve(['p1'], { p1: strokes }, 'aud', t));
    // Initial state plus one per distinct boundary: 220, 300, 700, 900.
    expect(seen.size).toBeLessThanOrEqual(6);
  });

  it('leaves pages without ink from the session out, and resets when replay stops', () => {
    const tracker = new ReplayTimeTracker();
    const other = [stroke('x', 0, 10, { audioSessionId: 'other' })];
    const live = tracker.resolve(['p1', 'p2', 'p3'], { p1: strokes, p2: other }, 'aud', 50);
    expect(Object.keys(live)).toEqual(['p1']);
    expect(tracker.resolve(['p1'], { p1: strokes }, null, 50)).toEqual({});
    expect(tracker.resolve(['p1'], { p1: strokes }, 'aud', 60).p1).toBe(60);
  });
});
