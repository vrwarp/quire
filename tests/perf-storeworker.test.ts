// @vitest-environment node
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteDocument, VectorStroke } from '../src/types';

/**
 * Drives the real storage worker against real SQLite (in memory) and an in-memory OPFS whose
 * sync access handles are exclusive per file, like the browser's.
 */
const sqlLog: string[] = [];
let sqlite: { selectObjects: (sql: string, bind?: unknown[]) => Array<Record<string, unknown>> };

vi.mock('@sqlite.org/sqlite-wasm/sqlite3.wasm?url', () => ({ default: 'sqlite3.wasm' }));
vi.mock('@sqlite.org/sqlite-wasm', async (importOriginal) => {
  const mod = (await importOriginal()) as { default: () => Promise<{ oo1: { DB: new (f: string) => object } }> };
  return {
    default: async () => {
      const real = await mod.default();
      class MemoryDb extends real.oo1.DB {
        constructor() {
          super(':memory:');
          sqlite = this as never;
        }
        exec(...args: unknown[]) {
          const a = args[0] as string | { sql: string };
          sqlLog.push(typeof a === 'string' ? a : a.sql);
          return (super['exec' as never] as (...x: unknown[]) => unknown).apply(this, args);
        }
      }
      return {
        installOpfsSAHPoolVfs: async () => ({
          OpfsSAHPoolDb: MemoryDb,
          pauseVfs: () => undefined,
          unpauseVfs: async () => undefined,
        }),
      };
    },
  };
});

const opfs = { bytesRead: 0, handlesOpened: 0, maxOpen: 0, open: 0 };

class FakeFile {
  data = new Uint8Array(0);
  locked = false;
  kind = 'file';
  async createSyncAccessHandle() {
    await Promise.resolve();
    if (this.locked) throw new DOMException('locked', 'NoModificationAllowedError');
    this.locked = true;
    opfs.handlesOpened++;
    opfs.maxOpen = Math.max(opfs.maxOpen, ++opfs.open);
    return {
      getSize: () => this.data.byteLength,
      read: (buf: Uint8Array, o?: { at?: number }) => {
        const part = this.data.subarray(o?.at ?? 0, (o?.at ?? 0) + buf.byteLength);
        buf.set(part);
        opfs.bytesRead += part.byteLength;
        return part.byteLength;
      },
      write: (buf: Uint8Array, o?: { at?: number }) => {
        const at = o?.at ?? 0;
        const next = new Uint8Array(Math.max(this.data.byteLength, at + buf.byteLength));
        next.set(this.data);
        next.set(buf, at);
        this.data = next;
        return buf.byteLength;
      },
      truncate: (n: number) => {
        this.data = this.data.slice(0, n);
      },
      flush: () => undefined,
      close: () => {
        this.locked = false;
        opfs.open--;
      },
    };
  }
}

class FakeDir {
  entries = new Map<string, FakeFile | FakeDir>();
  async getDirectoryHandle(name: string) {
    if (!this.entries.has(name)) this.entries.set(name, new FakeDir());
    return this.entries.get(name) as FakeDir;
  }
  async getFileHandle(name: string, o?: { create?: boolean }) {
    if (!this.entries.has(name)) {
      if (!o?.create) throw new DOMException('missing', 'NotFoundError');
      this.entries.set(name, new FakeFile());
    }
    return this.entries.get(name) as FakeFile;
  }
  async removeEntry(name: string) {
    if (!this.entries.delete(name)) throw new DOMException('missing', 'NotFoundError');
  }
}

const root = new FakeDir();
const dir = (name: string) => (root.entries.get('quire-v2') as FakeDir).entries.get(name) as FakeDir;

type Rpc = { id: number; ok: boolean; result?: unknown; error?: string };
const pending = new Map<number, (r: Rpc) => void>();
let nextId = 0;
const scope = globalThis as unknown as {
  self: unknown;
  onmessage: (ev: { data: unknown }) => void;
  postMessage: (r: Rpc) => void;
};

function rpc<T>(method: string, params?: Record<string, unknown>): Promise<T> {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, (r) => (r.ok ? resolve(structuredClone(r.result) as T) : reject(new Error(r.error))));
    scope.onmessage({ data: { id, method, params } });
  });
}

function stroke(id: string, pageId: string, points = 4): VectorStroke {
  return {
    id,
    pageId,
    tool: 'pen',
    color: '#000000',
    width: 2,
    points: Array.from({ length: points }, (_, i) => ({
      x: i,
      y: i * 2,
      pressure: 1,
      dtMs: i,
      altitude: 1,
      azimuth: 0,
    })),
    bbox: { minX: 0, minY: 0, maxX: points, maxY: points * 2 },
  } as VectorStroke;
}

