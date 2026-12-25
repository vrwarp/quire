import type { StrokePoint, TapGestureTiming } from '../types';

/**
 * 240 Hz Apple Pencil & Gesture Arbitrator.
 *
 * - Extracts full 240 Hz coalesced stylus samples (`getCoalescedEvents()`) and UIKit
 *   trajectory predictions (`getPredictedEvents()`), plus `pressure`, `altitudeAngle`,
 *   and `azimuthAngle` (Safari 18.2+ / iPadOS 18.2+).
 * - De-quantizes WebKit's 1ms Spectre-rounded `timeStamp` across coalesced 240 Hz sub-samples
 *   so velocity/acceleration derivatives remain smooth at 4.167 ms sub-frame intervals.
 * - Enforces left- & right-handed palm rejection during active pen contact plus a 250 ms
 *   cooldown guard window so wrist touches never trigger accidental taps or pan jumps.
 */

import { pointToSegmentDistSq } from './inkMath';

export interface UnpackedStylusBatch {
  coalesced: Array<{ point: StrokePoint; exactTimeMs: number }>;
  predicted: StrokePoint[];
  maxRawTimeStamp: number;
}

/**
 * Strips overlapping historical `coalescedTouchesForTouch` windows concatenated by WebKit's
 * `EventDispatcher::touchEvent` (`EventDispatcher.cpp:255`), which otherwise jump backward
 * onto an already-recorded curve segment and create a straight-chord "double line" lens.
 */
export function filterCoalescedReplayPoints<T extends { point: StrokePoint }>(
  candidates: T[],
  committedPoints: StrokePoint[]
): T[] {
  if (candidates.length === 0 || committedPoints.length < 4) {
    return candidates;
  }

  const out: T[] = [];
  let prev = committedPoints[committedPoints.length - 1];
  const prev2 = committedPoints[committedPoints.length - 2];
  let dirX = prev.x - prev2.x;
  let dirY = prev.y - prev2.y;
  let dirLen = Math.hypot(dirX, dirY);
  if (dirLen > 1e-4) {
    dirX /= dirLen;
    dirY /= dirLen;
  }

  const recentStart = Math.max(0, committedPoints.length - 120);
  let skippingReplay = false;

  const isOnCommittedWake = (x: number, y: number, endExclusive: number): boolean => {
    for (let i = recentStart; i < endExclusive - 1; i++) {
      const a = committedPoints[i];
      const b = committedPoints[i + 1];
      if (pointToSegmentDistSq(x, y, a.x, a.y, b.x, b.y) <= 25.0) {
        // Within 5.0 pt of the already-recorded stroke ribbon
        return true;
      }
    }
    return false;
  };

  for (let idx = 0; idx < candidates.length; idx++) {
    const item = candidates[idx];
    const p = item.point;
    const stepX = p.x - prev.x;
    const stepY = p.y - prev.y;
    const stepDist = Math.hypot(stepX, stepY);

    if (skippingReplay) {
      if (stepDist < 0.15) {
        continue;
      }
      const forwardProj = stepX * dirX + stepY * dirY;
      // Stay in skippingReplay while re-tracing the already-committed wake behind `prev`;
      // resume immediately once a sample advances forward past the tip!
      if (forwardProj > 0.2 && !isOnCommittedWake(p.x, p.y, committedPoints.length)) {
        skippingReplay = false;
      } else if (isOnCommittedWake(p.x, p.y, committedPoints.length)) {
        continue;
      } else {
        skippingReplay = false;
      }
    } else if (stepDist > 10.0 && dirLen > 1e-4) {
      const dot = (stepX / stepDist) * dirX + (stepY / stepDist) * dirY;
      // Abrupt >10 pt backward jump directly onto our own recent wake = WebKit coalesced overlap!
      if (dot < -0.35 && isOnCommittedWake(p.x, p.y, committedPoints.length - 1)) {
        skippingReplay = true;
        continue;
      }
    }

    out.push(item);
    if (stepDist > 0.25) {
      dirX = stepX / stepDist;
      dirY = stepY / stepDist;
      dirLen = 1;
    }
    prev = p;
  }

  return out;
}

