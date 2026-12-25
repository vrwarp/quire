import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PdfWorkerRequest, PdfWorkerResponse } from '../src/workers/pdf.worker';

const store = vi.hoisted(() => ({
  loadBlob: vi.fn(async (_key: string): Promise<Uint8Array | null> => new Uint8Array(8)),
  saveBlob: vi.fn(async () => {}),
}));
vi.mock('../src/engine/storage', () => ({
  createId: (p: string) => `${p}_${Math.random()}`,
  quireStorage: store,
}));
vi.mock('@embedpdf/pdfium/pdfium.wasm?url', () => ({ default: 'pdfium.wasm' }));

const native = vi.hoisted(() => ({ events: [] as string[], trapNextRender: false, heapFull: false, inits: 0 }));
vi.mock('@embedpdf/pdfium', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@embedpdf/pdfium')>();
  return {
    ...orig,
    init: async (opts: Parameters<typeof orig.init>[0]) => {
      const mod = await orig.init(opts);
      native.inits++;
      if (native.heapFull) {
        native.heapFull = false;
        const exports = { ...mod.pdfium.wasmExports, malloc: () => 0 };
        Object.defineProperty(mod.pdfium, 'wasmExports', { value: exports });
      }
      const { FPDF_ClosePage, FPDF_CloseDocument, FPDF_RenderPageBitmap, FPDF_LoadMemDocument } = mod;
      mod.FPDF_LoadMemDocument = (...args) => (native.events.push('loadDocument'), FPDF_LoadMemDocument(...args));
      mod.FPDF_ClosePage = (p) => (native.events.push('closePage'), FPDF_ClosePage(p));
      mod.FPDF_CloseDocument = (d) => (native.events.push('closeDocument'), FPDF_CloseDocument(d));
      let dead = false;
      mod.FPDF_RenderPageBitmap = (...args) => {
        if (native.trapNextRender) dead = true;
        native.trapNextRender = false;
        if (dead) throw new WebAssembly.RuntimeError('Aborted()');
        return FPDF_RenderPageBitmap(...args);
      };
      return mod;
    },
  };
});

const wasm = readFileSync(resolve('node_modules/@embedpdf/pdfium/dist/pdfium.wasm'));
const wasmBuffer = () => wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer;

