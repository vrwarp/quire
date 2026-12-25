import { captureZoomAnchor, type AnchorRect, type ZoomAnchor } from './zoomAnchor';

/**
 * `captureZoomAnchor` over all pages of the track, but measuring only those around the point:
 * pages follow each other along the scroll axis, so the rest cannot be nearer.
 */
export function captureNearbyZoomAnchor(
  count: number,
  rectAt: (index: number) => AnchorRect,
  horizontal: boolean,
  clientX: number,
  clientY: number
): ZoomAnchor | null {
  if (count === 0) return null;
  const point = horizontal ? clientX : clientY;
  const cache = new Map<number, AnchorRect>();
  const measure = (i: number) => {
    let r = cache.get(i);
    if (!r) cache.set(i, (r = rectAt(i)));
    return r;
  };
  const start = (i: number) => (horizontal ? measure(i).left : measure(i).top);
  const end = (i: number) => start(i) + (horizontal ? measure(i).width : measure(i).height);

  // First page that does not end before the point
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (end(mid) < point) lo = mid + 1;
    else hi = mid;
  }
  let first = Math.max(0, lo - 1);
  let last = lo;
  const capture = () => {
    const rects: AnchorRect[] = [];
    for (let i = first; i <= last; i++) rects.push(measure(i));
    const anchor = captureZoomAnchor(rects, clientX, clientY);
    return anchor && { ...anchor, pageIndex: anchor.pageIndex + first };
  };
  // A page further along can still win on the other axis (mixed page widths)
  const near = capture();
  const reach = near ? Math.hypot(near.outsideX, near.outsideY) : Infinity;
  const from = first;
  const to = last;
  while (first > 0 && point - end(first - 1) <= reach) first--;
  while (last < count - 1 && start(last + 1) - point <= reach) last++;
  return first === from && last === to ? near : capture();
}