export function hasStylusTouch(list: TouchList): boolean {
  for (let i = 0; i < list.length; i++) {
    const t = list[i] as Touch & { touchType?: string };
    if (t.touchType === 'stylus') return true;
  }
  return false;
}

/**
 * Returns only direct (non-stylus) touches whose target lives inside `container`.
 * Prevents touches on UI chrome (e.g. toolbar or header buttons) from
 * bleeding into canvas pinch-to-zoom, double-tap, or multi-finger undo/redo recognizers.
 */
export function getScopedFingerTouches(list: TouchList, container: HTMLElement): Touch[] {
  const out: Touch[] = [];
  for (let i = 0; i < list.length; i++) {
    const t = list[i] as Touch & { touchType?: string };
    if (t.touchType === 'stylus') continue;
    if (t.target instanceof Node && container.contains(t.target)) {
      out.push(t);
    }
  }
  return out;
}

/**
 * Contact diameter (CSS px) at or above which a direct touch is treated as a palm or side of
 * the hand rather than a fingertip. Calibrated from on-device input traces (iPad, Safari 27):
 * UIKit quantizes the contact ellipse in ~20.86 px steps, fingertips report 41.7–83.4 px and
 * resting palms / knuckles 104.3–250.3 px, so the cut sits midway between the two populations.
 */
export const PALM_CONTACT_MIN_PX = 94;

export function isPalmSizedContact(width: number, height: number): boolean {
  return Math.max(width || 0, height || 0) >= PALM_CONTACT_MIN_PX;
}

/** `Touch` flavour of `isPalmSizedContact` (radii are half-extents; absent radii count as a finger). */
export function isPalmSizedTouch(t: Touch): boolean {
  return isPalmSizedContact((t.radiusX || 0) * 2, (t.radiusY || 0) * 2);
}

/**
 * Span change or centroid travel (CSS px) two fingers must exceed before the contact is treated
 * as a two-finger drag. Below it the pair is only "armed": nothing moves, and a two-finger tap
 * (Undo) stays recognizable. Past it the page scrolls with the fingers; whether it also zooms
 * is decided separately by `hasPinchZoomIntent`.
 */
export const PINCH_ENGAGE_SLOP_PX = 8;

export function hasPinchExceededSlop(
  startDist: number,
  dist: number,
  startMidX: number,
  startMidY: number,
  midX: number,
  midY: number
): boolean {
  return (
    Math.abs(dist - startDist) >= PINCH_ENGAGE_SLOP_PX ||
    Math.hypot(midX - startMidX, midY - startMidY) >= PINCH_ENGAGE_SLOP_PX
  );
}

/**
 * A two-finger drag is a scroll until the fingers clearly spread or close: zooming starts only
 * once the span has changed by `PINCH_ZOOM_SLOP_PX`, and by at least `PINCH_ZOOM_PAN_RATIO` of
 * the distance the pair has travelled together (capped at `PINCH_ZOOM_SLOP_MAX_PX` so a pinch
 * can still follow a long scroll). Calibrated from on-device traces: two-finger scrolls drifted
 * the span by 8–35 px over 165–360 px of travel, a glancing two-finger tap by 19–21 px, the
 * smallest deliberate pinch by 45 px over 9 px of travel, and a pinch with one finger planted
 * changes the span at twice the travel.
 */
export const PINCH_ZOOM_SLOP_PX = 30;
export const PINCH_ZOOM_SLOP_MAX_PX = 64;
export const PINCH_ZOOM_PAN_RATIO = 1;

/** Span change needed to start zooming after the pair has travelled this far from landing. */
export function pinchZoomSlop(
  landMidX: number,
  landMidY: number,
  midX: number,
  midY: number
): number {
  const travel = Math.hypot(midX - landMidX, midY - landMidY);
  return Math.min(
    PINCH_ZOOM_SLOP_MAX_PX,
    Math.max(PINCH_ZOOM_SLOP_PX, travel * PINCH_ZOOM_PAN_RATIO)
  );
}

