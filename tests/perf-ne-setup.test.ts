import { describe, expect, it } from 'vitest';
import {
  REPLAY_TAIL_MS,
  collectRevealTimes,
  countRevealed,
  createActiveStrokeLookup,
} from '../src/engine/replayTimeline';
import { captureNearbyZoomAnchor } from '../src/engine/nearbyZoomAnchor';
import { captureZoomAnchor } from '../src/engine/zoomAnchor';
import type { VectorStroke } from '../src/types';

function stroke(id: number, session: string | undefined, start?: number, end?: number) {
  return {
    id: `s${id}`,
    tool: 'pen',
    audioSessionId: session,
    startAudioMs: start,
    endAudioMs: end,
  } as unknown as VectorStroke;
}

/** The per-tick scan the lookup replaces. */
function scan(strokes: VectorStroke[], sessionId: string, ms: number) {
  return strokes.filter(
    (s) =>
      s.audioSessionId === sessionId &&
      s.startAudioMs !== undefined &&
      s.endAudioMs !== undefined &&
      ms >= s.startAudioMs &&
      ms <= s.endAudioMs + 120
  );
}

/** Whether the dry layer draws a replayed stroke solid (see renderDryPenLayer). */
function isSolid(s: VectorStroke, ms: number) {
  if (ms < s.startAudioMs!) return false;
  return !(s.endAudioMs !== undefined && ms <= s.endAudioMs);
}

describe('replay timeline', () => {
  const strokes: VectorStroke[] = [];
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 400; i++) {
    const start = Math.round(rand() * 20000);
    const end = start + Math.round(rand() * 900);
    const kind = i % 10;
    if (kind === 0) strokes.push(stroke(i, 'other', start, end));
    else if (kind === 1) strokes.push(stroke(i, undefined));
    else if (kind === 2) strokes.push(stroke(i, 'a', start));
    else strokes.push(stroke(i, 'a', start, end));
  }

  const times: number[] = [];
  for (let ms = 0; ms < 21500; ms += 8) times.push(ms);
  // Exact boundaries, a rewind and random seeks
  for (const s of strokes.slice(0, 60)) {
    if (s.endAudioMs !== undefined) times.push(s.startAudioMs!, s.endAudioMs + REPLAY_TAIL_MS);
  }
  for (let i = 0; i < 300; i++) times.push(rand() * 21500);

  it('returns the same strokes in the same order as a full scan, across seeks', () => {
    const lookup = createActiveStrokeLookup(strokes, 'a');
    const ids = (list: VectorStroke[]) => list.map((s) => s.id).join();
    expect(times.filter((ms) => ids(lookup(ms)) !== ids(scan(strokes, 'a', ms)))).toEqual([]);
  });

  it('reuses the answer while the active set cannot change', () => {
    const lookup = createActiveStrokeLookup([stroke(1, 'a', 100, 500)], 'a');
    const first = lookup(120);
    expect(first).toHaveLength(1);
    expect(lookup(500 + REPLAY_TAIL_MS)).toBe(first);
    expect(lookup(501 + REPLAY_TAIL_MS)).toHaveLength(0);
  });

  it('changes the reveal count whenever the dry layer would change', () => {
    const reveals = collectRevealTimes([strokes, undefined], 'a');
    const mine = strokes.filter((s) => s.audioSessionId === 'a');
    const missed: number[] = [];
    for (let ms = 8.5; ms < 21500; ms += 8) {
      const prev = ms - 8;
      if (countRevealed(reveals, prev) !== countRevealed(reveals, ms)) continue;
      if (mine.some((s) => isSolid(s, ms) !== isSolid(s, prev))) missed.push(ms);
    }
    expect(missed).toEqual([]);
  });
});

describe('captureNearbyZoomAnchor', () => {
  it('matches measuring every page, for few measurements', () => {
    let seed = 11;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const wrong: unknown[] = [];
    let maxMeasured = 0;
    for (const horizontal of [false, true]) {
      let cursor = -60000;
      const rects = Array.from({ length: 300 }, () => {
        const main = 200 + rand() * 900;
        const cross = 200 + rand() * 900;
        const at = cursor;
        cursor += main + 24;
        const side = 600 - cross / 2;
        return horizontal
          ? { left: at, top: side, width: main, height: cross }
          : { left: side, top: at, width: cross, height: main };
      });
      for (let i = 0; i < 400; i++) {
        const along = -61000 + rand() * (cursor + 62000);
        const across = rand() * 1200;
        const [x, y] = horizontal ? [along, across] : [across, along];
        let measured = 0;
        const rectAt = (n: number) => (measured++, rects[n]);
        const got = captureNearbyZoomAnchor(rects.length, rectAt, horizontal, x, y);
        const want = captureZoomAnchor(rects, x, y);
        if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push({ x, y, got, want });
        if (along > -60000 && along < cursor) maxMeasured = Math.max(maxMeasured, measured);
      }
    }
    expect(wrong).toEqual([]);
    expect(maxMeasured).toBeLessThan(20);
  });
});
