import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteDocument, PagePayload, VectorStroke } from '../src/types';

/** In-memory OPFS with exclusive SyncAccessHandles, plus a real in-memory SQLite behind a fake SAH pool. */
interface FakeFile {
  bytes: Uint8Array;
  locked: boolean;
}

const fault = {
  /** Return a replacement for the write (or throw) to simulate a kill, a full disk or a dead handle. */
  onWrite: null as null | ((name: string, bytes: Uint8Array) => number | undefined),
  onOpen: null as null | ((name: string) => void),
  onRemove: null as null | ((name: string) => void),
};

const named = (name: string) => Object.assign(new Error(name), { name });

class FakeDir {
  dirs = new Map<string, FakeDir>();
  files = new Map<string, FakeFile>();
  async getDirectoryHandle(name: string) {
    if (!this.dirs.has(name)) this.dirs.set(name, new FakeDir());
    return this.dirs.get(name)!;
  }
  async getFileHandle(name: string, opts?: { create?: boolean }) {
    if (!this.files.has(name)) {
      if (!opts?.create) throw named('NotFoundError');
      this.files.set(name, { bytes: new Uint8Array(0), locked: false });
    }
    const file = this.files.get(name)!;
    return {
      createSyncAccessHandle: async () => {
        fault.onOpen?.(name);
        if (file.locked) throw named('NoModificationAllowedError');
        file.locked = true;
        const put = (src: Uint8Array, at: number) => {
          const next = new Uint8Array(Math.max(file.bytes.length, at + src.length));
          next.set(file.bytes);
          next.set(src, at);
          file.bytes = next;
        };
        return {
          getSize: () => file.bytes.length,
          read: (buf: Uint8Array, o?: { at?: number }) => {
            const slice = file.bytes.subarray(o?.at ?? 0, (o?.at ?? 0) + buf.length);
            buf.set(slice);
            return slice.length;
          },
          write: (buf: Uint8Array, o?: { at?: number }) => {
            const short = fault.onWrite?.(name, buf);
            if (short !== undefined) {
              put(buf.subarray(0, short), o?.at ?? 0);
              return short;
            }
            put(buf, o?.at ?? 0);
            return buf.length;
          },
          truncate: (n: number) => {
            const next = new Uint8Array(n);
            next.set(file.bytes.subarray(0, n));
            file.bytes = next;
          },
          flush: () => {},
          close: () => {
            file.locked = false;
          },
        };
      },
    };
  }
  async removeEntry(name: string) {
    fault.onRemove?.(name);
    const file = this.files.get(name);
    if (!file) throw named('NotFoundError');
    if (file.locked) throw named('NoModificationAllowedError');
    this.files.delete(name);
  }
}

const pool = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: null as any,
  opened: 0,
  installFailures: [] as Error[],
  resumeFailures: [] as Error[],
};

vi.mock('@sqlite.org/sqlite-wasm/sqlite3.wasm?url', () => ({ default: 'sqlite3.wasm' }));
vi.mock('@sqlite.org/sqlite-wasm', async (importOriginal) => {
  const real = (await importOriginal()) as { default: () => Promise<Record<string, unknown>> };
  let ready: Promise<Record<string, unknown>> | null = null;
  return {
    default: async () => {
      ready ??= real.default();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sqlite3 = (await ready) as any;
      return {
        ...sqlite3,
        installOpfsSAHPoolVfs: async () => {
          const failure = pool.installFailures.shift();
          if (failure) throw failure;
          return {
            OpfsSAHPoolDb: function OpfsSAHPoolDb() {
              pool.opened++;
              pool.db ??= new sqlite3.oo1.DB(':memory:', 'c');
              // Keep the content alive across close(), like a file would
              pool.db.close = () => {};
              return pool.db;
            },
            pauseVfs: () => {},
            unpauseVfs: async () => {
              const err = pool.resumeFailures.shift();
              if (err) throw err;
            },
          };
        },
      };
    },
  };
});

let root: FakeDir;
let rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