/** All positions are measured from where the two fingers LANDED, not from the pan anchor. */
export function hasPinchZoomIntent(
  landDist: number,
  dist: number,
  landMidX: number,
  landMidY: number,
  midX: number,
  midY: number
): boolean {
  return Math.abs(dist - landDist) >= pinchZoomSlop(landMidX, landMidY, midX, midY);
}

/**
 * Span the zoom acts on once a pinch has started zooming. `deadZone` is the span change that
 * was spent proving intent (`pinchZoomSlop` at that moment). Rather than jump by it, or lose it
 * for good (a small pinch would barely zoom), the zoom starts from identity and catches up at
 * twice the finger rate until the fingers are `2 * deadZone` from where they landed; from
 * there it is the true span.
 */
export function pinchZoomSpan(landDist: number, dist: number, deadZone: number): number {
  const delta = dist - landDist;
  const travelled = Math.abs(delta);
  if (travelled >= deadZone * 2) return dist;
  return landDist + Math.sign(delta) * Math.max(0, travelled - deadZone) * 2;
}

function hasPalmSizedTouch(touches: ArrayLike<Touch>): boolean {
  for (let i = 0; i < touches.length; i++) {
    if (isPalmSizedTouch(touches[i])) return true;
  }
  return false;
}

export class PalmRejectionGuard {
  private penActive = false;
  private lastPenUpAt = -Infinity;
  private readonly guardWindowMs: number;

  constructor(guardWindowMs = 250) {
    this.guardWindowMs = guardWindowMs;
  }

  notePenDown(): void {
    this.penActive = true;
  }

  notePenUp(): void {
    this.penActive = false;
    this.lastPenUpAt = performance.now();
  }

  reset(): void {
    this.penActive = false;
    this.lastPenUpAt = -Infinity;
  }

  isPenActive(): boolean {
    return this.penActive;
  }

  isInCooldown(): boolean {
    return !this.penActive && performance.now() - this.lastPenUpAt < this.guardWindowMs;
  }

  shouldRejectTouch(e: PointerEvent): boolean {
    if (e.pointerType !== 'touch') return false;
    return this.isSuppressedNow();
  }

  isSuppressedNow(): boolean {
    if (this.penActive) return true;
    return performance.now() - this.lastPenUpAt < this.guardWindowMs;
  }

  /**
   * True while the pen is down or was lifted less than `windowMs` ago. Lets tap recognizers
   * that are never wanted mid-handwriting (double-tap zoom) look back further than the short
   * `guardWindowMs` cooldown, which only covers the wrist settling right after pen-up.
   */
  hadPenContactWithin(windowMs: number): boolean {
    return this.penActive || performance.now() - this.lastPenUpAt < windowMs;
  }
}

