import type { VectorStroke } from '../types';

/** A finished stroke stays on the wet replay layer this long, until its dry copy is painted. */
export const REPLAY_TAIL_MS = 120;

/**
 * Strokes of `sessionId` being written at a playback time, in page order. The returned lookup
 * reuses its previous answer until the next stroke starts or the first active one ends, so a
 * playback tick does not rescan the page.
 */
export function createActiveStrokeLookup(
  strokes: VectorStroke[],
  sessionId: string
): (ms: number) => VectorStroke[] {
  const timed = strokes.filter(
    (s) =>
      s.audioSessionId === sessionId && s.startAudioMs !== undefined && s.endAudioMs !== undefined
  );
  let active: VectorStroke[] = [];
  let validFrom = Infinity;
  let nextStart = -Infinity;
  let firstEnd = -Infinity;
  return (ms) => {
    if (ms >= validFrom && ms < nextStart && ms <= firstEnd) return active;
    active = [];
    validFrom = ms;
    nextStart = Infinity;
    firstEnd = Infinity;
    for (const s of timed) {
      const start = s.startAudioMs!;
      const end = s.endAudioMs! + REPLAY_TAIL_MS;
      if (start > ms) {
        if (start < nextStart) nextStart = start;
      } else if (ms <= end) {
        active.push(s);
        if (end < firstEnd) firstEnd = end;
      }
    }
    return active;
  };
}

/** Sorted playback times at which the dry layer turns a ghosted stroke of `sessionId` solid. */
export function collectRevealTimes(
  strokeLists: Array<VectorStroke[] | undefined>,
  sessionId: string
): Float64Array {
  const times: number[] = [];
  for (const list of strokeLists) {
    if (!list) continue;
    for (const s of list) {
      if (s.audioSessionId !== sessionId || s.startAudioMs === undefined) continue;
      times.push(s.endAudioMs ?? s.startAudioMs);
    }
  }
  return Float64Array.from(times).sort();
}

/** How many of the sorted `times` lie strictly before `ms`. */
export function countRevealed(times: Float64Array, ms: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
