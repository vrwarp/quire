import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PdfWorkerRequest } from '../src/workers/pdf.worker';

const loadBlob = vi.fn();
vi.mock('../src/engine/storage', () => ({
  createId: (p: string) => `${p}_${Math.random().toString(36).slice(2)}`,
  quireStorage: {
    loadBlob: (key: string) => loadBlob(key),
    saveBlob: async () => {},
  },
}));

interface FakeBitmap {
  width: number;
  height: number;
  close: () => void;
  closed: boolean;
}

/** Stands in for the PDFium worker: answers one macrotask later, tracks open docs and calls. */
class FakeWorker {
  static all: FakeWorker[] = [];
  static calls: Array<{ worker: number; method: string; params: Record<string, unknown> }> = [];
  static tileSize = 100;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  open = new Set<string>();
  index = FakeWorker.all.push(this) - 1;

  postMessage({ id, method, params = {} }: PdfWorkerRequest): void {
    FakeWorker.calls.push({ worker: this.index, method, params });
    setTimeout(() => {
      this.onmessage?.({ data: { id, ok: true, result: this.run(method, params) } });
    }, 0);
  }

  terminated = false;

  terminate(): void {
    this.terminated = true;
  }

  private run(method: string, params: Record<string, unknown>): unknown {
    if (method === 'evictAll') {
      this.open.clear();
      return true;
    }
    const key = String(params.blobKey);
    if (params.bytes) this.open.add(key);
    if (!this.open.has(key)) return { needsBytes: true };
    const links = [{ rectPt: [0, 0, 1, 1], destPageNumber: Number(params.pageNumber) }];
    if (method === 'getPageLinks') return { links };
    const bitmap: FakeBitmap = {
      width: FakeWorker.tileSize,
      height: FakeWorker.tileSize,
      closed: false,
      close() {
        this.closed = true;
      },
    };
    return { bitmap, links: params.includeLinks ? links : undefined };
  }
}

const count = (method: string) => FakeWorker.calls.filter((c) => c.method === method).length;

async function freshEngine() {
  vi.resetModules();
  return (await import('../src/engine/pdfEngine')).pdfEngine;
}

