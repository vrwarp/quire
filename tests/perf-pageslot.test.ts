import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImageItem, PageDescriptor, VectorStroke } from '../src/types';

const calls = vi.hoisted(() => ({
  pen: [] as string[][],
  append: [] as string[],
  hl: [] as string[][],
}));

vi.mock('../src/engine/canvasRenderer', async (importActual) => {
  const actual = await importActual<typeof import('../src/engine/canvasRenderer')>();
  return {
    ...actual,
    renderDryPenLayer: (...args: Parameters<typeof actual.renderDryPenLayer>) => {
      calls.pen.push(args[1].map((s) => s.id));
      actual.renderDryPenLayer(...args);
    },
    appendDryPenStroke: (...args: Parameters<typeof actual.appendDryPenStroke>) => {
      calls.append.push(args[1].id);
      return actual.appendDryPenStroke(...args);
    },
    renderDryHighlighterLayer: (...args: Parameters<typeof actual.renderDryHighlighterLayer>) => {
      calls.hl.push(args[1].map((s) => s.id));
      actual.renderDryHighlighterLayer(...args);
    },
  };
});

const { PageSlot } = await import('../src/components/PageSlot');
const { pdfEngine } = await import('../src/engine/pdfEngine');
const { quireStorage } = await import('../src/engine/storage');
const { buildStrokeOutline } = await import('../src/engine/inkMath');

const page: PageDescriptor = {
  pageId: 'pg',
  orderKey: 'a',
  widthPt: 600,
  heightPt: 800,
  source: { kind: 'template', template: 'blank' },
} as PageDescriptor;

function stroke(id: string, x: number, y: number, extra: Partial<VectorStroke> = {}): VectorStroke {
  const pt = (dx: number) => ({ x: x + dx, y, pressure: 0.5, altitude: 1, azimuth: 0, dtMs: dx });
  return {
    id,
    pageId: 'pg',
    tool: 'pen',
    color: '#18181b',
    width: 2,
    points: [pt(0), pt(2), pt(4)],
    bbox: { minX: x, minY: y, maxX: x + 4, maxY: y },
    ...extra,
  };
}

const noop = () => {};
const base = {
  page,
  pageIndex: 0,
  zoom: 1,
  isVisible: true,
  effectivePaperTheme: 'light' as const,
  invertPdf: false,
  activeTool: 'pen' as const,
  fingerDrawMode: false,
  strokes: [] as VectorStroke[],
  textBoxes: [],
  images: [] as ImageItem[],
  hiddenStrokeIds: new Set<string>(),
  selectedTextBoxId: null,
  selectedImageId: null,
  replaySessionId: null as string | null,
  replayTimeMs: 0,
  onPointerDown: noop,
  onPointerMove: noop,
  onPointerUp: noop,
  onSelectTextBox: noop,
  onUpdateTextBox: noop,
  onDeleteTextBox: noop,
  onSelectImage: noop,
  onUpdateImage: noop,
  onDeleteImage: noop,
  onJumpToPdfPage: noop,
  onDropFile: noop,
};