export function unpackPointerSamples(
  e: PointerEvent,
  toPageCoords: (clientX: number, clientY: number) => { x: number; y: number },
  strokeStartPerf: number,
  lastBatchPerf: number,
  lastRawTimeStamp = 0,
  committedPoints: StrokePoint[] = []
): UnpackedStylusBatch {
  const rawCoalesced =
    typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
  const rawList = rawCoalesced && rawCoalesced.length > 0 ? rawCoalesced : [e];

  // 1. Filter out non-monotonic or stale historical coalesced events from previous batches
  const monotonicList: PointerEvent[] = [];
  let maxSeenRawTs = lastRawTimeStamp;
  for (let i = 0; i < rawList.length; i++) {
    const pe = rawList[i];
    const ts = pe.timeStamp || 0;
    if (ts > 0) {
      // Strictly older than previous batch or older than an earlier sub-event in this batch -> stale replay!
      if (lastRawTimeStamp > 0 && ts < lastRawTimeStamp - 0.05) {
        continue;
      }
      if (ts < maxSeenRawTs - 0.05) {
        continue;
      }
      if (ts > maxSeenRawTs) {
        maxSeenRawTs = ts;
      }
    }
    monotonicList.push(pe);
  }
  const coalescedList = monotonicList.length > 0 ? monotonicList : [e];

  const rawPredicted =
    typeof e.getPredictedEvents === 'function' ? e.getPredictedEvents() : [];

  const nowPerf = e.timeStamp || performance.now();
  if (nowPerf > maxSeenRawTs) maxSeenRawTs = nowPerf;
  const spanMs = Math.max(4.0, Math.min(24.0, nowPerf - lastBatchPerf));
  const count = coalescedList.length;

  const mapPoint = (pe: PointerEvent, exactTimeMs: number): StrokePoint => {
    const pt = toPageCoords(pe.clientX, pe.clientY);
    const anyPe = pe as PointerEvent & { altitudeAngle?: number; azimuthAngle?: number };
    return {
      x: pt.x,
      y: pt.y,
      pressure: pe.pointerType === 'pen' ? pe.pressure || 0.5 : 0.5,
      altitude: anyPe.altitudeAngle ?? Math.PI / 2,
      azimuth: anyPe.azimuthAngle ?? 0,
      dtMs: Math.max(0, Math.round(exactTimeMs - strokeStartPerf)),
    };
  };

  const hasDistinctSubframeTimestamps =
    count === 1
      ? Boolean(coalescedList[0].timeStamp && coalescedList[0].timeStamp > lastBatchPerf)
      : coalescedList.every((pe, idx) => {
          if (!pe.timeStamp) return false;
          const prevT = idx === 0 ? lastBatchPerf : coalescedList[idx - 1].timeStamp;
          return pe.timeStamp - prevT > 1.5;
        });

  const mappedCoalesced = coalescedList.map((pe, idx) => {
    const interpolatedTime = nowPerf - spanMs * ((count - 1 - idx) / count);
    const exactTimeMs = hasDistinctSubframeTimestamps ? pe.timeStamp : interpolatedTime;
    return {
      point: mapPoint(pe, exactTimeMs),
      exactTimeMs,
    };
  });

  const coalesced = filterCoalescedReplayPoints(mappedCoalesced, committedPoints);

  const predicted = rawPredicted.slice(0, 3).map((pe, idx) => {
    const predTime = nowPerf + (idx + 1) * 4.167;
    return mapPoint(pe, predTime);
  });

  return { coalesced, predicted, maxRawTimeStamp: maxSeenRawTs };
}

/**
 * Longest a 2/3-finger tap may last, first finger down to last finger up, per the
 * "Two/Three-Finger Tap Timing" setting. Longer is more forgiving of a slow tap and more
 * likely to read two resting fingers as one.
 */
export const MULTI_FINGER_TAP_MAX_MS: Record<TapGestureTiming, number> = {
  short: 150,
  medium: 300,
  long: 450,
  longest: 600,
};

/** Farthest (CSS px) any finger of a 2/3-finger tap may stray from where it landed. */
export const MULTI_FINGER_TAP_MOVE_PX = 14;

/**
 * A quick tap often glances: on-device traces show one finger skidding 20–25 px during taps
 * lasting 37–122 ms. Nothing that brief is a scroll or a pinch (the fastest real gestures cover
 * 60+ px in that time), so taps this short get a wider movement allowance.
 */
export const MULTI_FINGER_QUICK_TAP_MS = 150;
export const MULTI_FINGER_QUICK_TAP_MOVE_PX = 30;

/**
 * Multi-finger tap recognizer for 2-finger Undo and 3-finger Redo (CUJ 2),
 * scoped to `target` (excluding UI chrome touches) and guarded against Apple Pencil
 * contact, palm-rejection cooldown windows, palm-sized contacts, and OS touch cancellations.
 *
 * `shouldSuppress` is sampled on every touch event of the sequence. A two-finger tap and a
 * pinch begin with the very same touchstart, so it must NOT report a pinch that is merely
 * armed (two fingers resting) or only scrolling: finger travel is judged here, so only a pinch
 * that has started to zoom may veto the tap.
 *
 * `getMaxTapMs` is read when the last finger lifts, so a settings change applies to the next
 * tap without re-attaching. It defaults to the medium window.
 */
