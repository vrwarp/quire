import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteDocument, VectorStroke } from '../src/types';

type Rpc = { id: number; method: string; params?: Record<string, unknown> };

/** Stand-in for StorageSyncWorker: records RPCs and answers them (in order) unless held. */
class FakeWorker {
  static calls: Rpc[] = [];
  static held: Array<() => void> = [];
  static hold = false;
  static respond: (rpc: Rpc) => unknown = () => null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: unknown = null;
  postMessage(rpc: Rpc, transfer: Transferable[] = []) {
    const received = structuredClone(rpc, { transfer });
    FakeWorker.calls.push(received);
    const reply = () => {
      let data: unknown;
      try {
        data = { id: rpc.id, ok: true, result: FakeWorker.respond(received) };
      } catch (err) {
        data = { id: rpc.id, ok: false, error: String(err) };
      }
      this.onmessage?.({ data });
    };
    if (FakeWorker.hold) FakeWorker.held.push(reply);
    else queueMicrotask(reply);
  }
  terminate() {}
}

const callsTo = (method: string) => FakeWorker.calls.filter((c) => c.method === method);

const stroke = (id: string, pageId: string): VectorStroke => ({
  id,
  pageId,
  tool: 'pen',
  color: '#18181b',
  width: 2,
  points: [{ x: 1, y: 2, pressure: 0.5, dtMs: 0, altitude: 1, azimuth: 0 }],
  bbox: { minX: 0, minY: 0, maxX: 3, maxY: 3 },
});

async function freshStorage() {
  vi.resetModules();
  return await import('../src/engine/storage');
}

async function threePageNote(mod: Awaited<ReturnType<typeof freshStorage>>): Promise<NoteDocument> {
  const base = mod.createNewNote(mod.DEFAULT_SETTINGS);
  const pages = ['a', 'b', 'c'].map((pageId) => ({ ...base.pages[0], pageId }));
  return {
    ...base,
    pages,
    strokesByPage: { a: [stroke('s1', 'a')], b: [stroke('s2', 'b')], c: [stroke('s3', 'c')] },
    textBoxesByPage: { a: [], b: [], c: [] },
    imagesByPage: { a: [], b: [], c: [] },
  };
}

