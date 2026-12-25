import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageDescriptor, VectorStroke } from '../src/types';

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