export function attachMultiFingerUndoRedo(
  target: HTMLElement,
  handlers: {
    onUndo: () => void;
    onRedo: () => void;
    shouldSuppress?: () => boolean;
    getMaxTapMs?: () => number;
  }
): () => void {
  let maxTouches = 0;
  let startAt = 0;
  let maxMove = 0;
  let invalidated = false;
  const startPositions = new Map<number, { x: number; y: number }>();

  const resetState = () => {
    maxTouches = 0;
    maxMove = 0;
    invalidated = false;
    startPositions.clear();
  };

  const onTouchStart = (e: TouchEvent) => {
    // Every finger on the glass has just landed, so this is a new sequence. Leftover state means
    // the last lift never reached `target`: a touch keeps firing on the element it began on, and
    // a page's canvas is removed once that page has scrolled far enough away under the finger.
    if (e.touches.length === e.changedTouches.length) resetState();
    const scoped = getScopedFingerTouches(e.touches, target);
    if (
      handlers.shouldSuppress?.() ||
      hasStylusTouch(e.touches) ||
      hasStylusTouch(e.changedTouches) ||
      hasPalmSizedTouch(scoped)
    ) {
      invalidated = true;
      return;
    }
    if (scoped.length === 0) return;

    if (maxTouches === 0) {
      // `invalidated` is kept: a contact that already spoiled this sequence (the wrist landing
      // during the pen cooldown) may still be down, and one more must not turn it into a tap.
      startAt = performance.now();
      maxMove = 0;
      startPositions.clear();
    }

    maxTouches = Math.max(maxTouches, scoped.length);
    for (let i = 0; i < scoped.length; i++) {
      const t = scoped[i];
      if (!startPositions.has(t.identifier)) {
        startPositions.set(t.identifier, { x: t.clientX, y: t.clientY });
      }
    }
  };

  // A contact can land fingertip-sized and flatten into a palm, and a finger can lift from a
  // new spot without an intervening touchmove, so both checks run on every move AND on lift.
  // `shouldSuppress` is re-sampled here as well: fingers usually lift in separate touchend
  // events and a pinch commits on the FIRST of them, so by the last one it no longer shows.
  const trackChangedTouches = (e: TouchEvent) => {
    if (invalidated || maxTouches === 0) return;
    if (handlers.shouldSuppress?.()) {
      invalidated = true;
      return;
    }
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      const origin = startPositions.get(t.identifier);
      if (!origin) continue;
      maxMove = Math.max(maxMove, Math.hypot(t.clientX - origin.x, t.clientY - origin.y));
      if (isPalmSizedTouch(t)) {
        invalidated = true;
      }
    }
  };

  const onTouchMove = trackChangedTouches;

  const onTouchEnd = (e: TouchEvent) => {
    trackChangedTouches(e);
    const remaining = getScopedFingerTouches(e.touches, target);
    if (remaining.length !== 0) return;
    const elapsed = performance.now() - startAt;
    const maxTapMs = handlers.getMaxTapMs?.() ?? MULTI_FINGER_TAP_MAX_MS.medium;
    const stayedPut =
      maxMove <= MULTI_FINGER_TAP_MOVE_PX ||
      (elapsed <= MULTI_FINGER_QUICK_TAP_MS && maxMove <= MULTI_FINGER_QUICK_TAP_MOVE_PX);
    if (!invalidated && stayedPut && elapsed < maxTapMs && !handlers.shouldSuppress?.()) {
      if (maxTouches === 2) handlers.onUndo();
      else if (maxTouches === 3) handlers.onRedo();
    }
    resetState();
  };

  const onTouchCancel = () => {
    resetState();
  };

  target.addEventListener('touchstart', onTouchStart, { passive: true });
  target.addEventListener('touchmove', onTouchMove, { passive: true });
  target.addEventListener('touchend', onTouchEnd, { passive: true });
  target.addEventListener('touchcancel', onTouchCancel, { passive: true });

  return () => {
    target.removeEventListener('touchstart', onTouchStart);
    target.removeEventListener('touchmove', onTouchMove);
    target.removeEventListener('touchend', onTouchEnd);
    target.removeEventListener('touchcancel', onTouchCancel);
  };
}