async function bootWorker(): Promise<void> {
  vi.resetModules();
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  window.postMessage = ((msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
    const entry = pending.get(msg.id);
    if (msg.ok) entry?.resolve(msg.result);
    else entry?.reject(new Error(msg.error));
  }) as typeof window.postMessage;
  await import('../src/workers/storage.worker');
  const handler = self.onmessage as unknown as (ev: { data: unknown }) => void;
  let id = 0;
  rpc = <T,>(method: string, params?: Record<string, unknown>) =>
    new Promise<T>((resolve, reject) => {
      const next = ++id;
      pending.set(next, { resolve: resolve as (v: unknown) => void, reject });
      handler.call(self, { data: { id: next, method, params } });
    });
}

function stroke(id: string, pageId: string): VectorStroke {
  return {
    id,
    pageId,
    tool: 'pen',
    color: '#000',
    width: 2,
    points: [{ x: 1, y: 2, pressure: 0.5, altitude: 1, azimuth: 0, dtMs: 0 }],
    bbox: { minX: 1, minY: 2, maxX: 1, maxY: 2 },
  };
}

function page(pageId: string, ...strokeIds: string[]): PagePayload {
  return { pageId, strokes: strokeIds.map((s) => stroke(s, pageId)), textBoxes: [], images: [] };
}

function note(id: string, pages: PagePayload[]): NoteDocument {
  return {
    id,
    title: id,
    folderId: null,
    tags: [],
    isFavorite: false,
    scrollDirection: 'vertical',
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    pages: pages.map((p, i) => ({
      pageId: p.pageId,
      orderKey: String(i),
      widthPt: 612,
      heightPt: 792,
      source: { kind: 'template', template: 'blank', theme: 'light' },
    })),
    audioSessions: [],
    hlc: { ts: 1, counter: 0, deviceId: 'd' },
    strokesByPage: Object.fromEntries(pages.map((p) => [p.pageId, p.strokes])),
    textBoxesByPage: Object.fromEntries(pages.map((p) => [p.pageId, p.textBoxes])),
    imagesByPage: Object.fromEntries(pages.map((p) => [p.pageId, p.images])),
  };
}

const quireDir = (name: string) => root.dirs.get('quire-v2')!.dirs.get(name)!;
const strokeIds = async (noteId: string, pageId: string) =>
  (await rpc<NoteDocument>('loadNote', { noteId })).strokesByPage[pageId].map((s) => s.id);

beforeEach(async () => {
  root = new FakeDir();
  fault.onWrite = null;
  fault.onOpen = null;
  fault.onRemove = null;
  pool.db = null;
  pool.opened = 0;
  pool.installFailures = [];
  pool.resumeFailures = [];
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => root },
  });
  await bootWorker();
  await rpc('init');
});

describe('storage worker: page WAL and snapshots', () => {
  it('keeps saves readable after a torn frame was left at the end of the WAL', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]), dirtyPageIds: ['p1'] });
    const wal = quireDir('wal').files.get('p1.wal')!;
    const torn = new Uint8Array(wal.bytes.length + 40);
    torn.set(wal.bytes);
    torn.set(wal.bytes.subarray(0, 40), wal.bytes.length);
    wal.bytes = torn;
    await rpc('savePage', { noteId: 'n1', payload: page('p1', 'a', 'b') });
    expect(await strokeIds('n1', 'p1')).toEqual(['a', 'b']);
  });

  it('rolls back and reports a short WAL write on a full disk', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]), dirtyPageIds: ['p1'] });
    fault.onWrite = () => 30;
    await expect(rpc('savePage', { noteId: 'n1', payload: page('p1', 'b') })).rejects.toThrow(/full/i);
    fault.onWrite = null;
    expect(await strokeIds('n1', 'p1')).toEqual(['a']);
    await rpc('savePage', { noteId: 'n1', payload: page('p1', 'a', 'c') });
    expect(await strokeIds('n1', 'p1')).toEqual(['a', 'c']);
  });

  it('survives a kill or a full disk while a full save replaces a page snapshot', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]) });
    fault.onWrite = (name) => (name.endsWith('.qbin') ? 20 : undefined);
    await expect(rpc('saveNote', { note: note('n1', [page('p1', 'a', 'b')]) })).rejects.toThrow();
    fault.onWrite = null;
    expect(await strokeIds('n1', 'p1')).toEqual(['a', 'b']);
  });

  it('does not let an old WAL frame shadow a newer snapshot when the WAL delete is lost', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'old')]), dirtyPageIds: ['p1'] });
    fault.onRemove = () => {
      throw named('NoModificationAllowedError');
    };
    await rpc('saveNote', { note: note('n1', [page('p1', 'new')]) });
    fault.onRemove = null;
    expect(await strokeIds('n1', 'p1')).toEqual(['new']);
  });

  it('reports an unreadable page instead of presenting it as blank', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]) });
    fault.onOpen = (name) => {
      if (name === 'p1.qbin') throw named('NoModificationAllowedError');
    };
    await expect(rpc('loadNote', { noteId: 'n1' })).rejects.toThrow('NoModificationAllowedError');
    fault.onOpen = null;
    expect(await strokeIds('n1', 'p1')).toEqual(['a']);
  });
});

