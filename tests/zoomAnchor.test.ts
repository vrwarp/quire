import { describe, expect, it } from 'vitest';
import { captureZoomAnchor, zoomAnchorOffset, type AnchorRect } from '../src/engine/zoomAnchor';

// Mirrors the editor's vertical layout: pages scale with the zoom, while the gap between
// pages, the side padding that appears once zoomed in, and the centring do not.
const PAGE_W = 612;
const PAGE_H = 792;
const GAP = 24;
const VIEW_W = 1293;
const SIDE_PAD = Math.round(VIEW_W * 0.18);

function layout(zoom: number, zoomedIn: boolean, scrollLeft = 0, scrollTop = 0, pages = 4): AnchorRect[] {
  const w = Math.round(PAGE_W * zoom);
  const h = Math.round(PAGE_H * zoom);
  const contentW = VIEW_W - 72;
  const trackW = Math.max(contentW, w + (zoomedIn ? SIDE_PAD * 2 : 0));
  const left = 36 + (trackW - w) / 2 - scrollLeft;
  return Array.from({ length: pages }, (_, i) => ({
    left,
    top: 80 + i * (h + GAP) - scrollTop,
    width: w,
    height: h,
  }));
}

/** The live pinch preview: the whole track (gaps and padding included) scaled about a point. */
function previewRects(rects: AnchorRect[], ratio: number, cx: number, cy: number): AnchorRect[] {
  return rects.map((r) => ({
    left: cx + (r.left - cx) * ratio,
    top: cy + (r.top - cy) * ratio,
    width: r.width * ratio,
    height: r.height * ratio,
  }));
}

describe('zoom anchor', () => {
  it('anchors a point to the page under it, as a fraction of that page', () => {
    const rects = layout(2, false, 0, 1200);
    const anchor = captureZoomAnchor(rects, 646, 900)!;
    expect(anchor.pageIndex).toBe(1);
    expect(anchor.outsideX).toBe(0);
    expect(anchor.outsideY).toBe(0);
    expect(anchor.fx).toBeCloseTo((646 - rects[1].left) / rects[1].width, 6);
    expect(anchor.fy).toBeCloseTo((900 - rects[1].top) / rects[1].height, 6);
    // Unchanged layout: the anchor is exactly where it was
    expect(zoomAnchorOffset(anchor, rects[1])).toEqual({ dx: 0, dy: 0 });
  });

  it('keeps the distance into a gap or margin in px, because that space does not scale', () => {
    const rects = layout(2, false);
    const gapY = rects[0].top + rects[0].height + 8; // 8 px into the gap below page 1
    const inGap = captureZoomAnchor(rects, 646, gapY)!;
    expect(inGap.pageIndex).toBe(0);
    expect(inGap.fy).toBe(1);
    expect(inGap.outsideY).toBeCloseTo(8, 6);
    // 20 px left of the page (in the side margin), nearer page 2 vertically
    const inMargin = captureZoomAnchor(rects, rects[1].left - 20, rects[1].top + 100)!;
    expect(inMargin.pageIndex).toBe(1);
    expect(inMargin.fx).toBe(0);
    expect(inMargin.outsideX).toBeCloseTo(-20, 6);

    // After doubling the zoom the spot is still 8 px below the page, not 16
    const zoomed = layout(4, true);
    const off = zoomAnchorOffset(inGap, zoomed[0]);
    expect(off.dy).toBeCloseTo(zoomed[0].top + zoomed[0].height + 8 - gapY, 6);
  });

  it('returns null when there is no page to anchor to', () => {
    expect(captureZoomAnchor([], 10, 10)).toBeNull();
    expect(captureZoomAnchor([{ left: 0, top: 0, width: 0, height: 0 }], 10, 10)).toBeNull();
  });

  it('puts the page exactly where the pinch preview showed it, unlike a scaled scroll offset', () => {
    // On-device symptom: after a two-finger zoom the page jumped when the fingers lifted.
    const cases = [
      { from: 2, to: 2.87, zoomedInBefore: false, scrollTop: 0, cx: 646, cy: 700 }, // leaving Fit
      { from: 2.87, to: 3.52, zoomedInBefore: true, scrollTop: 300, cx: 500, cy: 700 },
      { from: 2, to: 2.87, zoomedInBefore: false, scrollTop: 3600, cx: 646, cy: 900 }, // page 3
      { from: 3.24, to: 2.84, zoomedInBefore: true, scrollTop: 7000, cx: 500, cy: 700 }, // zooming out
    ];
    for (const c of cases) {
      const ratio = c.to / c.from;
      const scrollLeft = c.zoomedInBefore ? 400 : 0;
      const before = layout(c.from, c.zoomedInBefore, scrollLeft, c.scrollTop);
      const shown = previewRects(before, ratio, c.cx, c.cy);
      const anchor = captureZoomAnchor(shown, c.cx, c.cy)!;

      // New layout, scroll untouched; the anchor says how far to scroll
      const after = layout(c.to, true, scrollLeft, c.scrollTop);
      const { dx, dy } = zoomAnchorOffset(anchor, after[anchor.pageIndex]);
      const placed = layout(c.to, true, scrollLeft + dx, c.scrollTop + dy);
      const page = placed[anchor.pageIndex];
      const preview = shown[anchor.pageIndex];
      expect(Math.abs(page.left - preview.left)).toBeLessThan(1);
      expect(Math.abs(page.top - preview.top)).toBeLessThan(1);
      expect(zoomAnchorOffset(anchor, page).dx).toBeCloseTo(0, 6);
      expect(zoomAnchorOffset(anchor, page).dy).toBeCloseTo(0, 6);

      // The old rule (scale the offset from the track origin by the zoom ratio) misses by the
      // side padding and by one unscaled gap per page above the anchor.
      const trackLeft = before[0].left - (c.zoomedInBefore ? SIDE_PAD : 0);
      const trackTop = before[0].top;
      const oldLeft = scrollLeft + (c.cx - trackLeft) * (ratio - 1);
      const oldTop = c.scrollTop + (c.cy - trackTop) * (ratio - 1);
      const old = layout(c.to, true, oldLeft, oldTop)[anchor.pageIndex];
      const miss = Math.hypot(old.left - preview.left, old.top - preview.top);
      expect(miss).toBeGreaterThan(20);
    }
  });

  it('reports what an unreachable scroll position leaves over, for the settle glide', () => {
    // Zooming out to Fit Width with the fingers off-centre: Fit has one horizontal position
    const before = layout(3.2, true, 600, 900);
    const shown = previewRects(before, 2 / 3.2, 300, 600);
    const anchor = captureZoomAnchor(shown, 300, 600)!;
    const fit = layout(2, false, 0, 900);
    const wanted = zoomAnchorOffset(anchor, fit[anchor.pageIndex]);
    // Vertical can be scrolled away; horizontal cannot (scrollLeft is pinned at 0 in Fit Width)
    const settled = layout(2, false, 0, 900 + wanted.dy);
    const rest = zoomAnchorOffset(anchor, settled[anchor.pageIndex]);
    expect(rest.dy).toBeCloseTo(0, 6);
    expect(Math.abs(rest.dx)).toBeGreaterThan(50);
    expect(rest.dx).toBeCloseTo(wanted.dx, 6);
  });
});