function makeNote(id: string, pageCount: number, over: Partial<NoteDocument> = {}): NoteDocument {
  const pages = Array.from({ length: pageCount }, (_, i) => ({
    pageId: `${id}_p${i}`,
    orderKey: String(1000 + i),
    widthPt: 612,
    heightPt: 792,
    source: { kind: 'template', template: 'lined', theme: 'cream' },
  })) as NoteDocument['pages'];
  const note = {
    id,
    title: `Title ${id}`,
    folderId: null,
    tags: ['physics'],
    isFavorite: false,
    scrollDirection: 'vertical',
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    pages,
    strokesByPage: {},
    textBoxesByPage: {},
    imagesByPage: {},
    audioSessions: [],
    hlc: { ts: 1, counter: 0, deviceId: 'd' },
  } as NoteDocument;
  for (const p of pages) {
    note.strokesByPage[p.pageId] = [stroke(`s_${p.pageId}`, p.pageId)];
    note.textBoxesByPage[p.pageId] = [
      { id: `t_${p.pageId}`, pageId: p.pageId, plainText: `text${p.pageId.replace(/_/g, '')}` },
    ] as never;
    note.imagesByPage[p.pageId] = [];
  }
  return { ...note, ...over };
}

const ftsWrites = () => sqlLog.filter((q) => /(INSERT INTO|DELETE FROM) notes_fts/.test(q)).length;

beforeAll(async () => {
  scope.self = globalThis;
  scope.postMessage = (r) => {
    pending.get(r.id)?.(r);
    pending.delete(r.id);
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: { storage: { getDirectory: async () => root } },
    configurable: true,
  });
  await import('../src/workers/storage.worker');
  await rpc('init');
});

beforeEach(async () => {
  for (const { id } of sqlite.selectObjects('SELECT id FROM notes')) {
    await rpc('hardDeleteNote', { noteId: id });
  }
  sqlLog.length = 0;
  Object.assign(opfs, { bytesRead: 0, handlesOpened: 0, maxOpen: 0, open: 0 });
});

describe('storage worker full-text index', () => {
  it('does not rewrite the index on ink-only autosaves', async () => {
    const note = makeNote('ink', 3);
    await rpc('saveNote', { note });
    expect(await rpc('searchNoteIds', { query: 'textinkp1' })).toEqual(['ink']);
    sqlLog.length = 0;

    const pageId = note.pages[1].pageId;
    note.strokesByPage[pageId].push(stroke('extra', pageId));
    await rpc('saveNote', { note: { ...note, updatedAt: 2 }, dirtyPageIds: [pageId] });
    expect(ftsWrites()).toBe(0);
    const loaded = await rpc<NoteDocument>('loadNote', { noteId: 'ink' });
    expect(loaded.strokesByPage[pageId]).toHaveLength(2);
    expect(loaded.updatedAt).toBe(2);
  });

  it('keeps exactly one row per note through edits, renames, deletes and a pause', async () => {
    await rpc('saveNote', { note: makeNote('a', 2) });
    await rpc('saveNote', { note: makeNote('b', 2) });
    await rpc('saveNoteMetadata', { summary: { ...makeNote('a', 2), title: 'Renamed' } });
    expect(await rpc('searchNoteIds', { query: 'renamed' })).toEqual(['a']);
    expect(await rpc('searchNoteIds', { query: 'textap1' })).toEqual(['a']);
    expect(await rpc('searchNoteIds', { query: 'title' })).toEqual(['b']);

    const b = makeNote('b', 2);
    b.textBoxesByPage.b_p0[0].plainText = 'entropy';
    await rpc('saveNote', { note: b, dirtyPageIds: ['b_p0'] });
    expect(await rpc('searchNoteIds', { query: 'entropy' })).toEqual(['b']);
    expect(await rpc('searchNoteIds', { query: 'textbp0' })).toEqual([]);
    const count = 'SELECT note_id, COUNT(*) AS c FROM notes_fts GROUP BY note_id ORDER BY note_id';
    expect(sqlite.selectObjects(count)).toEqual([
      { note_id: 'a', c: 1 },
      { note_id: 'b', c: 1 },
    ]);

    await rpc('hardDeleteNote', { noteId: 'a' });
    expect(sqlite.selectObjects(count)).toEqual([{ note_id: 'b', c: 1 }]);
  });
});