describe('storage worker: OPFS lock handoff', () => {
  it('waits for a tab that is still releasing its handles instead of failing init', async () => {
    await bootWorker();
    pool.installFailures = [named('NoModificationAllowedError'), named('InvalidStateError')];
    await expect(rpc('init')).resolves.toEqual({ backend: 'sqlite-opfs' });
  });

  it('fails init right away when OPFS is unavailable', async () => {
    await bootWorker();
    pool.installFailures = [named('SecurityError')];
    await expect(rpc('init')).rejects.toThrow('SecurityError');
  });

  it('retries the resume while the other tab still holds the lock', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]) });
    await rpc('pause');
    pool.resumeFailures = [named('NoModificationAllowedError')];
    await rpc('resume');
    expect(await strokeIds('n1', 'p1')).toEqual(['a']);
  });
});

describe('storage worker: saveNote', () => {
  it('persists a page that became empty in a full save', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a'), page('p2', 'b')]) });
    await rpc('saveNote', { note: note('n1', [page('p1'), page('p2', 'b')]) });
    expect(await strokeIds('n1', 'p1')).toEqual([]);
    expect(await strokeIds('n1', 'p2')).toEqual(['b']);
  });

  it('saves the remaining pages when one page fails, and still reports the failure', async () => {
    fault.onOpen = (name) => {
      if (name === 'p1.wal') throw named('UnknownError');
    };
    const doc = note('n1', [page('p1', 'a'), page('p2', 'b')]);
    await expect(rpc('saveNote', { note: doc, dirtyPageIds: ['p1', 'p2'] })).rejects.toThrow();
    fault.onOpen = null;
    expect(await strokeIds('n1', 'p2')).toEqual(['b']);
  });

  it('does not touch page files while paused for another tab', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]) });
    await rpc('pause');
    const stale = note('n1', [page('p1', 'stale')]);
    await expect(rpc('saveNote', { note: stale, dirtyPageIds: ['p1'] })).rejects.toThrow(/paused/);
    expect(quireDir('wal').files.has('p1.wal')).toBe(false);
    await rpc('resume');
    expect(await strokeIds('n1', 'p1')).toEqual(['a']);
  });

  it('saves ink even when the search index is broken', async () => {
    pool.db.exec('DROP TABLE notes_fts');
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]) });
    expect(await strokeIds('n1', 'p1')).toEqual(['a']);
  });
});

describe('storage worker: blob GC and permanent deletion', () => {
  const withImage = (pageId: string, blobKey: string): PagePayload => ({
    ...page(pageId, 'a'),
    images: [
      { id: 'i', pageId, blobKey, x: 0, y: 0, width: 1, height: 1, rotation: 0, crop: { x: 0, y: 0, w: 1, h: 1 } },
    ],
  });

  it('keeps a blob whose note has not been saved yet while another note is deleted', async () => {
    await rpc('saveBlob', { key: 'img_trash', data: new Uint8Array([9]) });
    await rpc('saveNote', { note: note('trash', [withImage('t1', 'img_trash')]) });
    await rpc('saveBlob', { key: 'img_new', data: new Uint8Array([1, 2, 3]) });
    await rpc('hardDeleteNote', { noteId: 'trash' });
    expect(await rpc('loadBlob', { key: 'img_new' })).toEqual(new Uint8Array([1, 2, 3]));
    expect(quireDir('blobs').files.has('img_trash')).toBe(false);
  });

  it('keeps page files that another note still uses', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]) });
    await rpc('saveNote', { note: note('copy', [page('p1', 'a')]) });
    await rpc('hardDeleteNote', { noteId: 'copy' });
    expect(await strokeIds('n1', 'p1')).toEqual(['a']);
  });

  it('deletes a note even when the search index is broken', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]) });
    pool.db.exec('DROP TABLE notes_fts');
    await rpc('hardDeleteNote', { noteId: 'n1' });
    expect(await rpc('loadNoteSummaries')).toEqual([]);
  });

  it('removes the thumbnails and WAL files of blank pages', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1')]), dirtyPageIds: ['p1'] });
    await rpc('saveThumbnail', { pageId: 'p1', data: new Uint8Array([1]) });
    await rpc('hardDeleteNote', { noteId: 'n1' });
    expect(quireDir('thumbs').files.size).toBe(0);
    expect(quireDir('wal').files.size).toBe(0);
  });
});

