import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImageItem, PageDescriptor, TextBoxItem, VectorStroke } from '../src/types';

const { pdfEngine, quireStorage } = vi.hoisted(() => ({
  pdfEngine: {
    renderPageTile: vi.fn(),
    renderPageSubTile: vi.fn(),
    getPageLinks: vi.fn(),
  },
  quireStorage: { loadBlob: vi.fn() },
}));
vi.mock('../src/engine/pdfEngine', () => ({ pdfEngine }));
vi.mock('../src/engine/storage', () => ({ quireStorage }));

import { PageSlot } from '../src/components/PageSlot';
import { renderDryHighlighterLayer } from '../src/engine/canvasRenderer';

/** Mimics ImageBitmap: close() zeroes the size and any later draw throws, as in browsers. */
class FakeBitmap {
  width: number;
  height: number;
  constructor(w: number, hgt: number) {
    this.width = w;
    this.height = hgt;
  }
  close() {
    this.width = 0;
    this.height = 0;
  }
}

type Draw = { canvas: HTMLCanvasElement; source: unknown; op: string };
let draws: Draw[] = [];
let contextAvailable = true;
const contexts = new WeakMap<HTMLCanvasElement, unknown>();

function fakeContext(canvas: HTMLCanvasElement): unknown {
  const state: Record<string, unknown> = { globalCompositeOperation: 'source-over' };
  return new Proxy(state, {
    get(target, key: string) {
      if (key in target) return target[key];
      if (key === 'drawImage') {
        return (source: { width: number; height: number }) => {
          if (source.width === 0 || source.height === 0) {
            throw new DOMException('The image source is detached', 'InvalidStateError');
          }
          draws.push({ canvas, source, op: String(target.globalCompositeOperation) });
        };
      }
      return () => undefined;
    },
    set(target, key: string, value) {
      target[key] = value;
      return true;
    },
  });
}

function stroke(id: string, tool: 'pen' | 'highlighter' = 'highlighter'): VectorStroke {
  const pt = (x: number, y: number) => ({ x, y, pressure: 0.5, altitude: 1, azimuth: 0, dtMs: 0 });
  return {
    id,
    pageId: 'pg',
    tool,
    color: '#fde047',
    width: 12,
    points: [pt(10, 10), pt(60, 12), pt(120, 10)],
    bbox: { minX: 0, minY: 0, maxX: 130, maxY: 20 },
  };
}

const pdfPage: PageDescriptor = {
  pageId: 'pg',
  orderKey: 'a',
  widthPt: 612,
  heightPt: 792,
  source: { kind: 'pdf', blobKey: 'b', pdfPageNumber: 1, rotation: 0, fileName: 'f.pdf' },
};
const templatePage: PageDescriptor = {
  ...pdfPage,
  source: { kind: 'template', template: 'blank', theme: 'light' },
};

