import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { Folder, NoteDocument, NoteSummary, PagePayload, VectorStroke } from '../src/types';

/**
 * In-memory stand-in for the storage worker that, like the real one, keys page ink by `pageId`
 * alone and only rewrites non-empty pages on a full `saveNote`.
 */
const fake = vi.hoisted(() => ({
  notes: new Map<string, unknown>(),
  pages: new Map<string, unknown>(),
  blobs: new Map<string, Uint8Array>(),
  folders: new Map<string, unknown>(),
  unreadableNotes: new Set<string>(),
  unreadableBlobs: new Set<string>(),
  saveNoteCalls: [] as string[],
}));

vi.mock('../src/engine/storage', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/engine/storage')>();
  const quireStorage = {
    loadNoteSummaries: async () => structuredClone([...fake.notes.values()]) as NoteSummary[],
    loadNote: async (id: string): Promise<NoteDocument | null> => {
      if (fake.unreadableNotes.has(id)) throw new Error('Corrupt .qbin payload: too short');
      const summary = fake.notes.get(id) as NoteSummary | undefined;
      if (!summary) return null;
      const doc = { ...summary, strokesByPage: {}, textBoxesByPage: {}, imagesByPage: {} } as NoteDocument;
      for (const p of summary.pages) {
        const payload = fake.pages.get(p.pageId) as PagePayload | undefined;
        doc.strokesByPage[p.pageId] = payload?.strokes ?? [];
        doc.textBoxesByPage[p.pageId] = payload?.textBoxes ?? [];
        doc.imagesByPage[p.pageId] = payload?.images ?? [];
      }
      return structuredClone(doc);
    },
    loadAllNotes: async () => {
      const out: NoteDocument[] = [];
      for (const id of fake.notes.keys()) out.push((await quireStorage.loadNote(id))!);
      return out;
    },
    saveNoteMetadata: async (summary: NoteSummary) => {
      fake.notes.set(summary.id, structuredClone(original.noteToSummary(summary as NoteDocument)));
    },
    savePage: async (_noteId: string, payload: PagePayload) => {
      fake.pages.set(payload.pageId, structuredClone(payload));
    },
    saveNote: async (note: NoteDocument) => {
      fake.saveNoteCalls.push(note.id);
      await quireStorage.saveNoteMetadata(note);
      for (const p of note.pages) {
        const payload = {
          pageId: p.pageId,
          strokes: note.strokesByPage[p.pageId] ?? [],
          textBoxes: note.textBoxesByPage[p.pageId] ?? [],
          images: note.imagesByPage[p.pageId] ?? [],
        };
        if (payload.strokes.length || payload.textBoxes.length || payload.images.length) {
          await quireStorage.savePage(note.id, payload);
        }
      }
    },
    loadAllFolders: async () => structuredClone([...fake.folders.values()]) as Folder[],
    saveFolder: async (f: Folder) => void fake.folders.set(f.id, structuredClone(f)),
    loadSettings: async () => structuredClone(original.DEFAULT_SETTINGS),
    loadBlob: async (key: string) => {
      if (fake.unreadableBlobs.has(key)) throw new Error('I/O error');
      const b = fake.blobs.get(key);
      return b ? new Uint8Array(b) : null;
    },
    saveBlob: async (key: string, data: Uint8Array) => void fake.blobs.set(key, new Uint8Array(data)),
  };
  return { ...original, quireStorage };
});

import {
  exportFullLibraryBackup,
  exportNoteToQuireBundle,
  describeArchiveOmissions,
  importQuireArchive,
  shareOrDownloadFile,
  writeBytesToDirectoryHandle,
} from '../src/engine/exportEngine';
import { DEFAULT_SETTINGS, createNewNote, quireStorage } from '../src/engine/storage';

function stroke(id: string, pageId: string): VectorStroke {
  return {
    id,
    pageId,
    tool: 'pen',
    color: '#1a1a1a',
    width: 2,
    points: [
      { x: 10, y: 10, pressure: 0.5, altitude: 1, azimuth: 0, dtMs: 0 },
      { x: 20, y: 20, pressure: 0.5, altitude: 1, azimuth: 0, dtMs: 8 },
    ],
    bbox: { minX: 6, minY: 6, maxX: 24, maxY: 24 },
  };
}