describe('storage worker RPC payloads', () => {
  beforeEach(() => {
    FakeWorker.calls = [];
    FakeWorker.held = [];
    FakeWorker.hold = false;
    FakeWorker.respond = (rpc) => (rpc.method === 'getMeta' ? true : null);
    vi.stubGlobal('Worker', FakeWorker);
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => ({}), persist: async () => true },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, 'storage', { configurable: true, value: undefined });
  });

  it('posts only the dirty pages content on an autosave, with full metadata', async () => {
    const mod = await freshStorage();
    const note = await threePageNote(mod);
    await mod.quireStorage.saveNote(note, ['b']);
    const [rpc] = callsTo('saveNote');
    const sent = rpc.params!.note as NoteDocument;
    expect(sent.strokesByPage).toEqual({ b: note.strokesByPage.b });
    expect(mod.noteToSummary(sent)).toEqual(mod.noteToSummary(note));
    expect(rpc.params!.dirtyPageIds).toEqual(['b']);
  });

  it('full saves only post pages whose content is not on disk yet', async () => {
    const mod = await freshStorage();
    const note = await threePageNote(mod);
    const sentPages = (i: number) =>
      Object.keys((callsTo('saveNote')[i].params!.note as NoteDocument).strokesByPage);

    await mod.quireStorage.saveNote(note);
    await mod.quireStorage.saveNote({ ...note, title: 'Renamed' });
    const edited = { ...note, strokesByPage: { ...note.strokesByPage, c: [] as VectorStroke[] } };
    await mod.quireStorage.saveNote(edited);
    expect([sentPages(0), sentPages(1), sentPages(2)]).toEqual([['a', 'b', 'c'], [], ['c']]);

    // Undo returns to the earlier arrays, which are no longer what is on disk
    await mod.quireStorage.saveNote(note);
    expect(sentPages(3)).toEqual(['c']);
    // A copy of the note under another id must claim its pages itself
    await mod.quireStorage.saveNote({ ...note, id: 'other' });
    expect(sentPages(4)).toEqual(['a', 'b', 'c']);
    // Another tab may have written while this one was paused
    await mod.quireStorage.pauseForLockHandoff();
    await mod.quireStorage.resumeAfterLockHandoff();
    await mod.quireStorage.saveNote({ ...note, id: 'other' });
    expect(sentPages(5)).toEqual(['a', 'b', 'c']);
  });

  it('resends a page while an overlapping or failed save leaves its state unknown', async () => {
    const mod = await freshStorage();
    const note = await threePageNote(mod);
    const v2 = { ...note, strokesByPage: { ...note.strokesByPage, a: [stroke('s9', 'a')] } };
    await mod.quireStorage.init();
    FakeWorker.hold = true;
    const p1 = mod.quireStorage.saveNote(note, ['a']);
    const p2 = mod.quireStorage.saveNote(v2, ['a']);
    await vi.waitFor(() => expect(callsTo('saveNote')).toHaveLength(2));
    FakeWorker.held.shift()!();
    await p1; // v1 confirmed, but v2 is already queued behind it
    const p3 = mod.quireStorage.saveNote(note);
    await vi.waitFor(() => expect(callsTo('saveNote')).toHaveLength(3));
    expect((callsTo('saveNote')[2].params!.note as NoteDocument).strokesByPage.a).toHaveLength(1);
    FakeWorker.respond = () => {
      throw new Error('quota');
    };
    FakeWorker.held.forEach((reply) => reply());
    await expect(p2).rejects.toThrow();
    await expect(p3).rejects.toThrow();
    FakeWorker.hold = false;
    FakeWorker.respond = () => null;
    await mod.quireStorage.saveNote(note);
    expect(
      Object.keys((callsTo('saveNote')[3].params!.note as NoteDocument).strokesByPage)
    ).toEqual(['a', 'b', 'c']);
  });

  it('opens storage without waiting for the persistence permission', async () => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => ({}), persist: () => new Promise(() => {}) },
    });
    const mod = await freshStorage();
    await mod.quireStorage.init();
    expect(callsTo('init')).toHaveLength(1);
  });

  it('collapses settings changes made during a write into one write of the latest value', async () => {
    const mod = await freshStorage();
    await mod.quireStorage.init();
    const at = (eraserSize: 'small' | 'medium' | 'large') => ({ ...mod.DEFAULT_SETTINGS, eraserSize });
    const saved = () =>
      callsTo('saveSettings').map((c) => (c.params!.settings as { eraserSize: string }).eraserSize);
    FakeWorker.hold = true;
    const all = [at('small'), at('medium'), at('large')].map((v) => mod.quireStorage.saveSettings(v));
    await vi.waitFor(() => expect(saved()).toEqual(['small']));
    FakeWorker.hold = false;
    FakeWorker.held.forEach((reply) => reply());
    await Promise.all(all);
    expect(saved()).toEqual(['small', 'large']);

    // Going to the background or reading settings back must not leave a value behind
    FakeWorker.hold = true;
    void mod.quireStorage.saveSettings(at('small'));
    void mod.quireStorage.saveSettings(at('medium'));
    await vi.waitFor(() => expect(saved()).toHaveLength(3));
    window.dispatchEvent(new Event('pagehide'));
    expect(saved().slice(2)).toEqual(['small', 'medium']);
    void mod.quireStorage.saveSettings(at('large'));
    void mod.quireStorage.loadSettings();
    await vi.waitFor(() => expect(callsTo('loadSettings')).toHaveLength(1));
    expect(FakeWorker.calls.slice(-2).map((c) => c.method)).toEqual(['saveSettings', 'loadSettings']);
  });

  it('asks once for a page without a preview, until one is saved or another tab had control', async () => {
    const { quireStorage } = await freshStorage();
    const asked = () => callsTo('loadThumbnail').length;
    await quireStorage.loadThumbnail('p');
    await quireStorage.loadThumbnail('p');
    expect(asked()).toBe(1);
    await quireStorage.saveThumbnail('p', new Uint8Array([1]));
    await quireStorage.loadThumbnail('p');
    expect(asked()).toBe(2);
    await quireStorage.resumeAfterLockHandoff();
    await quireStorage.loadThumbnail('p');
    expect(asked()).toBe(3);
  });

  it('never posts ink with a metadata write', async () => {
    const mod = await freshStorage();
    const note = await threePageNote(mod);
    await mod.quireStorage.saveNoteMetadata(note);
    expect(callsTo('saveNoteMetadata')[0].params!.summary).toEqual(mod.noteToSummary(note));
  });
});