const noop = () => {};
const baseProps = {
  page: pdfPage,
  pageIndex: 0,
  zoom: 1,
  isVisible: true,
  effectivePaperTheme: 'light' as const,
  invertPdf: false,
  activeTool: 'pan' as const,
  fingerDrawMode: false,
  strokes: [] as VectorStroke[],
  textBoxes: [],
  images: [],
  hiddenStrokeIds: new Set<string>(),
  selectedTextBoxId: null,
  selectedImageId: null,
  replaySessionId: null,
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

let host: HTMLDivElement;
type SlotProps = Parameters<typeof PageSlot>[0];
async function show(props: Partial<SlotProps>): Promise<void> {
  await act(async () => {
    render(h(PageSlot, { ...baseProps, ...props } as SlotProps), host);
  });
  await act(async () => {
    await Promise.resolve();
  });
}
const pdfCanvas = () => host.querySelector<HTMLCanvasElement>('.pdf-canvas-layer')!;

beforeEach(() => {
  draws = [];
  contextAvailable = true;
  pdfEngine.renderPageTile.mockReset().mockImplementation(async () => new FakeBitmap(612, 792));
  pdfEngine.renderPageSubTile.mockReset().mockResolvedValue(null);
  pdfEngine.getPageLinks.mockReset().mockResolvedValue([]);
  quireStorage.loadBlob.mockReset().mockResolvedValue(null);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    if (!contextAvailable) return null;
    if (!contexts.has(this)) contexts.set(this, fakeContext(this));
    return contexts.get(this) as never;
  } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  render(null, host);
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('PageSlot PDF tile lifetime', () => {
  it('survives highlighting after the tile was closed in the background and refetches it', async () => {
    const first = new FakeBitmap(612, 792);
    pdfEngine.renderPageTile.mockResolvedValueOnce(first);
    await show({});
    expect(draws.some((d) => d.source === first)).toBe(true);

    first.close(); // pdfEngine.trimMemoryForBackground() / LRU eviction
    await show({ strokes: [stroke('h1')] });

    expect(pdfEngine.renderPageTile).toHaveBeenCalledTimes(2);
    expect(pdfCanvas().width).toBe(612);
    expect(draws.at(-1)).toMatchObject({ canvas: pdfCanvas(), op: 'multiply' });
  });
});

describe('PageSlot PDF tile failure', () => {
  it('keeps highlights visible and retries when the tile cannot be rendered', async () => {
    pdfEngine.renderPageTile.mockResolvedValueOnce(null);
    await show({ strokes: [stroke('h1')] });
    const hl = host.querySelector<HTMLCanvasElement>('.highlighter-layer')!;
    expect(hl.style.display).toBe('');

    await act(async () => void (await new Promise((r) => setTimeout(r, 1100))));
    expect(pdfEngine.renderPageTile).toHaveBeenCalledTimes(2);
    expect(draws.at(-1)).toMatchObject({ canvas: pdfCanvas(), op: 'multiply' });
    await act(async () => {});
    expect(hl.style.display).toBe('none');
  });
});

describe('PageSlot huge PDF pages', () => {
  it('caps the tile of a 200-inch sheet instead of rasterizing it at 1x', async () => {
    await show({ page: { ...pdfPage, widthPt: 14400, heightPt: 14400 }, zoom: 0.5 });
    const scale = pdfEngine.renderPageTile.mock.calls[0][2] as number;
    expect(14400 * scale).toBeLessThanOrEqual(2400);
  });
});

describe('PageSlot high-zoom sub-tile', () => {
  const zoom = 3;
  let subTiles: FakeBitmap[] = [];
  const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
  const subCanvas = () => host.querySelectorAll<HTMLCanvasElement>('.pdf-canvas-layer')[1];

  beforeEach(() => {
    subTiles = [];
    vi.stubGlobal('devicePixelRatio', 2);
    vi.stubGlobal('innerWidth', 1366);
    vi.stubGlobal('innerHeight', 1024);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 612 * zoom, 792 * zoom)
    );
    pdfEngine.renderPageSubTile.mockImplementation(async (_b, _p, _s, _r, rect) => {
      const bmp = new FakeBitmap(rect.wPx, rect.hPx);
      subTiles.push(bmp);
      return bmp;
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('covers a landscape iPad viewport without stretching the PDF under the ink', async () => {
    await show({ zoom });
    await wait(170);
    const scale = pdfEngine.renderPageSubTile.mock.calls[0][2] as number;
    const sc = subCanvas();
    // Pixels per CSS px must equal the scale the PDF was rasterized at, on both axes
    expect(sc.width / parseFloat(sc.style.width)).toBeCloseTo(scale / zoom, 5);
    expect(sc.height / parseFloat(sc.style.height)).toBeCloseTo(scale / zoom, 5);
    expect(parseFloat(sc.style.width)).toBeCloseTo(1366, 0);
  });

  it('keeps highlights visible on the sub-tile and closes its bitmap on unmount', async () => {
    await show({ zoom });
    await wait(170);
    draws = [];
    await show({ zoom, strokes: [stroke('h1')] });
    expect(draws.filter((d) => d.canvas === subCanvas()).at(-1)?.op).toBe('multiply');

    render(null, host);
    await wait(120); // passive cleanups run after paint
    expect(subTiles.map((b) => b.width)).toEqual([0]);
  });

  it('drops the old sub-tile when the zoom changes and no replacement can be rendered', async () => {
    await show({ zoom });
    await wait(170);
    expect(subCanvas().style.display).toBe('block');
    pdfEngine.renderPageSubTile.mockResolvedValue(null);
    await show({ zoom: 2.5 });
    await wait(170);
    expect(subCanvas().style.display).toBe('none');
  });
});

describe('PageSlot canvas memory', () => {
  it('releases every canvas backing store when the page scrolls out of the window', async () => {
    await show({ strokes: [stroke('h1'), stroke('p1', 'pen')] });
    const canvases = [...host.querySelectorAll('canvas')];
    expect(canvases.filter((c) => c.width > 100)).toHaveLength(3);
    await show({ strokes: [stroke('h1'), stroke('p1', 'pen')], isVisible: false });
    expect(canvases.map((c) => c.width * c.height)).toEqual([0, 0, 0, 0]);
  });
});

describe('PageSlot under canvas memory pressure', () => {
  it('draws the ink once a 2D context becomes available again', async () => {
    const fill = vi.fn();
    contextAvailable = false;
    await show({ page: templatePage, strokes: [stroke('p1', 'pen')] });
    const pen = [...host.querySelectorAll('canvas')].at(-1)!;
    contexts.set(pen, new Proxy({ fill } as Record<string, unknown>, {
      get: (t, k: string) => t[k] ?? (() => undefined),
      set: () => true,
    }));
    contextAvailable = true;
    await act(async () => void (await new Promise((r) => setTimeout(r, 1100))));
    expect(fill).toHaveBeenCalled();
  });

  it('backs off instead of retrying every second while no context is available', async () => {
    vi.useFakeTimers();
    contextAvailable = false;
    await show({ strokes: [stroke('p1', 'pen')] });
    for (let i = 0; i < 60; i++) {
      await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
    }
    const attempts = pdfEngine.renderPageTile.mock.calls.length;
    expect(attempts).toBeGreaterThan(2);
    expect(attempts).toBeLessThan(10);
  });

  it('repaints highlighter and PDF layers after the browser restores a lost context', async () => {
    await show({ strokes: [stroke('h1')] });
    draws = [];
    await act(async () => void pdfCanvas().dispatchEvent(new Event('contextrestored')));
    await act(async () => {});
    expect(draws.map((d) => d.canvas)).toContain(host.querySelector('.highlighter-layer'));
    expect(draws.at(-1)).toMatchObject({ canvas: pdfCanvas(), op: 'multiply' });
  });
});

describe('PageSlot embedded images', () => {
  const image = (id: string): ImageItem => ({
    id,
    pageId: 'pg',
    blobKey: `blob-${id}`,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    crop: { x: 0, y: 0, w: 1, h: 1 },
  });
  const revoked = new Set<string>();

  beforeEach(() => {
    revoked.clear();
    let n = 0;
    URL.createObjectURL = () => `blob:test-${++n}`;
    URL.revokeObjectURL = (u) => void revoked.add(u);
  });

  it('still shows the other images when one blob cannot be read', async () => {
    quireStorage.loadBlob.mockImplementation(async (key: string) => {
      if (key === 'blob-a') throw new Error('storage read failed');
      return new Uint8Array([1, 2, 3]);
    });
    await show({ page: templatePage, images: [image('a'), image('b')] });
    await act(async () => {});
    expect(host.querySelectorAll('img')).toHaveLength(1);
  });

  it('never remounts an image with a revoked object URL', async () => {
    quireStorage.loadBlob.mockResolvedValue(new Uint8Array([1]));
    const images = [image('a')];
    await show({ page: templatePage, images });
    await act(async () => {});
    expect(host.querySelectorAll('img')).toHaveLength(1);
    await show({ page: templatePage, images, isVisible: false });
    quireStorage.loadBlob.mockReturnValue(new Promise(() => {}));
    await show({ page: templatePage, images });
    for (const img of host.querySelectorAll('img')) expect(revoked.has(img.src)).toBe(false);
  });
});

describe('PageSlot with damaged imported content', () => {
  it('renders text boxes, images and ink that lack optional-looking fields', async () => {
    const box = { id: 't', pageId: 'pg', x: 0, y: 0, width: 100, height: 40, fontSize: 14 };
    const image = { id: 'i', pageId: 'pg', blobKey: 'b', x: 0, y: 0, width: 10, height: 10 };
    await show({
      page: templatePage,
      textBoxes: [box as unknown as TextBoxItem],
      images: [image as unknown as ImageItem],
      strokes: [{ ...stroke('p1', 'pen'), color: undefined as unknown as string }],
    });
    expect(host.querySelector('textarea')?.value).toBe('');
    expect(host.querySelectorAll('.canvas-image-box')).toHaveLength(1);
  });
});

describe('PageSlot PDF links', () => {
  it('never resolves a link to our own origin or to a script URL', async () => {
    const rectPt = [0, 0, 10, 10];
    pdfEngine.getPageLinks.mockResolvedValue([
      { rectPt, url: 'www.example.com/a' },
      { rectPt, url: 'https://example.org/' },
      { rectPt, url: 'javascript:alert(1)' },
      { rectPt, destPageNumber: 2 },
      { rectPt, url: 'facetime:someone@example.com' },
    ]);
    await show({});
    await act(async () => {});
    const hrefs = [...host.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual([
      'https://www.example.com/a',
      'https://example.org/',
      '#',
      'facetime:someone@example.com',
    ]);
  });
});

describe('renderDryHighlighterLayer', () => {
  it('reports failure and replaces the shared scratch buffer when its context is lost', () => {
    const page = document.createElement('canvas');
    const draw = () => renderDryHighlighterLayer(page, [stroke('h1')], 612, 792, 1, 'light');
    expect(draw()).toBe(true);
    const scratch = draws.at(-1)!.source as HTMLCanvasElement;
    (contexts.get(scratch) as Record<string, unknown>).isContextLost = () => true;
    expect(draw()).toBe(false);
    expect(draw()).toBe(true);
    expect(draws.at(-1)!.source).not.toBe(scratch);
  });

  it('does not throw for a damaged page without dimensions', () => {
    const page = document.createElement('canvas');
    expect(() =>
      renderDryHighlighterLayer(page, [stroke('h1')], NaN, undefined as unknown as number, 1, 'light')
    ).not.toThrow();
  });
});