function archive(manifest: unknown, blobs: Record<string, Uint8Array> = {}): Uint8Array {
  const files: Record<string, Uint8Array> = { 'manifest.json': strToU8(JSON.stringify(manifest)) };
  for (const [k, v] of Object.entries(blobs)) files[`blobs/${k}`] = v;
  return zipSync(files);
}

const strokeIds = async (noteId: string): Promise<string[]> =>
  Object.values((await quireStorage.loadNote(noteId))!.strokesByPage)
    .flat()
    .map((s) => s.id);

beforeEach(() => {
  fake.notes.clear();
  fake.pages.clear();
  fake.blobs.clear();
  fake.folders.clear();
  fake.unreadableNotes.clear();
  fake.unreadableBlobs.clear();
  fake.saveNoteCalls.length = 0;
});

describe('.quire import never destroys local ink', () => {
  it('keeps local ink when a divergent archive produces a conflict copy', async () => {
    const local = createNewNote(DEFAULT_SETTINGS, null, 'Physics');
    const pid = local.pages[0].pageId;
    const remote = structuredClone(local);
    local.strokesByPage[pid] = [stroke('local-ink', pid)];
    remote.strokesByPage[pid] = [stroke('remote-ink', pid)];
    remote.hlc = { ...remote.hlc, ts: remote.hlc.ts + 5, deviceId: 'other' };
    await quireStorage.saveNote(local);

    const res = await importQuireArchive(archive({ kind: 'quire-note', note: remote }));

    expect(res.conflictCopies).toHaveLength(1);
    expect(await strokeIds(local.id)).toEqual(['local-ink']);
    expect(await strokeIds(res.conflictCopies[0].id)).toEqual(['remote-ink']);
  });

  it('gives an imported note fresh page ids when they belong to another local note', async () => {
    const local = createNewNote(DEFAULT_SETTINGS, null, 'Original');
    const pid = local.pages[0].pageId;
    local.strokesByPage[pid] = [stroke('local-ink', pid)];
    await quireStorage.saveNote(local);
    const copy = { ...structuredClone(local), id: 'note_copy' };
    copy.strokesByPage[pid] = [stroke('copy-ink', pid)];

    await importQuireArchive(archive({ kind: 'quire-note', note: copy }));

    expect(await strokeIds(local.id)).toEqual(['local-ink']);
    expect(await strokeIds('note_copy')).toEqual(['copy-ink']);
  });

  it('does not write the local snapshot back when the local version wins', async () => {
    const local = createNewNote(DEFAULT_SETTINGS, null, 'Mine');
    await quireStorage.saveNote(local);
    fake.saveNoteCalls.length = 0;
    const older = structuredClone(local);
    older.hlc.ts -= 1000;
    await importQuireArchive(archive({ kind: 'quire-note', note: older }));
    expect(fake.saveNoteCalls).toEqual([]);
  });

  it('keeps local ink that a newer archived version lacks and files that version as a copy', async () => {
    const local = createNewNote(DEFAULT_SETTINGS, null, 'Mine');
    const pid = local.pages[0].pageId;
    const newer = structuredClone(local);
    newer.hlc.ts += 1000;
    local.strokesByPage[pid] = [stroke('erased-later', pid)];
    await quireStorage.saveNote(local);
    const res = await importQuireArchive(archive({ kind: 'quire-note', note: newer }));
    expect(await strokeIds(local.id)).toEqual(['erased-later']);
    expect(await strokeIds(res.conflictCopies[0].id)).toEqual([]);
  });

  it('never replaces a longer local recording with the shorter archived one', async () => {
    fake.blobs.set('audio_1', new Uint8Array(10).fill(9));
    fake.blobs.set('pdf_partial', new Uint8Array(2));
    const note = createNewNote(DEFAULT_SETTINGS, null, 'Lecture');
    await importQuireArchive(
      archive({ kind: 'quire-note', note }, { audio_1: new Uint8Array(4), pdf_partial: new Uint8Array(6).fill(1) })
    );
    expect(fake.blobs.get('audio_1')).toEqual(new Uint8Array(10).fill(9));
    expect(fake.blobs.get('pdf_partial')).toEqual(new Uint8Array(6).fill(1));
  });

  it('restarts trash retention so an old backup cannot purge a live note on import', async () => {
    const local = createNewNote(DEFAULT_SETTINGS, null, 'Live here');
    await quireStorage.saveNote(local);
    const trashed = structuredClone(local);
    trashed.hlc.ts += 1000;
    trashed.deletedAt = Date.now() - 45 * 24 * 60 * 60 * 1000;
    const before = Date.now();
    await importQuireArchive(archive({ kind: 'quire-library-backup', notes: [trashed] }));
    expect((await quireStorage.loadNote(local.id))!.deletedAt).toBeGreaterThanOrEqual(before);
  });

  it('takes a trashed note out of the trash when its own archive is opened', async () => {
    const note = createNewNote(DEFAULT_SETTINGS, null, 'Oops');
    const pid = note.pages[0].pageId;
    note.strokesByPage[pid] = [stroke('ink', pid)];
    const exported = archive({ kind: 'quire-note', note });
    await quireStorage.saveNote({ ...note, deletedAt: Date.now(), hlc: { ...note.hlc, ts: note.hlc.ts + 5 } });
    const res = await importQuireArchive(exported);
    expect(res.importedNotes[0].deletedAt).toBeNull();
    expect((await quireStorage.loadNote(note.id))!.deletedAt).toBeNull();
    expect(await strokeIds(note.id)).toEqual(['ink']);
  });

  it('restores a copy when the local version of the note is unreadable', async () => {
    const damaged = createNewNote(DEFAULT_SETTINGS, null, 'Damaged');
    const other = createNewNote(DEFAULT_SETTINGS, null, 'Other');
    const pid = damaged.pages[0].pageId;
    damaged.strokesByPage[pid] = [stroke('ink', pid)];
    await quireStorage.saveNote(damaged);
    fake.unreadableNotes.add(damaged.id);
    const res = await importQuireArchive(archive({ kind: 'quire-library-backup', notes: [damaged, other] }));
    expect(res.importedNotes.map((n) => n.title)).toEqual(['Damaged — Restored Copy', 'Other']);
    expect(await strokeIds(res.importedNotes[0].id)).toEqual(['ink']);
  });

  it('keeps a page added offline here when a newer version from another device is imported', async () => {
    const local = createNewNote(DEFAULT_SETTINGS, null, 'Shared');
    const remote = structuredClone(local);
    remote.title = 'Renamed';
    remote.hlc = { ts: local.hlc.ts + 5000, counter: 0, deviceId: 'other' };
    local.pages.push({ ...local.pages[0], pageId: 'pg_offline' });
    local.strokesByPage.pg_offline = [stroke('offline-ink', 'pg_offline')];
    await quireStorage.saveNote(local);

    const res = await importQuireArchive(archive({ kind: 'quire-note', note: remote }));
    expect(await strokeIds(local.id)).toEqual(['offline-ink']);
    expect(res.conflictCopies).toHaveLength(1);
    expect(res.conflictCopies[0].title).toContain('Renamed');
  });
});