describe('thumbnail pen layer', () => {
  it('draws only the new strokes when a page is extended, and everything after an erase', async () => {
    vi.resetModules();
    const renderDryPenLayer = vi.fn((c: HTMLCanvasElement) => {
      c.width = 320;
    });
    const appendDryPenStroke = vi.fn((..._args: unknown[]) => true);
    vi.doMock('../src/engine/canvasRenderer', () => ({
      renderDryPenLayer,
      appendDryPenStroke,
      renderDryHighlighterLayer: vi.fn(),
      resolveStrokeColor: (c: string) => c,
    }));
    vi.doMock('../src/engine/paperTemplate', () => ({ drawPaperTemplateCanvas: vi.fn() }));
    const ctx = { drawImage: vi.fn(), save: vi.fn(), restore: vi.fn() };
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(ctx as unknown as null);
    const toBlob = vi
      .spyOn(HTMLCanvasElement.prototype, 'toBlob')
      .mockImplementation((cb) => cb(null));
    try {
      const { generateAndCacheThumbnail } = await import('../src/engine/thumbnails');
      const { createBlankPage } = await import('../src/engine/storage');
      const page = createBlankPage('lined', 'cream');
      const [s1, s2, s3] = ['1', '2', '3'].map((id) => stroke(id, page.pageId));

      await generateAndCacheThumbnail(page, [s1, s2], []);
      expect(renderDryPenLayer).toHaveBeenCalledTimes(1);
      await generateAndCacheThumbnail(page, [s1, s2, s3], []);
      expect(renderDryPenLayer).toHaveBeenCalledTimes(1);
      expect(appendDryPenStroke.mock.calls.map((c) => c[1])).toEqual([s3]);

      await generateAndCacheThumbnail(page, [s1, s3], []);
      await generateAndCacheThumbnail({ ...page, pageId: 'other' }, [s1, s3], []);
      expect(renderDryPenLayer).toHaveBeenCalledTimes(3);
      expect(appendDryPenStroke).toHaveBeenCalledTimes(1);

      // Backgrounding drops the retained layer, so the next refresh renders in full
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Reflect.deleteProperty(document, 'visibilityState');
      await generateAndCacheThumbnail({ ...page, pageId: 'other' }, [s1, s3], []);
      expect(renderDryPenLayer).toHaveBeenCalledTimes(4);
    } finally {
      getContext.mockRestore();
      toBlob.mockRestore();
      vi.doUnmock('../src/engine/canvasRenderer');
      vi.doUnmock('../src/engine/paperTemplate');
    }
  });
});

