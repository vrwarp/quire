import type { VectorStroke } from '../types';

/** Number of entries in ascending `sorted` that are < t (or <= t when `inclusive`). */
function countBelow(sorted: Float64Array, t: number, inclusive: boolean): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < t || (inclusive && sorted[mid] === t)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Holds the audio-replay time handed to one page's dry pen layer until a stroke actually changes
 * state there. `renderDryPenLayer` ghosts a session stroke until the audio passes its end and
 * draws it solid afterwards; between two such moments the layer is pixel-identical, so redrawing
 * it for each playback tick is wasted work.
 */
class PageReplayHold {
  private strokes: VectorStroke[] | null = null;
  private sessionId = '';
  /** Strokes turning solid at t > value. */
  private after = new Float64Array(0);
  /** Strokes turning solid at t >= value. */
  private from = new Float64Array(0);
  private solidCount = -1;
  private heldMs = 0;

  /** Null when no stroke here belongs to the session, i.e. replay cannot change this page. */
  resolve(strokes: VectorStroke[], sessionId: string, timeMs: number): number | null {
    if (this.strokes !== strokes || this.sessionId !== sessionId) {
      this.strokes = strokes;
      this.sessionId = sessionId;
      const after: number[] = [];
      const from: number[] = [];
      for (const s of strokes) {
        if (s.tool !== 'pen' || s.audioSessionId !== sessionId || s.startAudioMs === undefined) {
          continue;
        }
        if (s.endAudioMs !== undefined && s.endAudioMs >= s.startAudioMs) after.push(s.endAudioMs);
        else from.push(s.startAudioMs);
      }
      this.after = Float64Array.from(after).sort();
      this.from = Float64Array.from(from).sort();
      this.solidCount = -1;
    }
    if (this.after.length + this.from.length === 0) return null;
    // The solid set only grows with time, so its size identifies it.
    const solid = countBelow(this.after, timeMs, false) + countBelow(this.from, timeMs, true);
    if (solid !== this.solidCount) {
      this.solidCount = solid;
      this.heldMs = timeMs;
    }
    return this.heldMs;
  }
}

export type ReplayTimes = Readonly<Record<string, number>>;

const NO_REPLAY: ReplayTimes = {};

/** Replay times of the mounted pages; `resolve` returns the same object until one changes. */
export class ReplayTimeTracker {
  private holds = new Map<string, PageReplayHold>();
  private last: ReplayTimes = NO_REPLAY;

  resolve(
    pageIds: string[],
    strokesByPage: Record<string, VectorStroke[]>,
    sessionId: string | null,
    timeMs: number
  ): ReplayTimes {
    if (!sessionId) {
      this.holds.clear();
      this.last = NO_REPLAY;
      return NO_REPLAY;
    }
    for (const id of this.holds.keys()) {
      if (!pageIds.includes(id)) this.holds.delete(id);
    }
    const next: Record<string, number> = {};
    let count = 0;
    let same = true;
    for (const id of pageIds) {
      const strokes = strokesByPage[id];
      if (!strokes || strokes.length === 0) continue;
      let hold = this.holds.get(id);
      if (!hold) this.holds.set(id, (hold = new PageReplayHold()));
      const held = hold.resolve(strokes, sessionId, timeMs);
      if (held === null) continue;
      next[id] = held;
      count += 1;
      if (this.last[id] !== held) same = false;
    }
    if (same && count === Object.keys(this.last).length) return this.last;
    this.last = next;
    return next;
  }
}