describe('storage worker page saves', () => {
  it('indexes a bulk save in one transaction and persists every page', async () => {
    const note = makeNote('bulk', 40);
    await rpc('saveNote', { note });
    expect(sqlLog.filter((q) => q === 'BEGIN')).toHaveLength(1);
    expect(ftsWrites()).toBe(1);
    expect(opfs.maxOpen).toBeLessThanOrEqual(8);
    expect(opfs.open).toBe(0);
    expect(dir('pages').entries.size).toBe(40);
    expect(sqlite.selectObjects("SELECT page_id FROM page_index WHERE note_id = 'bulk'")).toHaveLength(40);

    const loaded = await rpc<NoteDocument>('loadNote', { noteId: 'bulk' });
    expect(Object.keys(loaded.strokesByPage)).toEqual(note.pages.map((p) => p.pageId));
    expect(loaded.strokesByPage).toEqual(note.strokesByPage);
    expect(loaded.textBoxesByPage).toEqual(note.textBoxesByPage);
  });

  it('indexes the pages that reached disk when another page fails to write', async () => {
    const note = makeNote('partial', 3);
    await rpc('saveNote', { note: makeNote('partial', 0) });
    const locked = await dir('pages').getFileHandle('partial_p1.qbin', { create: true });
    locked.locked = true;
    await expect(rpc('saveNote', { note })).rejects.toThrow('locked');
    locked.locked = false;
    expect(opfs.open).toBe(0);
    expect(await rpc('searchNoteIds', { query: 'textpartialp0' })).toEqual(['partial']);
    expect(await rpc('searchNoteIds', { query: 'textpartialp1' })).toEqual([]);
  });

  it('drops the index row when a page becomes empty', async () => {
    const note = makeNote('empty', 1);
    await rpc('saveNote', { note });
    await rpc('savePage', {
      noteId: 'empty',
      payload: { pageId: 'empty_p0', strokes: [], textBoxes: [], images: [] },
    });
    expect(await rpc('searchNoteIds', { query: 'textemptyp0' })).toEqual([]);
    const loaded = await rpc<NoteDocument>('loadNote', { noteId: 'empty' });
    expect(loaded.strokesByPage.empty_p0).toEqual([]);
  });
});

describe('storage worker note loads', () => {
  it('hydrates pages concurrently, in page order, with the WAL winning over the snapshot', async () => {
    const note = makeNote('load', 20);
    await rpc('saveNote', { note });
    const [first] = note.pages;
    note.strokesByPage[first.pageId] = [stroke('newer', first.pageId)];
    await rpc('saveNote', { note, dirtyPageIds: [first.pageId] });
    opfs.maxOpen = 0;
    const loaded = await rpc<NoteDocument>('loadNote', { noteId: 'load' });
    expect(opfs.maxOpen).toBeGreaterThan(1);
    expect(opfs.maxOpen).toBeLessThanOrEqual(8);
    expect(loaded).toEqual(note);
    expect(Object.keys(loaded.imagesByPage)).toEqual(note.pages.map((p) => p.pageId));
    expect(await rpc('loadAllNotes')).toEqual([loaded]);
  });

  it('closes every handle and keeps the bytes of a corrupt page, which opens blank', async () => {
    const note = makeNote('corrupt', 12);
    await rpc('saveNote', { note });
    (dir('pages').entries.get('corrupt_p1.qbin') as FakeFile).data[0] ^= 0xff;
    const loaded = await rpc<NoteDocument>('loadNote', { noteId: 'corrupt' });
    expect(opfs.open).toBe(0);
    expect(loaded.strokesByPage.corrupt_p1).toEqual([]);
    expect(loaded.strokesByPage.corrupt_p2).toEqual(note.strokesByPage.corrupt_p2);
    expect(dir('pages').entries.has('corrupt_p1.corrupt')).toBe(true);
  });
});