describe('.quire import of damaged archives', () => {
  it('writes nothing when the manifest holds no usable note', async () => {
    const blobs = { a: new Uint8Array([1]) };
    const folder = { id: 'f', name: 'F' };
    for (const manifest of [null, [], { kind: 'quire-note', note: { id: 5 }, folders: [folder] }]) {
      await expect(importQuireArchive(archive(manifest, blobs))).rejects.toThrow(/Invalid .quire archive/);
    }
    expect(fake.blobs.size + fake.folders.size + fake.notes.size).toBe(0);
  });

  it('imports good notes past a broken one and repairs missing or mistyped fields', async () => {
    const good = createNewNote(DEFAULT_SETTINGS, null, 'Good');
    const sparse = {
      id: 'note_sparse',
      tags: null,
      pages: [{ pageId: 'pg_s', source: { kind: 'template', theme: 'neon' } }],
      strokesByPage: { pg_s: [{ id: 's1', points: [{ x: 1, y: 2 }] }, null, { id: 's2' }] },
      audioSessions: 'nope',
    };
    const res = await importQuireArchive(
      archive({ kind: 'quire-library-backup', notes: [{ id: 'broken' }, sparse, good], folders: [{ id: 'f' }] })
    );
    expect(res.importedNotes.map((n) => n.id)).toEqual(['note_sparse', good.id]);
    const saved = (await quireStorage.loadNote('note_sparse'))!;
    expect(saved.tags).toEqual([]);
    expect(saved.audioSessions).toEqual([]);
    expect(saved.pages[0].source).toEqual({ kind: 'template', template: 'blank', theme: 'light' });
    expect(saved.strokesByPage.pg_s.map((s) => s.id)).toEqual(['s1']);
    expect(saved.strokesByPage.pg_s[0].bbox.minX).toBe(-3);
    expect(res.importedFolders[0].parentId).toBeNull();
  });
});

