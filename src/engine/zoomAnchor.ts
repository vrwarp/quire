/**
 * Keeps the content under the fingers (or the double-tap) in place across a zoom change.
 *
 * Zooming rescales the pages but not the space around them: the gaps between pages, the
 * side padding that appears once zoomed in, and the centring of a page narrower than the view
 * all stay in CSS px. Scaling a scroll offset by the zoom ratio therefore lands in the wrong
 * place (off by the padding when leaving Fit Width, and by one gap per page above the
 * anchor). Instead the anchor is remembered as a spot ON A PAGE, and after the new layout is in
 * place the view is scrolled until that spot is back under the same viewport point.
 */

export interface ZoomAnchor {
  /** Page the anchor lies on; the nearest one when the point is in a gap or margin. */
  pageIndex: number;
  /** Position on that page as a fraction of its width / height, clamped to 0–1. */
  fx: number;
  fy: number;
  /** How far (CSS px) the point lies outside the page: space there does not scale. */
  outsideX: number;
  outsideY: number;
  /** Viewport point the anchor belongs under. */
  clientX: number;
  clientY: number;
}

export interface AnchorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function outsideDistance(value: number, start: number, size: number): number {
  if (value < start) return value - start;
  if (value > start + size) return value - (start + size);
  return 0;
}

/**
 * Anchors `(clientX, clientY)` to the page under it, given every page's current on-screen rect
 * (as displayed, i.e. including any live pinch transform).
 */
export function captureZoomAnchor(
  pageRects: ArrayLike<AnchorRect>,
  clientX: number,
  clientY: number
): ZoomAnchor | null {
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0; i < pageRects.length; i++) {
    const r = pageRects[i];
    if (!(r.width > 0) || !(r.height > 0)) continue;
    const dist = Math.hypot(
      outsideDistance(clientX, r.left, r.width),
      outsideDistance(clientY, r.top, r.height)
    );
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
      if (dist === 0) break;
    }
  }
  if (best < 0) return null;
  const r = pageRects[best];
  const outsideX = outsideDistance(clientX, r.left, r.width);
  const outsideY = outsideDistance(clientY, r.top, r.height);
  return {
    pageIndex: best,
    fx: (clientX - outsideX - r.left) / r.width,
    fy: (clientY - outsideY - r.top) / r.height,
    outsideX,
    outsideY,
    clientX,
    clientY,
  };
}

/**
 * How far the anchored spot now sits from its viewport point, given the page's rect in the new
 * layout. Adding it to the scroll offsets brings the spot back; whatever remains afterwards is
 * what the scroll range could not absorb (an edge, or Fit Width having only one position).
 */
export function zoomAnchorOffset(anchor: ZoomAnchor, pageRect: AnchorRect): { dx: number; dy: number } {
  return {
    dx: pageRect.left + anchor.fx * pageRect.width + anchor.outsideX - anchor.clientX,
    dy: pageRect.top + anchor.fy * pageRect.height + anchor.outsideY - anchor.clientY,
  };
}
