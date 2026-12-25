import type { BBox, PageDescriptor, ScrollDirection, VectorStroke } from '../types';
import { bboxesIntersect } from './inkMath';

/** Most grid cells one stroke may occupy (~3000 pt square); larger ones skip the grid. */
const MAX_CELLS_PER_STROKE = 4096;

/**
 * Dynamic 2D Spatial Grid Index (R-tree / Uniform Spatial Hash) per Page.
 *
 * Keeps eraser, lasso, and audio tap-to-jump queries well under 0.15ms even on pages
 * with 5,000+ dense handwritten strokes (vs. O(N) linear scan).
 */
export class PageSpatialIndex {
  private readonly cellSize: number;
  private cells = new Map<number, VectorStroke[]>();
  /** Strokes whose bounds are too large to spread over the grid; checked on every query. */
  private oversized: VectorStroke[] = [];
  private strokeRef: VectorStroke[] | null = null;
  private strokeCount = 0;

  constructor(cellSize = 48) {
    this.cellSize = cellSize;
  }

  private cellKey(cx: number, cy: number): number {
    // Supports page coordinates up to ±32767 cells (~1.5M pt) without string allocation
    return ((cx + 32768) << 16) | ((cy + 32768) & 0xffff);
  }

  sync(strokes: VectorStroke[]): void {
    if (this.strokeRef === strokes && this.strokeCount === strokes.length) return;
    // Fast-path: single stroke appended onto the previous array snapshot
    if (
      this.strokeRef !== null &&
      strokes.length === this.strokeCount + 1 &&
      strokes.length > 1 &&
      this.isUnchangedPrefix(strokes)
    ) {
      this.insert(strokes[strokes.length - 1]);
      this.strokeRef = strokes;
      this.strokeCount = strokes.length;
      return;
    }

    this.cells.clear();
    this.oversized = [];
    for (let i = 0; i < strokes.length; i++) {
      this.insert(strokes[i]);
    }
    this.strokeRef = strokes;
    this.strokeCount = strokes.length;
  }

  /**
   * The index only syncs when something queries it, so several edits can hide between two syncs
   * (move strokes with the lasso, then draw one more). Every earlier stroke has to be the same
   * object, not just the last one, or moved strokes stay indexed at their old position.
   */
  private isUnchangedPrefix(strokes: VectorStroke[]): boolean {
    const prev = this.strokeRef!;
    for (let i = this.strokeCount - 1; i >= 0; i--) {
      if (strokes[i] !== prev[i]) return false;
    }
    return true;
  }

  private insert(stroke: VectorStroke): void {
    const b = stroke.bbox;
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
      this.oversized.push(stroke);
      return;
    }

    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const key = this.cellKey(cx, cy);
        let bucket = this.cells.get(key);
        if (!bucket) {
          bucket = [];
          this.cells.set(key, bucket);
        }
        bucket.push(stroke);
      }
    }
  }

  queryBBox(box: BBox): VectorStroke[] {
    const minCx = Math.floor(box.minX / this.cellSize);
    const maxCx = Math.floor(box.maxX / this.cellSize);
    const minCy = Math.floor(box.minY / this.cellSize);
    const maxCy = Math.floor(box.maxY / this.cellSize);

    const seen = new Set<string>();
    const results: VectorStroke[] = this.oversized.filter((s) => bboxesIntersect(s.bbox, box));
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const bucket = this.cells.get(this.cellKey(cx, cy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const s = bucket[i];
          if (!seen.has(s.id) && bboxesIntersect(s.bbox, box)) {
            seen.add(s.id);
            results.push(s);
          }
        }
      }
    }
    return results;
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

export function computePageLayoutOffsets(
  pages: PageDescriptor[],
  zoom: number,
  direction: ScrollDirection,
  // Must match the gap of `.stage-pages-track` and the leading padding of `.stage-scroller` in
  // index.css: a gap error adds up page by page and unmounts the canvases on screen in long notes.
  gapPx = direction === 'vertical' ? 24 : 28,
  leadingPadPx = direction === 'vertical' ? 80 : 36
): PageLayoutOffsets {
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

  return { starts, ends, centers };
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
