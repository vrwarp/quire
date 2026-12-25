import type { BBox, PageDescriptor, ScrollDirection, VectorStroke } from '../types';
import { bboxesIntersect } from './inkMath';

/** Most grid cells one stroke may occupy (~3000 pt square); larger ones skip the grid. */
const MAX_CELLS_PER_STROKE = 4096;

interface IndexedStroke {
  stroke: VectorStroke;
  /** Ascending along the page's stroke array; fractional for strokes spliced in between. */
  order: number;
  /** Last query that visited this stroke (dedupes multi-cell strokes without a Set). */
  queryStamp: number;
}

/**
 * Dynamic 2D Spatial Grid Index (R-tree / Uniform Spatial Hash) per Page.
 *
 * Keeps eraser, lasso, and audio tap-to-jump queries well under 0.15ms even on pages
 * with 5,000+ dense handwritten strokes (vs. O(N) linear scan).
 */
export class PageSpatialIndex {
  private readonly cellSize: number;
  private cells = new Map<number, IndexedStroke[]>();
  private entriesById = new Map<string, IndexedStroke>();
  private entries: IndexedStroke[] = [];
  /** Strokes whose bounds are too large to spread over the grid; checked on every query. */
  private oversized: IndexedStroke[] = [];
  private strokeRef: VectorStroke[] | null = null;
  private strokeCount = 0;
  private hasDuplicateIds = false;
  private queryStamp = 0;

  constructor(cellSize = 48) {
    this.cellSize = cellSize;
  }

  private cellKey(cx: number, cy: number): number {
    // Supports page coordinates up to ±32767 cells (~1.5M pt) without string allocation.
    // On-page cells stay small integers, which V8 hashes without boxing a double.
    return (cy << 16) | (cx & 0xffff);
  }

  sync(strokes: VectorStroke[]): void {
    if (this.strokeRef === strokes && this.strokeCount === strokes.length) return;
    if (this.strokeRef === null || this.hasDuplicateIds || !this.applyDelta(strokes)) {
      this.rebuild(strokes);
    }
    this.hasDuplicateIds = this.entriesById.size !== strokes.length;
    this.strokeRef = strokes;
    this.strokeCount = strokes.length;
  }

  private rebuild(strokes: VectorStroke[]): void {
    this.cells.clear();
    this.oversized = [];
    this.entriesById.clear();
    this.entries = strokes.map((stroke, order) => ({ stroke, order, queryStamp: 0 }));
    for (const entry of this.entries) this.insert(entry);
  }

  /**
   * Patches only the strokes that differ from the previous snapshot (strokes are immutable, so
   * identity is enough): an eraser drag yields a new array per hit, and re-bucketing the whole
   * page each time is what made it O(N). Returns false, with the index untouched, when a full
   * rebuild is needed (reordered strokes, mostly changed page, no numeric room left).
   */
  private applyDelta(strokes: VectorStroke[]): boolean {
    const prev = this.entries;
    const next: IndexedStroke[] = [];
    const removed: IndexedStroke[] = [];
    const added: IndexedStroke[] = [];
    const addedAt: number[] = [];
    const maxChanges = 32 + (strokes.length >> 2);

    let i = 0;
    let j = 0;
    while (i < prev.length || j < strokes.length) {
      if (i < prev.length && j < strokes.length && prev[i].stroke === strokes[j]) {
        next.push(prev[i++]);
        j++;
        continue;
      }
      if (j < strokes.length && this.entriesById.get(strokes[j].id)?.stroke !== strokes[j]) {
        const entry = { stroke: strokes[j++], order: 0, queryStamp: 0 };
        added.push(entry);
        addedAt.push(next.length);
        next.push(entry);
      } else if (i < prev.length) {
        removed.push(prev[i++]);
      } else {
        return false; // A kept stroke moved to another position
      }
      if (added.length + removed.length > maxChanges) return false;
    }

    // Number each run of new strokes evenly between its two kept neighbours.
    for (let start = 0, end = 0; start < added.length; start = end) {
      do end++;
      while (end < added.length && addedAt[end] === addedAt[end - 1] + 1);
      const count = end - start;
      const before = addedAt[start] - 1;
      const after = addedAt[end - 1] + 1;
      const lo = before >= 0 ? next[before].order : -1;
      const hi = after < next.length ? next[after].order : lo + count + 1;
      const step = (hi - lo) / (count + 1);
      if (step < 1e-6) return false;
      for (let k = 0; k < count; k++) added[start + k].order = lo + step * (k + 1);
    }

    for (const entry of removed) this.remove(entry);
    for (const entry of added) this.insert(entry);
    this.entries = next;
    return true;
  }

  /** Grid cells covered by `b`, or null when it is too large (or not a number) for the grid. */
  private cellRange(b: BBox): { minCx: number; maxCx: number; minCy: number; maxCy: number } | null {
    const minCx = Math.floor(b.minX / this.cellSize);
    const maxCx = Math.floor(b.maxX / this.cellSize);
    const minCy = Math.floor(b.minY / this.cellSize);
    const maxCy = Math.floor(b.maxY / this.cellSize);

    // A damaged or foreign archive can carry absurd bounds (even Infinity, from a JSON `1e999`);
    // walking their cells would hang the app. Negated so NaN also lands here. Each side is checked
    // too: inverted x bounds make the area negative while the y loop still runs for billions.
    const cols = maxCx - minCx + 1;
    const rows = maxCy - minCy + 1;
    const max = MAX_CELLS_PER_STROKE;
    if (!(cols <= max && rows <= max && cols * rows <= max)) {
      return null;
    }
    return { minCx, maxCx, minCy, maxCy };
  }