describe('pdf.worker (real PDFium)', () => {
  let replies: Map<number, (r: PdfWorkerResponse) => void>;
  let nextId = 0;
  let fetchMock: ReturnType<typeof vi.fn>;
  const scope = globalThis as unknown as {
    onmessage: (ev: { data: PdfWorkerRequest }) => void;
    postMessage: unknown;
  };

  function call(method: PdfWorkerRequest['method'], params?: Record<string, unknown>) {
    const id = ++nextId;
    return new Promise<PdfWorkerResponse>((done) => {
      replies.set(id, done);
      scope.onmessage({ data: { id, method, params } });
    });
  }

  async function encrypted(user: string): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([200, 300]).drawText('SECRET-TEXT', { x: 10, y: 10, font });
    const plain = await doc.save();
    const { init } = await import('@embedpdf/pdfium');
    const mod = await init({ wasmBinary: wasmBuffer() });
    mod.PDFiumExt_Init();
    const exp = mod.pdfium.wasmExports;
    const heap = () => (mod.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;
    const ptr = exp.malloc(plain.length);
    heap().set(plain, ptr);
    const d = mod.FPDF_LoadMemDocument(ptr, plain.length, '');
    expect(mod.EPDF_SetEncryption(d, user, 'owner', 0)).toBeTruthy();
    const w = mod.PDFiumExt_OpenFileWriter();
    mod.PDFiumExt_SaveAsCopy(d, w);
    const size = mod.PDFiumExt_GetFileWriterSize(w);
    const out = exp.malloc(size);
    mod.PDFiumExt_GetFileWriterData(w, out, size);
    return new Uint8Array(heap().subarray(out, out + size));
  }

  beforeEach(async () => {
    vi.resetModules();
    replies = new Map();
    fetchMock = vi.fn(async () => ({ ok: true, arrayBuffer: async () => wasmBuffer() }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('postMessage', (r: PdfWorkerResponse) => replies.get(r.id)?.(r));
    vi.stubGlobal(
      'ImageData',
      class {
        constructor(
          public data: Uint8ClampedArray,
          public width: number,
          public height: number
        ) {}
      }
    );
    vi.stubGlobal('createImageBitmap', async (d: ImageData) => ({ width: d.width, height: d.height }));
    await import('../src/workers/pdf.worker');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    scope.onmessage = null as never;
  });

  it('stores password-protected PDFs so that they open without the password', async () => {
    const bytes = await encrypted('user');
    expect((await call('inspectAndUnlock', { bytes })).error).toMatch(/password/);
    const res = await call('inspectAndUnlock', { bytes, password: 'user' });
    const { unlockedBytes } = res.result as { unlockedBytes: Uint8Array };
    const tile = await call('renderTile', { blobKey: 'a', bytes: unlockedBytes, pageNumber: 1, scale: 1 });
    expect(tile).toMatchObject({ ok: true, result: { width: 200, height: 300 } });
  });

  it('stores a decrypted copy of owner-restricted PDFs', async () => {
    const res = await call('inspectAndUnlock', { bytes: await encrypted('') });
    const { unlockedBytes } = res.result as { unlockedBytes: Uint8Array | null };
    expect(unlockedBytes).not.toBeNull();
    // Throws EncryptedPDFError unless decrypted
    expect((await PDFDocument.load(unlockedBytes!)).getPageCount()).toBe(1);
  });

  it('rejects a PDF without pages', async () => {
    const empty = await (await PDFDocument.create()).save({ addDefaultPage: false });
    expect(await call('inspectAndUnlock', { bytes: empty })).toMatchObject({ ok: false });
  });

  it('rejects a damaged PDF that claims a million pages', async () => {
    const bytes = new TextEncoder().encode(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
        '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1000000>>endobj\n' +
        '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>endobj\ntrailer<</Root 1 0 R>>\n'
    );
    expect(await call('inspectAndUnlock', { bytes })).toMatchObject({ ok: false });
  });

  it('retries the PDFium load after a failed fetch', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const bytes = await doc.save();
    expect((await call('inspectAndUnlock', { bytes })).ok).toBe(false);
    expect((await call('inspectAndUnlock', { bytes })).ok).toBe(true);
  });

  it('caps the raster size of huge pages', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([14400, 7200]);
    const res = await call('renderTile', { blobKey: 'h', bytes: await doc.save(), pageNumber: 1, scale: 1 });
    const { width, height } = res.result as { width: number; height: number };
    expect(width * height).toBeLessThanOrEqual(4096 * 4096);
    expect(width / height).toBeCloseTo(2, 2);
  });

  it('closes the page before another request can close its document', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([50, 50]);
    vi.stubGlobal('createImageBitmap', async (d: ImageData) => {
      await call('evictAll');
      return { width: d.width, height: d.height };
    });
    native.events.length = 0;
    const res = await call('renderTile', { blobKey: 'r', bytes: await doc.save(), pageNumber: 1, scale: 1 });
    expect(res.ok).toBe(true);
    expect(native.events.filter((e) => e !== 'loadDocument')).toEqual(['closePage', 'closeDocument']);
  });

  it('closes the oldest document before loading a third one', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([50, 50]);
    const bytes = await doc.save();
    const params = { bytes, pageNumber: 1, scale: 1 };
    await call('renderTile', { ...params, blobKey: 'a' });
    await call('renderTile', { ...params, blobKey: 'b' });
    native.events.length = 0;
    await call('renderTile', { ...params, blobKey: 'c' });
    expect(native.events.slice(0, 2)).toEqual(['closeDocument', 'loadDocument']);
  });

  it('drops a grown WASM heap on background and restarts without the network', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([50, 50]);
    const bytes = await doc.save();
    const big = new Uint8Array(80 * 1024 * 1024);
    big.set(bytes, big.length - bytes.length);
    expect(await call('renderTile', { blobKey: 'small', bytes, pageNumber: 1, scale: 1 })).toMatchObject({ ok: true });
    const before = native.inits;
    await call('evictAll');
    await call('renderTile', { blobKey: 'small', bytes, pageNumber: 1, scale: 1 });
    expect(native.inits).toBe(before); // small heap is kept
    await call('inspectAndUnlock', { bytes: big });
    await call('evictAll');
    fetchMock.mockRejectedValue(new TypeError('offline'));
    expect(await call('renderTile', { blobKey: 'small', bytes, pageNumber: 1, scale: 1 })).toMatchObject({ ok: true });
    expect(native.inits).toBe(before + 1);
  });

  it('starts over with an empty heap once PDFium runs out of memory', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([50, 50]);
    const bytes = await doc.save();
    native.heapFull = true;
    expect((await call('inspectAndUnlock', { bytes })).error).toMatch(/out of memory/);
    expect((await call('inspectAndUnlock', { bytes })).ok).toBe(true);
  });

  it('replaces the PDFium instance after a trap', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([50, 50]);
    const bytes = await doc.save();
    native.trapNextRender = true;
    const params = { blobKey: 't', pageNumber: 1, scale: 1 };
    expect((await call('renderTile', { ...params, bytes })).ok).toBe(false);
    expect(await call('renderTile', params)).toMatchObject({ result: { needsBytes: true } });
    expect(await call('renderTile', { ...params, bytes })).toMatchObject({ result: { width: 50 } });
  });
});