describe('storage worker blob GC', () => {
  const saveBlob = (key: string) => rpc('saveBlob', { key, data: new Uint8Array([1, 2, 3]) });
  const blobKeys = () =>
    sqlite.selectObjects('SELECT blob_key FROM blob_refs ORDER BY blob_key').map((r) => r.blob_key);

  it('reads no note metadata when no blob is tracked', async () => {
    await rpc('saveNote', { note: makeNote('gcnone', 2) });
    sqlite.selectObjects('DELETE FROM blob_refs');
    const db = sqlite as unknown as { selectObjects: (sql: string) => unknown };
    const select = vi.spyOn(db, 'selectObjects');
    expect(await rpc('runBlobGc')).toBe(0);
    expect(select).toHaveBeenCalledTimes(1);
    select.mockRestore();
  });

  it('opens no page when every blob is referenced by note metadata', async () => {
    const note = makeNote('gcpdf', 10);
    note.pages[0].source = { kind: 'pdf', blobKey: 'doc.pdf', pageIndex: 0 } as never;
    await rpc('saveNote', { note });
    await saveBlob('doc.pdf');
    opfs.handlesOpened = 0;
    expect(await rpc('runBlobGc')).toBe(0);
    expect(opfs.handlesOpened).toBe(0);
    expect(blobKeys()).toEqual(['doc.pdf']);
  });

  it('keeps images referenced from snapshots and WALs, purges the rest, skips point data', async () => {
    const note = makeNote('gcimg', 3);
    const [snap, wal, plain] = note.pages.map((p) => p.pageId);
    note.imagesByPage[snap] = [{ id: 'i1', pageId: snap, blobKey: 'snap.png' }] as never;
    note.strokesByPage[plain] = [stroke('long', plain, 20_000)];
    await rpc('saveNote', { note });
    note.imagesByPage[wal] = [{ id: 'i2', pageId: wal, blobKey: 'wal.png' }] as never;
    await rpc('saveNote', { note, dirtyPageIds: [wal] });
    for (const k of ['snap.png', 'wal.png', 'orphan-a.png', 'orphan-b.png']) await saveBlob(k);
    opfs.bytesRead = 0;
    expect(await rpc('runBlobGc')).toBe(2);
    expect(opfs.bytesRead).toBeLessThan(20_000);
    expect(blobKeys()).toEqual(['snap.png', 'wal.png']);
    expect([...dir('blobs').entries.keys()].sort()).toEqual(['snap.png', 'wal.png']);
  });

  it('purges nothing when a page cannot be parsed', async () => {
    await rpc('saveNote', { note: makeNote('gcbad', 2) });
    await saveBlob('maybe.png');
    (dir('pages').entries.get('gcbad_p0.qbin') as FakeFile).data[0] ^= 0xff;
    await expect(rpc('runBlobGc')).rejects.toThrow('invalid magic');
    expect(blobKeys()).toContain('maybe.png');
  });
});

describe('storage worker deletes and folders', () => {
  it('removes every file and row of a note in one transaction, leaving other notes alone', async () => {
    await rpc('saveNote', { note: makeNote('del', 12) });
    await rpc('saveNote', { note: makeNote('keep', 2) });
    await rpc('saveThumbnail', { pageId: 'del_p3', data: new Uint8Array([1]) });
    sqlLog.length = 0;
    await rpc('hardDeleteNote', { noteId: 'del' });
    expect(sqlLog.filter((q) => q === 'BEGIN')).toHaveLength(1);
    const files = [...dir('pages').entries.keys()].filter((f) => /^(del|keep)_/.test(f)).sort();
    expect(files).toEqual(['keep_p0.qbin', 'keep_p1.qbin']);
    expect(dir('thumbs').entries.has('del_p3.webp')).toBe(false);
    expect(await rpc('loadNote', { noteId: 'del' })).toBeNull();
    expect(await rpc('searchNoteIds', { query: 'physics' })).toEqual(['keep']);
  });

  it('re-indexes folder notes on rename only, in one transaction', async () => {
    const folder = { id: 'f1', name: 'Chemistry', parentId: null, color: '#fff', createdAt: 1 };
    await rpc('saveFolder', { folder });
    for (const id of ['x', 'y', 'z']) {
      await rpc('saveNote', { note: makeNote(id, 1, { folderId: 'f1' }) });
    }
    expect(await rpc('searchNoteIds', { query: 'chemistry' })).toHaveLength(3);
    sqlLog.length = 0;
    await rpc('saveFolder', { folder: { ...folder, color: '#000' } });
    expect(ftsWrites()).toBe(0);
    expect(await rpc('loadAllFolders')).toMatchObject([{ id: 'f1', color: '#000' }]);

    sqlLog.length = 0;
    await rpc('saveFolder', { folder: { ...folder, name: 'Biology' } });
    expect(sqlLog.filter((q) => q === 'BEGIN')).toHaveLength(1);
    expect((await rpc<string[]>('searchNoteIds', { query: 'biology' })).sort()).toEqual(['x', 'y', 'z']);
    expect(await rpc('searchNoteIds', { query: 'chemistry' })).toEqual([]);
  });
});