describe('PageSlot dry layer redraw bounds', () => {
  let host: HTMLDivElement;
  let rects: number[][];
  const update = (props: Partial<typeof base>) => {
    calls.pen.length = 0;
    calls.append.length = 0;
    calls.hl.length = 0;
    void act(() => render(h(PageSlot, { ...base, ...props }), host));
  };

  beforeEach(() => {
    rects = [];
    const rect = (...r: number[]) => rects.push(r);
    const ctx = new Proxy({ rect } as Record<string, unknown>, {
      get: (t, k: string) => t[k] ?? noop,
      set: (t, k: string, v) => ((t[k] = v), true),
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    render(null, host);
    host.remove();
    vi.restoreAllMocks();
  });

  // Let Preact's 100 ms after-paint fallback timer drain before jsdom is torn down
  afterAll(() => new Promise<void>((r) => setTimeout(r, 200)));

  it('appends every stroke of a multi-stroke commit instead of redrawing the page', () => {
    const strokes = [stroke('a', 50, 50), stroke('b', 300, 300)];
    update({ strokes });
    expect(calls.pen).toEqual([['a', 'b']]);
    update({ strokes: [...strokes, stroke('c', 60, 60), stroke('d', 70, 70)] });
    expect(calls.append).toEqual(['c', 'd']);
    expect(calls.pen).toEqual([]);
  });

  // The renderer diffs against what it last painted on the canvas: a partial list would make it
  // forget strokes that are still on screen and leave them behind when they are erased later.
  it('hands the renderer the complete visible list after an erase, move or hide', () => {
    const a = stroke('a', 50, 50);
    const near = stroke('near', 52, 51);
    const far = stroke('far', 400, 600);
    const top = stroke('top', 51, 50);
    update({ strokes: [a, near, far, top] });
    update({ strokes: [near, far, top] });
    expect(calls.pen).toEqual([['near', 'far', 'top']]);

    const nearMoved = stroke('near', 400, 100);
    update({ strokes: [nearMoved, far, top] });
    expect(calls.pen).toEqual([['near', 'far', 'top']]);

    update({ strokes: [nearMoved, far, top], hiddenStrokeIds: new Set(['far']) });
    expect(calls.pen).toEqual([['near', 'top']]);
  });

  it('falls back to a full redraw when strokes are reordered or the zoom changes', () => {
    const a = stroke('a', 50, 50);
    const b = stroke('b', 400, 600);
    const c = stroke('c', 200, 200);
    update({ strokes: [a, b, c] });
    update({ strokes: [b, a, c] });
    expect(calls.pen).toEqual([['b', 'a', 'c']]);
    update({ strokes: [b, a, c], zoom: 1.5 });
    expect(calls.pen).toEqual([['b', 'a', 'c']]);
  });

  it('redraws during playback only when a stroke becomes replayed', () => {
    const strokes = [
      stroke('s1', 50, 50, { audioSessionId: 'rec', startAudioMs: 1000, endAudioMs: 2000 }),
      stroke('s2', 400, 600, { audioSessionId: 'rec', startAudioMs: 3000, endAudioMs: 4000 }),
      stroke('plain', 200, 200),
    ];
    update({ strokes });
    update({ strokes, replaySessionId: 'rec', replayTimeMs: 0 });
    expect(calls.pen).toEqual([['s1', 's2', 'plain']]);
    for (let t = 16; t <= 2000; t += 16) {
      update({ strokes, replaySessionId: 'rec', replayTimeMs: t });
      expect(calls.pen).toEqual([]);
    }
    update({ strokes, replaySessionId: 'rec', replayTimeMs: 2016 });
    expect(calls.pen).toEqual([['s1', 's2', 'plain']]);
    update({ strokes, replaySessionId: 'rec', replayTimeMs: 500 });
    expect(calls.pen).toEqual([['s1', 's2', 'plain']]);
  });

  it('loads each embedded image blob once across crop edits and revokes its URL when hidden', async () => {
    const load = vi.spyOn(quireStorage, 'loadBlob').mockResolvedValue(new Uint8Array([1, 2, 3]));
    let n = 0;
    URL.createObjectURL = vi.fn(() => `blob:${++n}`);
    URL.revokeObjectURL = vi.fn();
    const img = (id: string, w: number): ImageItem =>
      ({ id, blobKey: `blob_${id}`, x: 0, y: 0, width: 10, height: 10, crop: { x: 0, y: 0, w, h: 1 } }) as ImageItem;
    const srcs = () => [...host.querySelectorAll('img')].map((el) => el.getAttribute('src'));
    const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

    update({ images: [img('a', 1)] });
    await settle();
    expect(srcs()).toEqual(['blob:1']);
    update({ images: [img('a', 0.76), img('b', 1)] });
    await settle();
    expect(srcs()).toEqual(['blob:1', 'blob:2']);
    expect(load).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    update({ images: [img('b', 1)] });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1');
    update({ images: [img('b', 1)], isVisible: false });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:2');
  });

  it('frees canvas backing stores as soon as the page leaves the window', () => {
    const strokes = [stroke('a', 50, 50)];
    update({ strokes });
    const canvases = [...host.querySelectorAll('canvas')];
    expect(canvases.some((c) => c.width === 1200 || c.width === 600)).toBe(true);
    update({ strokes, isVisible: false });
    expect(canvases.map((c) => c.width * c.height)).toEqual(canvases.map(() => 0));
    update({ strokes });
    expect(calls.pen).toEqual([['a']]);
  });

  it('hands the renderer every highlighter in page order', () => {
    const hl = (id: string, x: number, y: number, color: string) =>
      stroke(id, x, y, { tool: 'highlighter', color, width: 10 });
    const far = hl('far', 400, 600, 'yellow');
    const pink = hl('pink', 50, 50, 'pink');
    const yellow = hl('yellow', 52, 50, 'yellow');
    update({ strokes: [far, pink, yellow] });
    expect(calls.hl).toEqual([['far', 'pink', 'yellow']]);
    const added = hl('added', 51, 52, 'pink');
    update({ strokes: [far, pink, yellow, added] });
    expect(calls.hl).toEqual([['far', 'pink', 'yellow', 'added']]);
    update({ strokes: [pink, yellow, added] });
    expect(calls.hl).toEqual([['pink', 'yellow', 'added']]);
  });

  it('requests a PDF tile per quantized scale and links once, whatever the zoom step or theme', async () => {
    const bitmap = { width: 1200, height: 1600, close: noop } as ImageBitmap;
    const tile = vi.spyOn(pdfEngine, 'renderPageTile').mockResolvedValue(bitmap);
    const links = vi.spyOn(pdfEngine, 'getPageLinks').mockResolvedValue([]);
    const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    const pdfPage = {
      ...page,
      source: { kind: 'pdf', blobKey: 'k', pdfPageNumber: 1, rotation: 0, fileName: 'f' },
    } as PageDescriptor;
    for (const p of [{ zoom: 2 }, { zoom: 2.01 }, { zoom: 2.02 }, { zoom: 2.02, invertPdf: true }]) {
      update({ page: pdfPage, ...p });
      await settle();
    }
    expect(tile).toHaveBeenCalledTimes(1);
    expect(links).toHaveBeenCalledTimes(1);
    update({ page: pdfPage, zoom: 1 });
    await settle();
    expect(tile).toHaveBeenCalledTimes(2);
    expect(links).toHaveBeenCalledTimes(1);
  });

  it('clips an erase repaint so that it covers every outline point of the erased stroke', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const keep = stroke('keep', 500, 700);
    for (let n = 0; n < 200; n++) {
      const width = 1 + rand() * 20;
      const points = Array.from({ length: 2 + Math.floor(rand() * 8) }, (_, i) => ({
        ...keep.points[0],
        x: 100 + rand() * 300,
        y: 100 + rand() * 300,
        pressure: rand(),
        dtMs: i * 8,
      }));
      update({ strokes: [keep, stroke(`s${n}`, 0, 0, { width, points })], zoom: 1.3 });
      rects.length = 0;
      update({ strokes: [keep], zoom: 1.3 });
      expect(rects).toHaveLength(1);
      const [x, y, w, h_] = rects[0];
      const scale = 1.3 * Math.min(2, window.devicePixelRatio || 1);
      const { left, right } = buildStrokeOutline(points, width, false);
      for (const p of [...left, ...right]) {
        expect(p.x * scale).toBeGreaterThanOrEqual(x);
        expect(p.x * scale).toBeLessThanOrEqual(x + w);
        expect(p.y * scale).toBeGreaterThanOrEqual(y);
        expect(p.y * scale).toBeLessThanOrEqual(y + h_);
      }
    }
  });

  it('clips a PDF recomposite to the new highlight, but not when the theme hides highlighters', async () => {
    const bitmap = { width: 1200, height: 1600, close: noop } as ImageBitmap;
    vi.spyOn(pdfEngine, 'renderPageTile').mockResolvedValue(bitmap);
    vi.spyOn(pdfEngine, 'getPageLinks').mockResolvedValue([]);
    const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    const pdfPage = {
      ...page,
      source: { kind: 'pdf', blobKey: 'clip', pdfPageNumber: 1, rotation: 0, fileName: 'f' },
    } as PageDescriptor;
    const hl = (id: string, x: number, y: number) =>
      stroke(id, x, y, { tool: 'highlighter', color: 'yellow', width: 10 });
    const first = hl('first', 400, 600);
    update({ page: pdfPage, strokes: [first] });
    await settle();
    rects.length = 0;
    const strokes = [first, hl('second', 50, 50)];
    update({ page: pdfPage, strokes });
    // One clip for the highlighter layer, one (wider) for the composite on the 1200px tile
    expect(rects).toHaveLength(2);
    const [x, y, w, h_] = rects[1];
    expect(x).toBeLessThanOrEqual(45 * 2);
    expect(y).toBeLessThanOrEqual(45 * 2);
    expect(x + w).toBeGreaterThanOrEqual(59 * 2);
    expect(y + h_).toBeGreaterThanOrEqual(55 * 2);
    expect(w).toBeLessThan(200);
    rects.length = 0;
    update({ page: pdfPage, strokes, invertPdf: true });
    expect(rects).toEqual([]);
  });
});