/** Just enough IndexedDB for the fallback paths; values are cloned like the real one. */
function fakeIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();
  const reads: string[] = [];
  const request = (value: () => unknown) => {
    const req = { result: undefined as unknown, onsuccess: null as (() => void) | null };
    queueMicrotask(() => {
      req.result = value();
      req.onsuccess?.();
    });
    return req;
  };
  const db = {
    objectStoreNames: { contains: (n: string) => stores.has(n) },
    createObjectStore: (n: string) => stores.set(n, new Map()),
    transaction: (n: string) => {
      const tx = { oncomplete: null as (() => void) | null, objectStore: () => store };
      const data = stores.get(n)!;
      const write = (fn: () => void) => {
        fn();
        queueMicrotask(() => tx.oncomplete?.());
      };
      const store = {
        put: (v: { id?: string }, k?: string) =>
          write(() => data.set(k ?? v.id!, structuredClone(v))),
        delete: (k: string) => write(() => data.delete(k)),
        get: (k: string) => request(() => structuredClone(data.get(k))),
        getAllKeys: () => request(() => [...data.keys()]),
        getAll: () => {
          reads.push(n);
          return request(() => structuredClone([...data.values()]));
        },
        openCursor: () => {
          reads.push(n);
          const rows = [...data.values()];
          let i = 0;
          const req = { result: null as unknown, onsuccess: null as (() => void) | null };
          const step = () =>
            queueMicrotask(() => {
              const value = rows[i++];
              req.result = value ? { value: structuredClone(value), continue: step } : null;
              req.onsuccess?.();
            });
          step();
          return req;
        },
      };
      return tx;
    },
  };
  const open = () => {
    const req = { result: db, onsuccess: null as (() => void) | null, onupgradeneeded: null as (() => void) | null };
    queueMicrotask(() => {
      if (stores.size === 0) req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  };
  return { open, reads };
}

describe('IndexedDB fallback', () => {
  let idb: ReturnType<typeof fakeIndexedDb>;
  beforeEach(() => {
    idb = fakeIndexedDb();
    vi.stubGlobal('indexedDB', idb);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('stores the whole recording after every appended chunk', async () => {
    const { quireStorage } = await freshStorage();
    expect(await quireStorage.appendBlobChunk('aud', new Uint8Array([1, 2]))).toBe(2);
    expect(await quireStorage.appendBlobChunk('aud', new Uint8Array([3]))).toBe(3);
    expect([...(await quireStorage.loadBlob('aud'))!]).toEqual([1, 2, 3]);
    await quireStorage.saveBlob('view', new Uint8Array([9, 8, 7, 6]).subarray(1, 3));
    const stored = await quireStorage.loadBlob('view');
    expect([...stored!]).toEqual([8, 7]);
    expect(stored!.buffer.byteLength).toBe(2);
  });

  it('reads the library once for summaries, health and search, and again after a write', async () => {
    const mod = await freshStorage();
    const note = { ...(await threePageNote(mod)), title: 'Alpha' };
    const expired = { ...note, id: 'old', deletedAt: 1 };
    await mod.quireStorage.saveNote(note);
    await mod.quireStorage.saveNote(expired);
    const sameIds = async (ids: string[]) =>
      expect((await mod.quireStorage.loadNoteSummaries()).map((n) => n.id)).toEqual(ids);

    await sameIds([note.id]); // purges the expired note, which drops the cached rows
    expect(await mod.quireStorage.loadNote('old')).toBeNull();
    idb.reads.length = 0;
    expect(await mod.quireStorage.loadNoteSummaries()).toEqual([mod.noteToSummary(note)]);
    expect((await mod.quireStorage.getStorageHealth()).noteCount).toBe(1);
    expect(await mod.quireStorage.searchNoteIds('alph')).toEqual([note.id]);
    expect(idb.reads.filter((s) => s === 'notes')).toHaveLength(1);

    await mod.quireStorage.saveNote({ ...note, title: 'Beta' });
    expect(await mod.quireStorage.searchNoteIds('alph')).toEqual([]);
    expect(await mod.quireStorage.searchNoteIds('beta')).toEqual([note.id]);
  });

  it('migrates v1 blobs and notes to the worker without loading all blobs or notes together', async () => {
    const old = await freshStorage();
    const note = await threePageNote(old);
    await old.quireStorage.saveNote(note);
    await old.quireStorage.saveBlob('k1', new Uint8Array([1, 2]));
    await old.quireStorage.saveBlob('k2', new Uint8Array([3]));
    FakeWorker.calls = [];
    FakeWorker.hold = false;
    FakeWorker.respond = () => null;
    idb.reads.length = 0;
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('Uint8Array', Object.getPrototypeOf(structuredClone(new Uint8Array(1))).constructor);
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: () => Promise.reject(new Error('none')) },
    });
    try {
      const { quireStorage } = await freshStorage();
      await quireStorage.init();
    } finally {
      Object.defineProperty(navigator, 'storage', { configurable: true, value: undefined });
    }
    expect(
      callsTo('saveBlob').map((c) => [c.params!.key, [...(c.params!.data as Uint8Array)]])
    ).toEqual([['k1', [1, 2]], ['k2', [3]]]);
    expect(callsTo('saveNote').map((c) => c.params!.note)).toEqual([note]);
    expect(callsTo('setMeta')[0].params).toEqual({ key: 'migrated_v1', value: true });
    expect(idb.reads).not.toContain('blobs');
    expect(idb.reads).not.toContain('notes');
  });
});