describe('storage worker: damaged data', () => {
  it('opens a note with one torn page and keeps the damaged bytes', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a'), page('p2', 'b')]) });
    const file = quireDir('pages').files.get('p1.qbin')!;
    file.bytes = file.bytes.slice(0, 20);
    expect(await strokeIds('n1', 'p2')).toEqual(['b']);
    expect(await strokeIds('n1', 'p1')).toEqual([]);
    expect(quireDir('pages').files.get('p1.corrupt')!.bytes.length).toBe(20);
  });

  it('still loads the library when the expired-note purge meets an unreadable page', async () => {
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]) });
    await rpc('saveNote', { note: { ...note('old', [page('p2', 'b')]), deletedAt: 1 } });
    const file = quireDir('pages').files.get('p1.qbin')!;
    file.bytes = file.bytes.slice(0, 20);
    const summaries = await rpc<Array<{ id: string }>>('loadNoteSummaries');
    expect(summaries.map((s) => s.id)).toEqual(['n1']);
  });
});

describe('storage worker: malformed notes', () => {
  it('rejects a note without a page list and stores nothing', async () => {
    const bad = { ...note('bad', []), pages: null };
    await expect(rpc('saveNote', { note: bad })).rejects.toThrow('Invalid note data');
    expect(await rpc('loadNoteSummaries')).toEqual([]);
  });

  it('fills in missing lists of an older note', async () => {
    const old = { ...note('n1', [page('p1', 'a')]), tags: undefined, audioSessions: null };
    await rpc('saveNote', { note: old });
    expect(await rpc('loadNote', { noteId: 'n1' })).toMatchObject({ tags: [], audioSessions: [] });
  });
});

describe('storage worker: blob streams', () => {
  it('keeps recording after one chunk write failed', async () => {
    await rpc('appendBlobChunk', { key: 'aud', data: new Uint8Array([1, 2]) });
    fault.onWrite = () => {
      throw named('InvalidStateError');
    };
    await expect(rpc('appendBlobChunk', { key: 'aud', data: new Uint8Array([3]) })).rejects.toThrow();
    fault.onWrite = null;
    expect(quireDir('blobs').files.get('aud')!.locked).toBe(false);
    await rpc('appendBlobChunk', { key: 'aud', data: new Uint8Array([4]) });
    await rpc('finalizeBlobStream', { key: 'aud' });
    expect(await rpc('loadBlob', { key: 'aud' })).toEqual(new Uint8Array([1, 2, 4]));
  });

  it('removes the partial file when a new blob does not fit on the disk', async () => {
    fault.onWrite = () => 2;
    await expect(rpc('saveBlob', { key: 'pdf', data: new Uint8Array(10) })).rejects.toThrow(/full/i);
    expect(quireDir('blobs').files.has('pdf')).toBe(false);
  });
});

describe('storage worker: invalidated database handles', () => {
  it('reopens the catalog after an I/O error and completes the save', async () => {
    const failOnce = (owner: { exec: (...a: unknown[]) => unknown }) => {
      const exec = owner.exec;
      owner.exec = () => {
        owner.exec = exec;
        throw Object.assign(new Error('disk I/O error'), { resultCode: 10 });
      };
    };
    failOnce(pool.db);
    await rpc('saveNote', { note: note('n1', [page('p1', 'a')]) });
    expect(pool.opened).toBe(2);
    expect(await strokeIds('n1', 'p1')).toEqual(['a']);
  });
});