describe('pdfEngine', () => {
  class FakeWorker {
    static all: FakeWorker[] = [];
    static silent = false;
    static tilePx = 10;
    onmessage: ((ev: { data: PdfWorkerResponse }) => void) | null = null;
    onerror: ((ev: { message: string }) => void) | null = null;
    open = new Set<string>();
    terminated = false;
    constructor() {
      FakeWorker.all.push(this);
    }
    terminate() {
      this.terminated = true;
    }
    postMessage({ id, method, params }: PdfWorkerRequest) {
      if (FakeWorker.silent) return;
      const key = String(params?.blobKey);
      if (params?.bytes) this.open.add(key);
      let result: unknown = { bitmap: { width: FakeWorker.tilePx, height: FakeWorker.tilePx, close: vi.fn() }, links: [] };
      if (method === 'evictAll') this.open.clear();
      else if (!this.open.has(key)) result = { needsBytes: true };
      queueMicrotask(() => this.onmessage?.({ data: { id, ok: true, result } }));
    }
  }

  let pdfEngine: typeof import('../src/engine/pdfEngine').pdfEngine;
  beforeEach(async () => {
    vi.resetModules();
    FakeWorker.all = [];
    FakeWorker.silent = false;
    FakeWorker.tilePx = 10;
    store.loadBlob.mockClear();
    vi.stubGlobal('Worker', FakeWorker);
    ({ pdfEngine } = await import('../src/engine/pdfEngine'));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('loads the PDF once per worker when several pages open together', async () => {
    const pages = [1, 2, 3, 4, 5];
    const tiles = await Promise.all([
      ...pages.map((p) => pdfEngine.renderPageTile('doc', p, 1)),
      ...pages.map((p) => pdfEngine.getPageLinks('doc', p)),
    ]);
    expect(tiles.every(Boolean)).toBe(true);
    expect(store.loadBlob.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('settles pending calls when a worker dies, then recovers on a new worker', async () => {
    FakeWorker.silent = true;
    const imports = [1, 2].map(() => pdfEngine.importPdfBytes(new Uint8Array(4), 'a.pdf'));
    const settled = Promise.allSettled(imports);
    const dead = [...FakeWorker.all];
    for (const w of dead) w.onerror?.({ message: 'load failed' });
    expect((await settled).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(dead.every((w) => w.terminated)).toBe(true);
    FakeWorker.silent = false;
    expect(await pdfEngine.renderPageTile('doc', 1, 1)).not.toBeNull();
  });

  it('bounds the tile cache by bytes, not only by count', async () => {
    FakeWorker.tilePx = 4096;
    const tiles: Array<ImageBitmap | null> = [];
    for (let p = 1; p <= 10; p++) tiles.push(await pdfEngine.renderPageTile('poster', p, 1));
    expect(pdfEngine.cachedTileCount).toBe(6);
    expect(tiles[0]!.close).toHaveBeenCalled();
    expect(tiles[9]!.close).not.toHaveBeenCalled();
  });

  it('never evicts the tile it is about to return when the device clock is set back', async () => {
    for (let p = 1; p <= 16; p++) await pdfEngine.renderPageTile('doc', p, 1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const tile = await pdfEngine.renderPageTile('doc', 17, 1);
    clock.mockRestore();
    expect(tile!.close).not.toHaveBeenCalled();
  });
});