  /** Lists stay in page order, so queries return strokes exactly as a rebuild would. */
  private static insertOrdered(list: IndexedStroke[], entry: IndexedStroke): void {
    let at = list.length;
    while (at > 0 && list[at - 1].order > entry.order) at--;
    if (at === list.length) list.push(entry);
    else list.splice(at, 0, entry);
  }

  private insert(entry: IndexedStroke): void {
    this.entriesById.set(entry.stroke.id, entry);
    const range = this.cellRange(entry.stroke.bbox);
    if (!range) {
      PageSpatialIndex.insertOrdered(this.oversized, entry);
      return;
    }
    const { minCx, maxCx, minCy, maxCy } = range;
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const key = this.cellKey(cx, cy);
        const bucket = this.cells.get(key);
        if (bucket) PageSpatialIndex.insertOrdered(bucket, entry);
        else this.cells.set(key, [entry]);
      }
    }
  }

  private remove(entry: IndexedStroke): void {
    this.entriesById.delete(entry.stroke.id);
    const range = this.cellRange(entry.stroke.bbox);
    if (!range) {
      const at = this.oversized.indexOf(entry);
      if (at >= 0) this.oversized.splice(at, 1);
      return;
    }
    const { minCx, maxCx, minCy, maxCy } = range;
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const key = this.cellKey(cx, cy);
        const bucket = this.cells.get(key);
        const at = bucket ? bucket.indexOf(entry) : -1;
        if (at < 0) continue;
        if (bucket!.length === 1) this.cells.delete(key);
        else bucket!.splice(at, 1);
      }
    }
  }

  queryBBox(box: BBox): VectorStroke[] {
    const minCx = Math.floor(box.minX / this.cellSize);
    const maxCx = Math.floor(box.maxX / this.cellSize);
    const minCy = Math.floor(box.minY / this.cellSize);
    const maxCy = Math.floor(box.maxY / this.cellSize);

    const stamp = ++this.queryStamp;
    const results: VectorStroke[] = [];
    for (const entry of this.oversized) {
      if (bboxesIntersect(entry.stroke.bbox, box)) results.push(entry.stroke);
    }
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const bucket = this.cells.get(this.cellKey(cx, cy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i];
          if (entry.queryStamp === stamp) continue;
          entry.queryStamp = stamp;
          if (bboxesIntersect(entry.stroke.bbox, box)) results.push(entry.stroke);
        }
      }
    }
    if (!this.hasDuplicateIds) return results;
    const seen = new Set<string>();
    return results.filter((s) => !seen.has(s.id) && seen.add(s.id));
  }

  queryPoint(x: number, y: number, radiusPt: number): VectorStroke[] {
    return this.queryBBox({
      minX: x - radiusPt,
      minY: y - radiusPt,
      maxX: x + radiusPt,
      maxY: y + radiusPt,
    });
  }
}

/**
 * Precomputed prefix-sum page offsets for O(log P) scroll-to-page index resolution,
 * eliminating 300-node `querySelectorAll` + `getBoundingClientRect()` layout thrashing.
 */
export interface PageLayoutOffsets {
  starts: Float64Array;
  ends: Float64Array;
  centers: Float64Array;
}

/** Must match `.stage-scroller` padding and `.stage-pages-track` gap in styles/index.css. */
export const STAGE_SPACING: Record<ScrollDirection, { gapPx: number; leadingPadPx: number }> = {
  vertical: { gapPx: 24, leadingPadPx: 80 },
  horizontal: { gapPx: 28, leadingPadPx: 36 },
};

// NoteEditor asks for the offsets on every render (playback ticks, page changes), nearly always
// with the inputs of the previous call. Results are read-only, so that call's can be shared.
let lastLayout: {
  pages: PageDescriptor[];
  zoom: number;
  direction: ScrollDirection;
  gapPx: number;
  leadingPadPx: number;
  offsets: PageLayoutOffsets;
} | null = null;

export function computePageLayoutOffsets(
  pages: PageDescriptor[],
  zoom: number,
  direction: ScrollDirection,
  gapPx = STAGE_SPACING[direction].gapPx,
  leadingPadPx = STAGE_SPACING[direction].leadingPadPx
): PageLayoutOffsets {
  if (
    lastLayout !== null &&
    lastLayout.pages === pages &&
    lastLayout.zoom === zoom &&
    lastLayout.direction === direction &&
    lastLayout.gapPx === gapPx &&
    lastLayout.leadingPadPx === leadingPadPx
  ) {
    return lastLayout.offsets;
  }

  const n = pages.length;
  const starts = new Float64Array(n);
  const ends = new Float64Array(n);
  const centers = new Float64Array(n);

  let cursor = leadingPadPx;
  for (let i = 0; i < n; i++) {
    const dim =
      direction === 'vertical'
        ? Math.round(pages[i].heightPt * zoom)
        : Math.round(pages[i].widthPt * zoom);
    starts[i] = cursor;
    ends[i] = cursor + dim;
    centers[i] = cursor + dim * 0.5;
    cursor += dim + gapPx;
  }

  const offsets = { starts, ends, centers };
  lastLayout = { pages, zoom, direction, gapPx, leadingPadPx, offsets };
  return offsets;
}

export function findActivePageIndexBinary(
  offsets: PageLayoutOffsets,
  viewportMidPx: number
): number {
  const n = offsets.centers.length;
  if (n <= 1) return 0;

  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets.ends[mid] < viewportMidPx) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  // Compare lo and lo - 1 by distance to center for smooth midpoint handoff
  if (lo > 0) {
    const dCur = Math.abs(offsets.centers[lo] - viewportMidPx);
    const dPrev = Math.abs(offsets.centers[lo - 1] - viewportMidPx);
    if (dPrev < dCur) return lo - 1;
  }
  return lo;
}