describe('storage worker folder rename failure', () => {
  it('keeps the old name when re-indexing fails, so a retry re-indexes', async () => {
    const folder = { id: 'f2', name: 'Latin', parentId: null, color: '#fff', createdAt: 2 };
    await rpc('saveFolder', { folder });
    await rpc('saveNote', { note: makeNote('r', 1, { folderId: 'f2' }) });
    const db = sqlite as unknown as { exec: (...a: unknown[]) => unknown };
    const exec = db.exec;
    db.exec = function (...a: unknown[]) {
      const q = a[0] as { sql?: string };
      if (q.sql?.startsWith('INSERT INTO notes_fts')) throw new Error('quota');
      return exec.apply(this, a);
    };
    const renamed = { ...folder, name: 'Greek' };
    await expect(rpc('saveFolder', { folder: renamed })).rejects.toThrow('quota');
    db.exec = exec;
    expect(await rpc('searchNoteIds', { query: 'latin' })).toEqual(['r']);
    await rpc('saveFolder', { folder: renamed });
    expect(await rpc('searchNoteIds', { query: 'greek' })).toEqual(['r']);
  });
});

describe('storage worker thumbnail bursts', () => {
  const save = (pageId: string, byte: number) =>
    rpc('saveThumbnail', { pageId, data: new Uint8Array([byte]) });
  const load = (pageId: string) => rpc<Uint8Array | null>('loadThumbnail', { pageId });

  it('overlaps reads of different pages but never drops a repeated read', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `burst${i}`);
    await Promise.all(ids.map((id, i) => save(id, i)));
    opfs.maxOpen = 0;
    const got = await Promise.all([...ids, ...ids].map(load));
    expect(got.map((b) => b?.[0])).toEqual([...ids, ...ids].map((_, i) => i % 40));
    expect(opfs.maxOpen).toBeGreaterThan(1);
    expect(opfs.maxOpen).toBeLessThanOrEqual(8);
  });

  it('keeps reads ordered against writes issued before and after them', async () => {
    const results = await Promise.all([
      save('order', 1),
      load('order'),
      save('order', 2),
      load('order'),
      load('order'),
      save('order', 3),
    ]);
    expect([results[1], results[3], results[4]].map((b) => (b as Uint8Array)[0])).toEqual([1, 2, 2]);
    expect((await load('order'))?.[0]).toBe(3);
  });
});

describe('importing an archive that conflicts with a local note', () => {
  it('keeps both versions on disk, and deleting the copy leaves the local note intact', async () => {
    const { quireStorage } = await import('../src/engine/storage');
    const { importQuireArchive } = await import('../src/engine/exportEngine');
    const { zipSync, strToU8 } = await import('fflate');
    vi.spyOn(quireStorage, 'loadNote').mockImplementation((noteId) => rpc('loadNote', { noteId }));
    vi.spyOn(quireStorage, 'saveNote').mockImplementation((note) => rpc('saveNote', { note }));

    const local = makeNote('n', 2, { hlc: { ts: 10, counter: 0, deviceId: 'ipad' } });
    const [p0] = local.pages.map((p) => p.pageId);
    const remote = structuredClone({ ...local, hlc: { ts: 20, counter: 0, deviceId: 'mac' } });
    local.strokesByPage[p0] = [stroke('local_ink', p0)];
    remote.strokesByPage[p0] = [stroke('remote_ink', p0)];
    await rpc('saveNote', { note: local });

    const { conflictCopies } = await importQuireArchive(
      zipSync({ 'manifest.json': strToU8(JSON.stringify({ kind: 'quire-note', note: remote })) })
    );
    expect(conflictCopies).toHaveLength(1);

    const inkOnFirstPage = async (noteId: string) => {
      const note = await rpc<NoteDocument>('loadNote', { noteId });
      const { pageId } = note.pages[0];
      const strokes = note.strokesByPage[pageId] ?? [];
      expect(strokes.every((s) => s.pageId === pageId)).toBe(true);
      return strokes.map((s) => s.id);
    };
    expect(await inkOnFirstPage('n')).toEqual(['local_ink']);
    expect(await inkOnFirstPage(conflictCopies[0].id)).toEqual(['remote_ink']);

    await rpc('hardDeleteNote', { noteId: conflictCopies[0].id });
    expect(await inkOnFirstPage('n')).toEqual(['local_ink']);
    vi.restoreAllMocks();
  });
});