describe('ExportWorker archive round-trip', () => {
  it('restores a blob whose bytes contain ZIP signatures', async () => {
    const { streamZipFiles, unzipArchive } = await import('../src/workers/export.worker');
    // Incompressible payload (stored verbatim by deflate) with an embedded zip, e.g. a PDF attachment
    const pdf = new Uint8Array(200_000);
    for (let i = 0, x = 7; i < pdf.length; i++) {
      x = (Math.imul(x, 1103515245) + 12345) | 0;
      pdf[i] = x >> 16;
    }
    for (let k = 0; k < pdf.length; k += 5000) pdf.set([0x50, 0x4b, 0x07, 0x08], k);
    const packed = await streamZipFiles([
      { path: 'manifest.json', data: strToU8('{}') },
      { path: 'blobs/a.pdf', data: pdf },
    ]);
    const out = unzipArchive(packed);
    expect(Object.keys(out)).toEqual(['manifest.json', 'blobs/a.pdf']);
    expect(out['blobs/a.pdf'].every((b, i) => b === pdf[i])).toBe(true);
  });

  it('rejects truncated, unsafe and oversized archives with a readable error', async () => {
    const { unzipArchive } = await import('../src/workers/export.worker');
    const good = zipSync({ 'manifest.json': strToU8('{}'), 'blobs/a': new Uint8Array(500).fill(3) });
    expect(() => unzipArchive(good.subarray(0, good.length - 30))).toThrow(/damaged or incomplete/);
    expect(() => unzipArchive(new Uint8Array(0))).toThrow(/damaged or incomplete/);
    expect(() => unzipArchive(zipSync({ '../evil': strToU8('x') }))).toThrow(/Unsafe archive entry/);
  });
});

