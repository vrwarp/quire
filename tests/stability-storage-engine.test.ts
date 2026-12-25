import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteDocument } from '../src/types';

type Rpc = { id: number; method: string; params?: Record<string, unknown> };
type Handler = (method: string, params: Record<string, unknown>, worker: FakeWorker) => unknown;

/** Serial RPC worker double that mirrors storage.worker's queue + paused rejection. */
class FakeWorker {
  static handler: Handler = () => null;
  static instances: FakeWorker[] = [];
  static calls: string[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  terminated = false;
  paused = false;
  private queue: Promise<void> = Promise.resolve();

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage({ id, method, params }: Rpc): void {
    this.queue = this.queue.then(async () => {
      let reply: Record<string, unknown>;
      try {
        if (this.paused && method !== 'resume' && method !== 'pause') throw new Error('paused');
        const result = await FakeWorker.handler(method, params ?? {}, this);
        if (method === 'pause') this.paused = true;
        if (method === 'resume') this.paused = false;
        FakeWorker.calls.push(method);
        reply = { id, ok: true, result };
      } catch (err) {
        reply = { id, ok: false, error: (err as Error).message };
      }
      if (!this.terminated) this.onmessage?.({ data: reply });
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

function stubOpfs(extra: Record<string, unknown> = {}): void {
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => Promise.reject(new Error('NotFoundError')), ...extra },
  });
}

async function freshStorage() {
  vi.resetModules();
  return await import('../src/engine/storage');
}

function makeNote(id: string, title = id): NoteDocument {
  return {
    id,
    title,
    folderId: null,
    tags: [],
    isFavorite: false,
    scrollDirection: 'vertical',
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    pages: [],
    strokesByPage: {},
    textBoxesByPage: {},
    imagesByPage: {},
    audioSessions: [],
    hlc: { ts: 1, counter: 0, deviceId: 'd' },
  };
}

beforeEach(() => {
  FakeWorker.handler = (method) => (method === 'getMeta' ? true : null);
  FakeWorker.instances = [];
  FakeWorker.calls = [];
  vi.stubGlobal('Worker', FakeWorker);
  stubOpfs();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'storage');
  localStorage.clear();
});

describe('window lock handoff', () => {
  it('posts a save issued just before the handoff ahead of pause', async () => {
    const { quireStorage } = await freshStorage();
    await quireStorage.init();
    const save = quireStorage.saveNote(makeNote('n1'));
    const pause = quireStorage.pauseForLockHandoff();
    await expect(save).resolves.toBeUndefined();
    await pause;
    expect(FakeWorker.calls.slice(-2)).toEqual(['saveNote', 'pause']);
  });

  it('releases handles when the claim lands while init is still running', async () => {
    const { quireStorage } = await freshStorage();
    const init = quireStorage.init();
    await quireStorage.pauseForLockHandoff();
    await init;
    expect(FakeWorker.instances[0].paused).toBe(true);
  });

  it('holds audio chunks recorded while paused and appends them after resume', async () => {
    const { quireStorage } = await freshStorage();
    await quireStorage.init();
    await quireStorage.pauseForLockHandoff();
    const chunk = quireStorage.appendBlobChunk('audio_1', new Uint8Array([1, 2, 3]));
    chunk.catch(() => {});
    await new Promise((r) => setTimeout(r, 5));
    await quireStorage.resumeAfterLockHandoff();
    await expect(chunk).resolves.toBeNull();
    expect(FakeWorker.calls.slice(-2)).toEqual(['resume', 'appendBlobChunk']);
  });

  it('retries resume while the other window still holds the handles', async () => {
    const { quireStorage } = await freshStorage();
    await quireStorage.init();
    await quireStorage.pauseForLockHandoff();
    let failures = 2;
    FakeWorker.handler = (method) => {
      if (method === 'resume' && failures-- > 0) throw new Error('The object can not be modified.');
      return null;
    };
    vi.useFakeTimers();
    const resumed = quireStorage.resumeAfterLockHandoff();
    resumed.catch(() => {});
    await vi.runAllTimersAsync();
    await expect(resumed).resolves.toBeUndefined();
    expect(FakeWorker.instances[0].paused).toBe(false);
  });
});

describe('init', () => {
  it('settles when the worker script fails to load', async () => {
    const { quireStorage } = await freshStorage();
    FakeWorker.handler = () => new Promise(() => {});
    vi.useFakeTimers();
    let settled = false;
    void quireStorage.init().then(() => (settled = true));
    for (let i = 0; i < 6; i++) {
      FakeWorker.instances.at(-1)?.onerror?.({ message: '' });
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(settled).toBe(true);
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
  });

  it('retries with a fresh worker while the OPFS handles are still locked', async () => {
    const { quireStorage } = await freshStorage();
    let failures = 2;
    FakeWorker.handler = (method) => {
      if (method === 'init' && failures-- > 0) throw new Error('The object can not be modified.');
      return method === 'getMeta' ? true : null;
    };
    vi.useFakeTimers();
    const init = quireStorage.init();
    await vi.runAllTimersAsync();
    await init;
    expect(FakeWorker.instances.map((w) => w.terminated)).toEqual([true, true, false]);
    await quireStorage.saveNote(makeNote('n1'));
    expect(FakeWorker.calls.at(-1)).toBe('saveNote');
  });

  it('does not wait for the persistent-storage permission prompt', async () => {
    stubOpfs({ persist: () => new Promise(() => {}) });
    const { quireStorage } = await freshStorage();
    await expect(quireStorage.init()).resolves.toBeUndefined();
  });
});

/** Just enough IndexedDB for the fallback path: async requests, commit/abort, connection loss. */
class FakeIdb {
  stores: Record<string, Map<string, unknown>> = {
    notes: new Map(),
    folders: new Map(),
    blobs: new Map(),
    meta: new Map(),
  };
  opens = 0;
  failOpens = 0;
  abortNextWrite = false;
  connections: Array<{ closed: boolean; onclose: (() => void) | null }> = [];

  open() {
    this.opens++;
    const fail = this.failOpens-- > 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const req: any = { result: null, error: null };
    setTimeout(() => {
      if (fail) {
        req.error = new Error('open failed');
        req.onerror?.();
        return;
      }
      const conn = {
        closed: false,
        onclose: null,
        close: () => (conn.closed = true),
        objectStoreNames: { contains: () => true },
        transaction: (_names: string | string[], mode: string) => {
          if (conn.closed) throw new DOMException('closing', 'InvalidStateError');
          return this.begin(mode);
        },
      };
      this.connections.push(conn);
      req.result = conn;
      req.onsuccess?.();
    }, 0);
    return req;
  }

  private tail: Promise<void> = Promise.resolve();

  /** Transactions run strictly one after another, like overlapping readwrite ones do. */
  private begin(mode: string) {
    let done = () => {};
    const prev = this.tail;
    this.tail = new Promise<void>((resolve) => (done = resolve));
    const ops: Array<() => void> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tx: any = { error: null };
    const writes: Array<() => void> = [];
    const request = (op: () => unknown) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const req: any = { result: undefined };
      ops.push(() => {
        req.result = op();
        req.onsuccess?.();
      });
      return req;
    };
    tx.objectStore = (name: string) => {
      const map = this.stores[name];
      return {
        get: (key: string) => request(() => map.get(key)),
        getAll: () => request(() => [...map.values()]),
        getAllKeys: () => request(() => [...map.keys()]),
        put: (value: { id: string }, key?: string) =>
          request(() => void writes.push(() => map.set(key ?? value.id, value))),
        delete: (key: string) => request(() => void writes.push(() => map.delete(key))),
      };
    };
    const step = () => {
      const op = ops.shift();
      if (op) {
        op();
        setTimeout(step, 0);
        return;
      }
      if (mode === 'readwrite' && this.abortNextWrite) {
        this.abortNextWrite = false;
        tx.error = new DOMException('quota', 'QuotaExceededError');
        tx.onabort?.();
        done();
        return;
      }
      writes.forEach((w) => w());
      done();
      tx.oncomplete?.();
    };
    void prev.then(() => setTimeout(step, 0));
    return tx;
  }
}

function useFallback(): FakeIdb {
  const idb = new FakeIdb();
  vi.stubGlobal('indexedDB', idb);
  vi.stubGlobal('Worker', undefined);
  return idb;
}

describe('IndexedDB fallback', () => {
  it('rejects a save whose transaction aborts at commit (quota)', async () => {
    const idb = useFallback();
    const { quireStorage } = await freshStorage();
    idb.abortNextWrite = true;
    await expect(quireStorage.saveNote(makeNote('n1'))).rejects.toThrow('quota');
    await quireStorage.saveNote(makeNote('n1'));
    expect(idb.stores.notes.has('n1')).toBe(true);
  }, 1500);

  it('reopens after a failed open or a connection lost during suspend', async () => {
    const idb = useFallback();
    idb.failOpens = 1;
    const { quireStorage } = await freshStorage();
    await expect(quireStorage.saveNote(makeNote('n1'))).rejects.toThrow('open failed');
    await quireStorage.saveNote(makeNote('n1'));
    idb.connections[0].closed = true;
    await quireStorage.saveNote(makeNote('n2'));
    idb.connections[1].closed = true;
    idb.connections[1].onclose?.();
    expect(await quireStorage.loadNote('n2')).not.toBeNull();
    expect(idb.opens).toBe(4);
  }, 1500);

  it('does not revert a save that lands during an audio checkpoint', async () => {
    const idb = useFallback();
    const { quireStorage } = await freshStorage();
    await quireStorage.saveNote(makeNote('n1', 'old'));
    await Promise.all([
      quireStorage.updateAudioSessionCheckpoint('n1', 'aud', 1000, []),
      new Promise((res) => setTimeout(res, 1)).then(() =>
        quireStorage.saveNote(makeNote('n1', 'new'))
      ),
    ]);
    expect((idb.stores.notes.get('n1') as NoteDocument).title).toBe('new');
  }, 1500);

  it('still loads the library when purging an expired note fails', async () => {
    const idb = useFallback();
    const { quireStorage } = await freshStorage();
    idb.stores.notes.set('gone', { ...makeNote('gone'), deletedAt: 1 });
    idb.stores.notes.set('kept', makeNote('kept'));
    idb.abortNextWrite = true;
    expect((await quireStorage.loadNoteSummaries()).map((n) => n.id)).toEqual(['kept']);
  }, 1500);
});

/** In-memory catalog behind the worker double, surviving "relaunches" of the storage module. */
function useCatalog(failSave: (id: string) => boolean = () => false) {
  const meta = new Map<string, unknown>();
  const notes = new Map<string, NoteDocument>();
  const blobs = new Map<string, Uint8Array>();
  FakeWorker.handler = (method, params) => {
    if (method === 'getMeta') return meta.get(String(params.key)) ?? null;
    if (method === 'setMeta') return void meta.set(String(params.key), params.value);
    if (method === 'loadNote') return notes.get(String(params.noteId)) ?? null;
    if (method === 'saveBlob') return void blobs.set(String(params.key), params.data as Uint8Array);
    if (method === 'saveNote') {
      const note = params.note as NoteDocument;
      if (failSave(note.id)) throw new Error('bad note');
      return void notes.set(note.id, note);
    }
    return null;
  };
  return { meta, notes, blobs };
}

describe('legacy v1 migration', () => {
  it('isolates a failing note and never reverts edits when it retries', async () => {
    const idb = new FakeIdb();
    vi.stubGlobal('indexedDB', idb);
    for (const id of ['a', 'bad', 'c']) idb.stores.notes.set(id, makeNote(id));
    idb.stores.blobs.set('pdf_1', new Uint8Array([7]));
    let broken = true;
    const { meta, notes, blobs } = useCatalog((id) => broken && id === 'bad');

    await (await freshStorage()).quireStorage.init();
    expect([...notes.keys()]).toEqual(['a', 'c']);
    expect(blobs.has('pdf_1')).toBe(true);
    expect(meta.get('migrated_v1')).toBeUndefined();

    notes.set('a', { ...makeNote('a', 'edited since'), updatedAt: 2 });
    notes.delete('c');
    broken = false;
    await (await freshStorage()).quireStorage.init();
    expect(notes.get('a')?.title).toBe('edited since');
    expect([...notes.keys()].sort()).toEqual(['a', 'bad']);
    expect(meta.get('migrated_v1')).toBe(true);
  });
});

describe('fallback session recovery', () => {
  it('imports notes written while SQLite was unavailable without overwriting newer ones', async () => {
    const idb = new FakeIdb();
    vi.stubGlobal('indexedDB', idb);
    const { meta, notes, blobs } = useCatalog();
    meta.set('migrated_v1', true);
    const page = { pageId: 'pg_1', orderKey: '1', widthPt: 1, heightPt: 1 } as NoteDocument['pages'][0];
    notes.set('shared', { ...makeNote('shared', 'sqlite'), pages: [page] });
    const online = FakeWorker.handler;

    FakeWorker.handler = () => {
      throw new Error('UnknownError');
    };
    const offline = (await freshStorage()).quireStorage;
    await offline.saveNote(makeNote('new'));
    await offline.saveBlob('pdf_9', new Uint8Array([9]));
    await offline.saveNote({
      ...makeNote('shared', 'fallback'),
      pages: [page],
      hlc: { ts: 5, counter: 0, deviceId: 'd' },
    });
    expect((await offline.getStorageHealth()).privateModeWarning).toBe(true);

    FakeWorker.handler = online;
    await (await freshStorage()).quireStorage.init();
    expect(notes.has('new')).toBe(true);
    expect(blobs.has('pdf_9')).toBe(true);
    expect(notes.get('shared')?.title).toBe('sqlite');
    const copy = [...notes.values()].find((n) => n.title === 'fallback (recovered)');
    expect(copy?.pages[0].pageId).not.toBe('pg_1');

    const count = notes.size;
    await (await freshStorage()).quireStorage.init();
    expect(notes.size).toBe(count);
    expect(idb.stores.meta.size).toBe(0);
  });
});

describe('fallback session recovery retry', () => {
  it('rewrites a note whose import failed after its metadata was saved', async () => {
    const idb = new FakeIdb();
    vi.stubGlobal('indexedDB', idb);
    const { meta, notes } = useCatalog();
    meta.set('migrated_v1', true);
    const online = FakeWorker.handler;

    FakeWorker.handler = () => {
      throw new Error('UnknownError');
    };
    await (await freshStorage()).quireStorage.saveNote(makeNote('n', 'offline'));

    let fail = true;
    let writes = 0;
    FakeWorker.handler = (method, params, worker) => {
      const result = online(method, params, worker);
      if (method === 'saveNote') {
        writes++;
        if (fail) throw new Error('QuotaExceededError');
      }
      return result;
    };
    await (await freshStorage()).quireStorage.init();
    fail = false;
    await (await freshStorage()).quireStorage.init();
    expect(writes).toBe(2);
    expect([...notes.keys()]).toEqual(['n']);
    expect(idb.stores.meta.size).toBe(0);
  });
});

describe('normalizeLoadedSettings', () => {
  it('replaces null or mistyped values the editor reads on every render', async () => {
    const { normalizeLoadedSettings, DEFAULT_SETTINGS } = await freshStorage();
    const out = normalizeLoadedSettings({
      penColorPresets: null,
      highlighterColorPresets: 'yellow',
      audioPreRollMs: null,
      predictionLookaheadMs: 'x',
    });
    expect(out.penColorPresets).toEqual(DEFAULT_SETTINGS.penColorPresets);
    expect(out.highlighterColorPresets).toEqual(DEFAULT_SETTINGS.highlighterColorPresets);
    expect(out.audioPreRollMs).toBe(DEFAULT_SETTINGS.audioPreRollMs);
    expect(out.predictionLookaheadMs).toBe(DEFAULT_SETTINGS.predictionLookaheadMs);
  });
});

describe('note saves while another window owns the lock', () => {
  it('writes them on resume, as a copy if the other window changed the note', async () => {
    const { meta, notes } = useCatalog();
    meta.set('migrated_v1', true);
    notes.set('a', makeNote('a', 'old'));
    notes.set('b', makeNote('b', 'old'));
    const { quireStorage } = await freshStorage();
    await quireStorage.init();
    await quireStorage.pauseForLockHandoff();
    const saves = ['a', 'b'].map((id) => quireStorage.saveNote(makeNote(id, 'late stroke'), ['p']));
    saves.forEach((s) => s.catch(() => {}));
    await new Promise((r) => setTimeout(r, 5));
    const theirs = { ts: Date.now() + 1000, counter: 0, deviceId: 'd' };
    notes.set('b', { ...makeNote('b', 'theirs'), hlc: theirs });
    await quireStorage.resumeAfterLockHandoff();
    await Promise.all(saves);
    expect(notes.get('a')?.title).toBe('late stroke');
    expect(notes.get('b')?.title).toBe('theirs');
    expect([...notes.values()].some((n) => n.title === 'late stroke (recovered)')).toBe(true);
  });
});

describe('reads while another window owns the lock', () => {
  it('lets launch hydration finish after resume when the claim arrived mid-init', async () => {
    const { quireStorage } = await freshStorage();
    const hydrated = (async () => {
      await quireStorage.init();
      return await Promise.all([quireStorage.loadSettings(), quireStorage.loadNoteSummaries()]);
    })();
    hydrated.catch(() => {});
    await quireStorage.pauseForLockHandoff();
    await new Promise((r) => setTimeout(r, 5));
    await quireStorage.resumeAfterLockHandoff();
    expect(await hydrated).toHaveLength(2);
  });
});