beforeEach(() => {
  FakeWorker.all = [];
  FakeWorker.calls = [];
  FakeWorker.tileSize = 100;
  loadBlob.mockReset();
  loadBlob.mockImplementation(async () => new Uint8Array(1024));
  vi.stubGlobal('Worker', FakeWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('pdfEngine link requests', () => {
  it('takes links from the tile render and never asks the worker for them again', async () => {
    const engine = await freshEngine();
    const [, links] = await Promise.all([
      engine.renderPageTile('a', 3, 1),
      engine.getPageLinks('a', 3),
    ]);
    expect(links).toEqual([{ rectPt: [0, 0, 1, 1], destPageNumber: 3 }]);
    await engine.renderPageTile('a', 3, 2);
    expect(await engine.getPageLinks('a', 3)).toBe(links);
    expect(count('getPageLinks')).toBe(0);
  });

  it('shares one request between concurrent callers when no tile is in flight', async () => {
    const engine = await freshEngine();
    const [a, b] = await Promise.all([engine.getPageLinks('a', 1), engine.getPageLinks('a', 1)]);
    expect(a).toBe(b);
    // One miss (needsBytes) plus the retry that carries the bytes
    expect(count('getPageLinks')).toBe(2);
  });
});

describe('pdfEngine scheduling', () => {
  const sentBytes = () => FakeWorker.calls.filter((c) => c.params.bytes).map((c) => c.worker);

  it('reads and sends a PDF at most once per worker when many pages open at once', async () => {
    const engine = await freshEngine();
    const tiles = await Promise.all(
      Array.from({ length: 8 }, (_, i) => engine.renderPageTile('a', i + 1, 1))
    );
    expect(tiles.every(Boolean)).toBe(true);
    expect(sentBytes().sort()).toEqual([0, 1]);
    expect(loadBlob).toHaveBeenCalledTimes(2);
    // Both workers keep sharing the pages afterwards
    FakeWorker.calls = [];
    await Promise.all(Array.from({ length: 6 }, (_, i) => engine.renderPageTile('a', i + 1, 2)));
    expect(new Set(FakeWorker.calls.map((c) => c.worker)).size).toBe(2);
  });

  it('keeps a large PDF in a single worker', async () => {
    loadBlob.mockImplementation(async () => new Uint8Array(33 * 1024 * 1024));
    const engine = await freshEngine();
    await Promise.all(Array.from({ length: 5 }, (_, i) => engine.renderPageTile('big', i + 1, 1)));
    expect(FakeWorker.all.length).toBe(1);
    expect(sentBytes()).toEqual([0]);
  });

  it('does not open a second copy just to read links', async () => {
    const engine = await freshEngine();
    await Promise.all(Array.from({ length: 5 }, (_, i) => engine.getPageLinks('a', i + 1)));
    expect(FakeWorker.all.length).toBe(1);
    expect(loadBlob).toHaveBeenCalledTimes(1);
  });

  it('resolves null for a missing blob and keeps serving other requests', async () => {
    loadBlob.mockImplementation(async (key: string) => (key === 'gone' ? null : new Uint8Array(8)));
    const engine = await freshEngine();
    const [gone, links, ok] = await Promise.all([
      engine.renderPageTile('gone', 1, 1),
      engine.getPageLinks('gone', 1),
      engine.renderPageTile('a', 1, 1),
    ]);
    expect(gone).toBeNull();
    expect(links).toEqual([]);
    expect(ok).not.toBeNull();
  });
});

describe('pdfEngine cancellation', () => {
  it('drops queued tiles whose callers all left, and only those', async () => {
    const engine = await freshEngine();
    await engine.renderPageTile('a', 99, 1);
    FakeWorker.calls = [];

    const gone = new AbortController();
    const tiles = Array.from({ length: 10 }, (_, i) =>
      engine.renderPageTile('a', i + 1, 1, 0, { signal: gone.signal })
    );
    const shared = engine.renderPageTile('a', 10, 1); // same tile as the last one, still wanted
    gone.abort();
    const again = engine.renderPageTile('a', 5, 1);

    const results = await Promise.all(tiles);
    expect(await shared).not.toBeNull();
    expect(await again).not.toBeNull();
    // Two were already running when the callers left; 5 and 10 have a live caller
    const rendered = new Set(FakeWorker.calls.map((c) => c.params.pageNumber));
    expect([...rendered].sort((a, b) => Number(a) - Number(b))).toEqual([1, 2, 5, 10]);
    expect(results.filter(Boolean).length).toBe(4);
    // A dropped tile can be requested again
    expect(await engine.renderPageTile('a', 7, 1)).not.toBeNull();
  });
});

describe('pdfEngine tile cache', () => {
  const closed = (b: ImageBitmap | null) => (b as unknown as FakeBitmap).closed;

  it('keeps 16 small tiles and evicts the least recently used one', async () => {
    const engine = await freshEngine();
    const tiles: Array<ImageBitmap | null> = [];
    for (let i = 1; i <= 16; i++) tiles.push(await engine.renderPageTile('a', i, 1));
    await engine.renderPageTile('a', 1, 1); // touch the oldest
    await engine.renderPageTile('a', 17, 1);
    expect(engine.cachedTileCount).toBe(16);
    expect(closed(tiles[0])).toBe(false);
    expect(closed(tiles[1])).toBe(true);
  });

  it('bounds large tiles by bytes but always keeps the newest eight', async () => {
    FakeWorker.tileSize = 2400; // 23 MB each
    const engine = await freshEngine();
    const tiles: Array<ImageBitmap | null> = [];
    for (let i = 1; i <= 12; i++) tiles.push(await engine.renderPageTile('a', i, 1));
    expect(engine.cachedTileCount).toBe(8);
    expect(tiles.map(closed)).toEqual(tiles.map((_, i) => i < 4));
  });
});

describe('pdfEngine worker lifecycle', () => {
  it('replaces a worker that errored instead of queueing behind it', async () => {
    const engine = await freshEngine();
    const first = engine.renderPageTile('a', 1, 1);
    FakeWorker.all[0].onerror?.({ message: 'failed to load' });
    FakeWorker.all[0].onmessage = null; // a dead worker never answers
    expect(await first).toBeNull();
    expect(await engine.renderPageTile('a', 2, 1)).not.toBeNull();
    expect(FakeWorker.all.length).toBe(2);
  });

  it('fails the request when its worker errors while the PDF is being read', async () => {
    loadBlob.mockImplementationOnce(async () => {
      FakeWorker.all[0].onerror?.({ message: 'crashed' });
      return new Uint8Array(8);
    });
    const engine = await freshEngine();
    expect(await engine.renderPageTile('a', 1, 1)).toBeNull();
    expect(await engine.renderPageTile('a', 2, 1)).not.toBeNull();
  });

  it('terminates the idle second worker in the background and brings it back on demand', async () => {
    const engine = await freshEngine();
    const open = () =>
      Promise.all(Array.from({ length: 4 }, (_, i) => engine.renderPageTile('a', i + 1, 1)));
    await open();
    engine.trimMemoryForBackground();
    expect(FakeWorker.all.map((w) => w.terminated)).toEqual([false, true]);
    expect((await open()).every(Boolean)).toBe(true);
    expect(FakeWorker.all.length).toBe(3);
  });
});

const heap = { live: new Set<number>(), peak: 0, next: 1 };
vi.mock('@embedpdf/pdfium', () => ({
  init: async () => ({
    PDFiumExt_Init: () => {},
    pdfium: {
      HEAPU8: new Uint8Array(4096),
      wasmExports: {
        malloc: () => {
          heap.live.add(heap.next);
          heap.peak = Math.max(heap.peak, heap.live.size);
          return heap.next++;
        },
        free: (ptr: number) => heap.live.delete(ptr),
      },
    },
    FPDF_LoadMemDocument: () => 1,
    FPDF_CloseDocument: () => {},
    FPDF_LoadPage: () => 0,
  }),
}));

describe('pdf.worker open documents', () => {
  it('closes the oldest document before allocating the next one', async () => {
    const replies: Array<{ ok: boolean }> = [];
    vi.spyOn(self, 'postMessage').mockImplementation((msg: { ok: boolean }) => {
      replies.push(msg);
    });
    await import('../src/workers/pdf.worker');
    const onmessage = self.onmessage as unknown as (ev: { data: PdfWorkerRequest }) => Promise<void>;
    for (let i = 0; i < 5; i++) {
      const params = { blobKey: `doc${i}`, pageNumber: 1, bytes: new Uint8Array(8) };
      await onmessage({ data: { id: i, method: 'getPageLinks', params } });
    }
    self.onmessage = null;
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(heap.live.size).toBe(2);
    expect(heap.peak).toBe(2);
  });
});