describe('ExportWorker failure', () => {
  it('rejects the pending export when the worker dies and starts a new worker next time', async () => {
    const workers: Array<{ onerror?: (ev: { message: string }) => void; terminate: () => void }> = [];
    class DeadWorker {
      onerror?: (ev: { message: string }) => void;
      terminate = vi.fn();
      constructor() {
        workers.push(this);
      }
      postMessage(): void {
        setTimeout(() => this.onerror?.({ message: 'Failed to load script' }), 0);
      }
    }
    vi.stubGlobal('Worker', DeadWorker);
    try {
      const note = createNewNote(DEFAULT_SETTINGS, null, 'N');
      await expect(exportNoteToQuireBundle(note)).rejects.toThrow(/Export worker failed/);
      await expect(exportNoteToQuireBundle(note)).rejects.toThrow(/Export worker failed/);
      expect(workers).toHaveLength(2);
      expect(workers[0].terminate).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Full-library backup', () => {
  it('still backs up notes when the settings row is corrupt', async () => {
    await quireStorage.saveNote(createNewNote(DEFAULT_SETTINGS, null, 'Good'));
    const spy = vi.spyOn(quireStorage, 'loadSettings').mockRejectedValue(new Error('Unexpected end of JSON input'));
    try {
      const manifest = JSON.parse(strFromU8(unzipSync(await exportFullLibraryBackup())['manifest.json']));
      expect(manifest.notes).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('still backs up healthy notes when one note or attachment is unreadable', async () => {
    const good = createNewNote(DEFAULT_SETTINGS, null, 'Good');
    const pid = good.pages[0].pageId;
    const image = { id: 'i', pageId: pid, x: 0, y: 0, width: 1, height: 1, rotation: 0, crop: { x: 0, y: 0, w: 1, h: 1 } };
    good.imagesByPage[pid] = [
      { ...image, blobKey: 'gone' },
      { ...image, id: 'j', blobKey: 'kept' },
    ];
    const corrupt = createNewNote(DEFAULT_SETTINGS, null, 'Corrupt');
    await quireStorage.saveNote(good);
    await quireStorage.saveNote(corrupt);
    fake.unreadableNotes.add(corrupt.id);
    fake.unreadableBlobs.add('gone');
    fake.blobs.set('kept', new Uint8Array([1, 2]));

    const entries = unzipSync(await exportFullLibraryBackup());
    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    expect(manifest.notes.map((n: NoteDocument) => n.title)).toEqual(['Good']);
    expect(entries['blobs/kept']).toEqual(new Uint8Array([1, 2]));
    expect(describeArchiveOmissions()).toBe(
      '1 unreadable note(s): Corrupt; and some PDFs, images or recordings in: Good'
    );

    fake.unreadableNotes.add(good.id);
    await expect(exportFullLibraryBackup()).rejects.toThrow(/Corrupt .qbin/);
  });
});

describe('shareOrDownloadFile', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const shareRejecting = (name: string): void => {
    const share = async (): Promise<void> => {
      throw Object.assign(new Error(name), { name });
    };
    vi.stubGlobal('navigator', { share, canShare: () => true });
  };

  it('reports a dismissed share sheet as cancelled, not as a saved file', async () => {
    shareRejecting('AbortError');
    expect(await shareOrDownloadFile(new Uint8Array(1), 'a.quire', 'application/zip', true)).toBe('cancelled');
  });

  it('downloads when sharing is not allowed and keeps the URL alive for the iOS download prompt', async () => {
    vi.useFakeTimers();
    shareRejecting('NotAllowedError');
    const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: revoke }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    expect(await shareOrDownloadFile(new Uint8Array(1), 'a.quire', 'application/zip', true)).toBe('downloaded');
    vi.advanceTimersByTime(30_000);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(revoke).toHaveBeenCalledWith('blob:x');
  });
});

describe('writeBytesToDirectoryHandle', () => {
  it('aborts the writable and reports the error when the disk is full', async () => {
    const writable = {
      write: vi.fn().mockRejectedValue(new Error('QuotaExceeded')),
      close: vi.fn(),
      abort: vi.fn().mockResolvedValue(undefined),
    };
    const dir = { getFileHandle: async () => ({ createWritable: async () => writable }) };
    await expect(
      writeBytesToDirectoryHandle(dir as unknown as FileSystemDirectoryHandle, 'b.quire', new Uint8Array(1))
    ).rejects.toThrow('QuotaExceeded');
    expect(writable.abort).toHaveBeenCalled();
  });
});

describe('.quire import and attachments', () => {
  it('writes archive attachments after the catalog load that can garbage-collect them', async () => {
    // The real loadNoteSummaries purges expired trash and then deletes unreferenced blobs
    const summaries = quireStorage.loadNoteSummaries;
    const spy = vi.spyOn(quireStorage, 'loadNoteSummaries').mockImplementation(async () => {
      fake.blobs.clear();
      return summaries();
    });
    const note = createNewNote(DEFAULT_SETTINGS);
    await importQuireArchive(
      archive({ kind: 'quire-note', note }, { 'audio-gc': new Uint8Array([1, 2, 3]) })
    );
    spy.mockRestore();
    expect(fake.blobs.get('audio-gc')).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('overwrites a local attachment that can no longer be read', async () => {
    fake.unreadableBlobs.add('audio-bad');
    await importQuireArchive(
      archive({ kind: 'quire-note', note: createNewNote(DEFAULT_SETTINGS) }, { 'audio-bad': new Uint8Array([7]) })
    );
    expect(fake.blobs.get('audio-bad')).toEqual(new Uint8Array([7]));
  });
});

describe('PNG export of a PDF page', () => {
  afterEach(() => vi.restoreAllMocks());

  const exportPdfPage = async (blobKey: string) => {
    const { createNewNote, DEFAULT_SETTINGS } = await import('../src/engine/storage');
    const { pdfEngine } = await import('../src/engine/pdfEngine');
    const { exportPageToPng } = await import('../src/engine/exportEngine');
    const ctx = new Proxy({}, { get: () => () => undefined, set: () => true });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => cb(new Blob(['png'])));
    vi.spyOn(pdfEngine, 'renderPageTile').mockResolvedValue(null);
    const note = createNewNote(DEFAULT_SETTINGS, null, 'Slides');
    note.pages[0].source = { kind: 'pdf', blobKey, pdfPageNumber: 1, rotation: 0, fileName: 's.pdf' };
    return exportPageToPng(note, 0, true);
  };

  it('fails instead of exporting a blank background when the renderer fails', async () => {
    fake.blobs.set('pdf_present', new Uint8Array([1]));
    await expect(exportPdfPage('pdf_present')).rejects.toThrow('could not be drawn');
  });

  it('still exports the ink when the PDF itself is gone', async () => {
    await expect(exportPdfPage('pdf_missing')).resolves.toBeInstanceOf(Blob);
  });
});
