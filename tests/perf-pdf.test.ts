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
  static held: Array<() => void> | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  open = new Set<string>();
  index = FakeWorker.all.push(this) - 1;

  postMessage({ id, method, params = {} }: PdfWorkerRequest): void {
    FakeWorker.calls.push({ worker: this.index, method, params });
    const reply = () => this.onmessage?.({ data: { id, ok: true, result: this.run(method, params) } });
    if (FakeWorker.held) FakeWorker.held.push(reply);
    else setTimeout(reply, 0);
  }

  terminate(): void {}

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
  FakeWorker.held = null;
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
