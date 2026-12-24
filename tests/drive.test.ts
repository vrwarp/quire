import { describe, expect, it, vi } from 'vitest';
import type { Folder, NoteDocument } from '../src/types';
import {
  DEFAULT_SETTINGS,
  createNewNote,
  normalizeLoadedSettings,
  noteToSummary,
  type BlobInfo,
} from '../src/engine/storage';
import {
  DriveAuthError,
  DriveClient,
  DriveHttpError,
  MULTIPART_LIMIT_BYTES,
  RESUMABLE_CHUNK_BYTES,
  buildConnectUrl,
  createTokenProvider,
  type DriveFile,
  type DriveUploadRequest,
} from '../src/engine/driveApi';
import {
  TOMBSTONES_META_KEY,
  compareHlc,
  contentHash,
  decodeHlc,
  encodeHlc,
  indexRemoteFiles,
  noteFileName,
  planBackup,
  planRestore,
  recordTombstone,
  runBackup,
  runRestore,
  serializeLibrary,
  sniffBlobType,
  type BackupStorage,
  type DriveStore,
} from '../src/engine/driveBackup';
import { AUTO_BACKUP_QUIET_MS, DriveSyncController, type DriveSyncDeps, type DriveSyncHost } from '../src/engine/driveSync';

/* ----------------------------------------------------------------------------
   Fakes
   -------------------------------------------------------------------------- */

/** In-memory stand-in for the user's Google Drive, honouring ids, updates, 404s and trash. */
class FakeDrive implements DriveStore {
  files = new Map<string, DriveFile & { data?: Uint8Array; trashed?: boolean }>();
  uploads: DriveUploadRequest[] = [];
  private seq = 0;
  failUploadFor: ((req: DriveUploadRequest) => Error | null) | null = null;

  private live() {
    return [...this.files.values()].filter((f) => !f.trashed);
  }

  async listAppFiles(): Promise<DriveFile[]> {
    return this.live().map(({ data: _data, trashed: _trashed, ...file }) => ({ ...file }));
  }

  async createFolder(name: string, parentId: string | null, appProperties: Record<string, string>) {
    const id = `folder-${++this.seq}`;
    const file: DriveFile = {
      id,
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: parentId ? [parentId] : undefined,
      appProperties,
    };
    this.files.set(id, file);
    return file;
  }

  async upload(req: DriveUploadRequest): Promise<DriveFile> {
    const failure = this.failUploadFor?.(req);
    if (failure) throw failure;
    this.uploads.push(req);
    const props: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.appProperties)) if (v !== null) props[k] = v;
    if (req.fileId) {
      const existing = this.files.get(req.fileId);
      if (!existing || existing.trashed) throw new DriveHttpError(404, 'notFound', 'File not found');
      existing.name = req.name;
      existing.size = req.data.byteLength;
      existing.data = req.data;
      existing.appProperties = props;
      return existing;
    }
    const id = `file-${++this.seq}`;
    const file = {
      id,
      name: req.name,
      mimeType: req.mimeType,
      size: req.data.byteLength,
      parents: req.parentId ? [req.parentId] : undefined,
      appProperties: props,
      data: req.data,
    };
    this.files.set(id, file);
    return file;
  }

  async download(fileId: string): Promise<Uint8Array> {
    const file = this.files.get(fileId);
    if (!file?.data) throw new DriveHttpError(404, 'notFound', 'File not found');
    return file.data;
  }

  async trash(fileId: string): Promise<void> {
    const file = this.files.get(fileId);
    if (!file) throw new DriveHttpError(404, 'notFound', 'File not found');
    file.trashed = true;
  }

  byKind(kind: string) {
    return this.live().filter((f) => f.appProperties?.qk === kind);
  }
}

class FakeStorage implements BackupStorage {
  notes = new Map<string, NoteDocument>();
  blobs = new Map<string, Uint8Array>();
  folders: Folder[] = [];
  meta = new Map<string, unknown>();

  async loadNoteSummaries() {
    return [...this.notes.values()].map(noteToSummary);
  }
  async loadNote(id: string) {
    return this.notes.get(id) ?? null;
  }
  async loadAllFolders() {
    return this.folders;
  }
  async saveFolder(folder: Folder) {
    this.folders.push(folder);
  }
  async listBlobs(): Promise<BlobInfo[]> {
    return [...this.blobs.entries()].map(([key, data]) => ({ key, size: data.byteLength }));
  }
  async loadBlob(key: string) {
    return this.blobs.get(key) ?? null;
  }
  async saveBlob(key: string, data: Uint8Array) {
    this.blobs.set(key, data);
  }
  async getMeta<T>(key: string) {
    return (this.meta.get(key) as T | undefined) ?? null;
  }
  async setMeta(key: string, value: unknown) {
    this.meta.set(key, value);
  }
}

/** Test "archive": the note as JSON. The real packer (a zip) is covered by the engine tests. */
const packNote = async (note: NoteDocument) => new TextEncoder().encode(JSON.stringify(note));

function makeImporter(storage: FakeStorage) {
  return async (bytes: Uint8Array) => {
    const note = JSON.parse(new TextDecoder().decode(bytes)) as NoteDocument;
    storage.notes.set(note.id, note);
    return { importedNotes: 1, conflictCopies: 0 };
  };
}

function makeNote(title: string, ts: number, deviceId = 'dev_a'): NoteDocument {
  return { ...createNewNote(DEFAULT_SETTINGS, null, title), hlc: { ts, counter: 0, deviceId } };
}

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

function seededLibrary() {
  const storage = new FakeStorage();
  const a = makeNote('Lecture 1', 1000);
  const b = makeNote('Lecture 2', 2000);
  storage.notes.set(a.id, a);
  storage.notes.set(b.id, b);
  storage.blobs.set('pdf_blob_1', PDF);
  storage.folders = [{ id: 'fld_1', name: 'Physics', parentId: null, color: '#fff', createdAt: 1 }];
  return { storage, a, b };
}

/* ----------------------------------------------------------------------------
   Versions and helpers
   -------------------------------------------------------------------------- */

describe('drive backup helpers', () => {
  it('round-trips and orders HLC versions', () => {
    const hlc = { ts: 1700000000000, counter: 3, deviceId: 'dev_ab.cd' };
    expect(decodeHlc(encodeHlc(hlc))).toEqual(hlc);
    expect(decodeHlc('garbage')).toBeNull();
    expect(decodeHlc(undefined)).toBeNull();
    expect(compareHlc({ ts: 2, counter: 0, deviceId: 'a' }, { ts: 1, counter: 9, deviceId: 'b' })).toBe(1);
    expect(compareHlc({ ts: 1, counter: 1, deviceId: 'a' }, { ts: 1, counter: 2, deviceId: 'a' })).toBe(-1);
    expect(compareHlc({ ts: 1, counter: 1, deviceId: 'a' }, { ts: 1, counter: 1, deviceId: 'a' })).toBe(0);
    // Device id breaks exact ties so two devices never both think they are newer.
    expect(compareHlc({ ts: 1, counter: 1, deviceId: 'a' }, { ts: 1, counter: 1, deviceId: 'b' })).toBe(-1);
  });

  it('builds safe, readable Drive file names', () => {
    expect(noteFileName('Physics / Week\t1', 'note_1')).toBe('Physics Week 1 [note_1].quire');
    expect(noteFileName('   ', 'note_2')).toBe('Untitled [note_2].quire');
    expect(noteFileName('x'.repeat(200), 'note_3').length).toBe(80 + ' [note_3].quire'.length);
  });

  it('sniffs attachment types so they open from Drive', () => {
    expect(sniffBlobType(PDF)).toEqual({ mimeType: 'application/pdf', ext: 'pdf' });
    expect(sniffBlobType(new Uint8Array([0x89, 0x50, 0x4e, 0x47])).ext).toBe('png');
    expect(sniffBlobType(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])).mimeType).toBe('audio/webm');
    expect(sniffBlobType(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70])).ext).toBe('m4a');
    expect(sniffBlobType(new Uint8Array([1, 2, 3])).ext).toBe('bin');
  });

  it('hashes the folder list independently of order', () => {
    const f1: Folder = { id: 'a', name: 'A', parentId: null, color: '#000', createdAt: 1 };
    const f2: Folder = { id: 'b', name: 'B', parentId: 'a', color: '#000', createdAt: 2 };
    expect(serializeLibrary([f1, f2]).hash).toBe(serializeLibrary([f2, f1]).hash);
    expect(serializeLibrary([f1]).hash).not.toBe(serializeLibrary([f1, f2]).hash);
    expect(contentHash('abc')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('adds Drive defaults when loading older settings', () => {
    const loaded = normalizeLoadedSettings({ backup: { lastBackupAt: 5, reminderIntervalDays: 30 } });
    expect(loaded.backup.drive).toEqual({ autoBackup: true, lastBackupAt: null, accountEmail: null });
    expect(loaded.backup.lastBackupAt).toBe(5);
    const kept = normalizeLoadedSettings({
      backup: { drive: { autoBackup: false, lastBackupAt: 9, accountEmail: 'a@b.c' } },
    });
    expect(kept.backup.drive).toEqual({ autoBackup: false, lastBackupAt: 9, accountEmail: 'a@b.c' });
    expect(normalizeLoadedSettings(null).backup.drive).not.toBe(DEFAULT_SETTINGS.backup.drive);
  });
});

/* ----------------------------------------------------------------------------
   Planning
   -------------------------------------------------------------------------- */

function remoteNote(id: string, hlc: string, extra: Record<string, string> = {}): DriveFile {
  return {
    id: `f-${id}-${hlc}`,
    name: `${id}.quire`,
    mimeType: 'application/zip',
    size: 10,
    appProperties: { quire: '1', qk: 'note', qid: id, qhlc: hlc, ...extra },
  };
}

function remoteBlob(key: string, size: number): DriveFile {
  return {
    id: `b-${key}-${size}`,
    name: key,
    mimeType: 'application/pdf',
    size,
    appProperties: { quire: '1', qk: 'blob', qid: key },
  };
}

describe('planBackup', () => {
  const base = { tombstones: [], libraryHash: 'h', now: 100 * 24 * 3600 * 1000 };

  it('uploads new and locally newer notes, and leaves notes that are newer in Drive', () => {
    const fresh = noteToSummary(makeNote('New', 10));
    const edited = noteToSummary(makeNote('Edited', 50));
    const same = noteToSummary(makeNote('Same', 30));
    const stale = noteToSummary(makeNote('Stale', 20));
    const remote = indexRemoteFiles([
      remoteNote(edited.id, '40.0.dev_a'),
      remoteNote(same.id, '30.0.dev_a'),
      remoteNote(stale.id, '99.0.dev_b'),
      remoteNote('note_elsewhere', '5.0.dev_b'),
    ]);
    const plan = planBackup({ ...base, notes: [fresh, edited, same, stale], blobs: [], remote });
    expect(plan.noteUploads.map((u) => u.note.id).sort()).toEqual([fresh.id, edited.id].sort());
    expect(plan.noteUploads.find((u) => u.note.id === edited.id)?.existing?.id).toBe(`f-${edited.id}-40.0.dev_a`);
    expect(plan.remoteNewer).toEqual([stale.id]);
    expect(plan.remoteOnly).toEqual(['note_elsewhere']);
    expect(plan.trash).toEqual([]);
    expect(plan.libraryChanged).toBe(true);
  });

  it('never deletes from Drive just because a note is missing locally', () => {
    const remote = indexRemoteFiles([remoteNote('n1', '5.0.dev_b'), remoteBlob('pdf_1', 8)]);
    const plan = planBackup({ ...base, notes: [], blobs: [], remote });
    expect(plan.trash).toEqual([]);
    expect(plan.remoteOnly).toEqual(['n1']);
  });

  it('trashes tombstoned notes and their unreferenced attachments only', () => {
    const remote = indexRemoteFiles([
      remoteNote('gone', '5.0.dev_a'),
      remoteBlob('pdf_gone', 8),
      remoteBlob('pdf_shared', 8),
      remoteBlob('pdf_other', 8),
    ]);
    const plan = planBackup({
      ...base,
      notes: [],
      blobs: [{ key: 'pdf_shared', size: 8 }],
      remote,
      tombstones: [{ noteId: 'gone', blobKeys: ['pdf_gone', 'pdf_shared'], at: 1 }],
    });
    expect(plan.trash.map((f) => f.appProperties?.qid).sort()).toEqual(['gone', 'pdf_gone']);
  });

  it('ignores a tombstone once the note exists locally again', () => {
    const back = noteToSummary(makeNote('Back', 50));
    const remote = indexRemoteFiles([remoteNote(back.id, '50.0.dev_a')]);
    const plan = planBackup({
      ...base,
      notes: [back],
      blobs: [],
      remote,
      tombstones: [{ noteId: back.id, blobKeys: [], at: 1 }],
    });
    expect(plan.trash).toEqual([]);
  });

  it('clears remote notes whose 30-day trash window has passed', () => {
    const day = 24 * 3600 * 1000;
    const remote = indexRemoteFiles([
      remoteNote('old', '5.0.dev_a', { qdel: String(base.now - 31 * day) }),
      remoteNote('recent', '6.0.dev_a', { qdel: String(base.now - 2 * day) }),
    ]);
    const plan = planBackup({ ...base, notes: [], blobs: [], remote });
    expect(plan.trash.map((f) => f.appProperties?.qid)).toEqual(['old']);
    expect(plan.remoteOnly).toEqual(['recent']);
  });

  it('uploads missing or resized attachments and skips ones still being recorded', () => {
    const remote = indexRemoteFiles([remoteBlob('pdf_same', 8), remoteBlob('audio_grew', 100)]);
    const plan = planBackup({
      ...base,
      notes: [],
      blobs: [
        { key: 'pdf_same', size: 8 },
        { key: 'audio_grew', size: 250 },
        { key: 'img_new', size: 5 },
        { key: 'audio_live', size: 40 },
        { key: 'empty', size: 0 },
      ],
      remote,
      skipBlobKeys: new Set(['audio_live']),
    });
    expect(plan.blobUploads.map((u) => u.blob.key).sort()).toEqual(['audio_grew', 'img_new']);
    expect(plan.blobUploads.find((u) => u.blob.key === 'audio_grew')?.existing?.id).toBe('b-audio_grew-100');
  });

  it('keeps the newest copy when two devices raced and trashes the duplicate', () => {
    const remote = indexRemoteFiles([
      remoteNote('n1', '5.0.dev_a'),
      remoteNote('n1', '9.0.dev_b'),
      remoteBlob('pdf_1', 4),
      remoteBlob('pdf_1', 8),
    ]);
    expect(remote.notes.get('n1')?.appProperties?.qhlc).toBe('9.0.dev_b');
    expect(remote.blobs.get('pdf_1')?.size).toBe(8);
    expect(remote.duplicates).toHaveLength(2);
    const plan = planBackup({ ...base, notes: [], blobs: [], remote });
    expect(plan.trash).toHaveLength(2);
  });
});

describe('planRestore', () => {
  it('pulls notes that are missing or changed elsewhere, and missing attachments', () => {
    const mine = noteToSummary(makeNote('Mine', 50, 'dev_a'));
    const ahead = noteToSummary(makeNote('Ahead', 80, 'dev_a'));
    const diverged = noteToSummary(makeNote('Diverged', 80, 'dev_a'));
    const remote = indexRemoteFiles([
      remoteNote(mine.id, '50.0.dev_a'), // identical
      remoteNote(ahead.id, '60.0.dev_a'), // our own older upload
      remoteNote(diverged.id, '60.0.dev_b'), // another device's edit
      remoteNote('only_remote', '5.0.dev_b'),
      remoteNote('deleted_here', '5.0.dev_a'),
      remoteBlob('pdf_have', 8),
      remoteBlob('pdf_need', 8),
    ]);
    const plan = planRestore({
      notes: [mine, ahead, diverged],
      blobs: [{ key: 'pdf_have', size: 8 }],
      remote,
      tombstones: [{ noteId: 'deleted_here', blobKeys: [], at: 1 }],
    });
    expect(plan.noteDownloads.map((f) => f.appProperties?.qid).sort()).toEqual(
      [diverged.id, 'only_remote'].sort()
    );
    expect(plan.blobDownloads.map((b) => b.key)).toEqual(['pdf_need']);
  });
});

/* ----------------------------------------------------------------------------
   Running backup and restore
   -------------------------------------------------------------------------- */

describe('runBackup / runRestore', () => {
  it('uploads the whole library once, then only what changes', async () => {
    const { storage, a } = seededLibrary();
    const drive = new FakeDrive();
    const progress: string[] = [];

    const first = await runBackup({ drive, storage, packNote, onProgress: (p) => progress.push(p.label) });
    expect(first).toMatchObject({ uploadedNotes: 2, uploadedBlobs: 1, trashed: 0, failures: [] });
    expect(drive.byKind('root')).toHaveLength(1);
    expect(drive.byKind('notes')).toHaveLength(1);
    expect(drive.byKind('blobs')).toHaveLength(1);
    expect(drive.byKind('library')).toHaveLength(1);
    const blob = drive.byKind('blob')[0];
    expect(blob.name).toBe('pdf_blob_1.pdf');
    expect(blob.mimeType).toBe('application/pdf');
    expect(blob.parents).toEqual([drive.byKind('blobs')[0].id]);
    expect(drive.byKind('note').map((f) => f.name).sort()).toEqual([
      `Lecture 1 [${a.id}].quire`,
      expect.stringMatching(/^Lecture 2 \[/),
    ]);
    // Attachments go up before the notes that refer to them.
    expect(drive.uploads[0].appProperties.qk).toBe('blob');
    expect(progress.at(-1)).toBe('Backup complete');

    drive.uploads = [];
    const second = await runBackup({ drive, storage, packNote });
    expect(second).toMatchObject({ uploadedNotes: 0, uploadedBlobs: 0, trashed: 0 });
    expect(drive.uploads).toHaveLength(0);

    // One more pen stroke on note A: its version ticks, and only that note is re-uploaded.
    storage.notes.set(a.id, { ...a, title: 'Lecture 1 (rev)', hlc: { ...a.hlc, ts: 5000 } });
    const third = await runBackup({ drive, storage, packNote });
    expect(third).toMatchObject({ uploadedNotes: 1, uploadedBlobs: 0 });
    expect(drive.uploads).toHaveLength(1);
    expect(drive.uploads[0].fileId).toBeTruthy();
    expect(drive.byKind('note')).toHaveLength(2);
    expect(drive.byKind('note').some((f) => f.name === `Lecture 1 (rev) [${a.id}].quire`)).toBe(true);
  });

  it('restores a full library onto an empty device', async () => {
    const { storage, a, b } = seededLibrary();
    const drive = new FakeDrive();
    await runBackup({ drive, storage, packNote });

    const fresh = new FakeStorage();
    const restored = await runRestore({ drive, storage: fresh, importArchive: makeImporter(fresh) });
    expect(restored).toMatchObject({ importedNotes: 2, downloadedBlobs: 1, importedFolders: 1, failures: [] });
    expect([...fresh.notes.keys()].sort()).toEqual([a.id, b.id].sort());
    expect(fresh.blobs.get('pdf_blob_1')).toEqual(PDF);
    expect(fresh.folders.map((f) => f.name)).toEqual(['Physics']);

    const again = await runRestore({ drive, storage: fresh, importArchive: makeImporter(fresh) });
    expect(again).toMatchObject({ importedNotes: 0, downloadedBlobs: 0, importedFolders: 0 });

    // An empty second device backing up must not remove or overwrite anything in Drive.
    const empty = new FakeStorage();
    const fromEmpty = await runBackup({ drive, storage: empty, packNote });
    expect(fromEmpty).toMatchObject({ uploadedNotes: 0, trashed: 0, remoteOnly: 2 });
    expect(drive.byKind('note')).toHaveLength(2);
  });

  it('does not overwrite a note that another device updated in Drive', async () => {
    const { storage, a } = seededLibrary();
    const drive = new FakeDrive();
    await runBackup({ drive, storage, packNote });
    const remoteFile = drive.byKind('note').find((f) => f.appProperties?.qid === a.id)!;
    remoteFile.appProperties = { ...remoteFile.appProperties, qhlc: '9000.0.dev_other' };
    drive.uploads = [];

    const result = await runBackup({ drive, storage, packNote });
    expect(result.remoteNewer).toBe(1);
    expect(drive.uploads).toHaveLength(0);
  });

  it('removes a permanently deleted note from Drive and clears its tombstone', async () => {
    const { storage, a } = seededLibrary();
    const drive = new FakeDrive();
    await runBackup({ drive, storage, packNote });

    await recordTombstone(storage, a.id, ['pdf_blob_1'], 123);
    storage.notes.delete(a.id);
    storage.blobs.delete('pdf_blob_1');

    const result = await runBackup({ drive, storage, packNote });
    expect(result.trashed).toBe(2);
    expect(drive.byKind('note')).toHaveLength(1);
    expect(drive.byKind('blob')).toHaveLength(0);
    expect(storage.meta.get(TOMBSTONES_META_KEY)).toEqual([]);

    // A fresh restore does not bring the deleted note back.
    const fresh = new FakeStorage();
    const restored = await runRestore({ drive, storage: fresh, importArchive: makeImporter(fresh) });
    expect(restored.importedNotes).toBe(1);
  });

  it('marks trashed notes and clears the marker when they are restored', async () => {
    const { storage, a } = seededLibrary();
    const drive = new FakeDrive();
    storage.notes.set(a.id, { ...a, deletedAt: 777 });
    await runBackup({ drive, storage, packNote });
    const file = () => drive.byKind('note').find((f) => f.appProperties?.qid === a.id)!;
    expect(file().appProperties?.qdel).toBe('777');

    storage.notes.set(a.id, { ...a, deletedAt: null, hlc: { ...a.hlc, ts: 9999 } });
    await runBackup({ drive, storage, packNote });
    expect(file().appProperties?.qdel).toBeUndefined();
  });

  it('recreates a file the user deleted in Drive', async () => {
    const { storage, a } = seededLibrary();
    const drive = new FakeDrive();
    await runBackup({ drive, storage, packNote });
    const stale = drive.byKind('note').find((f) => f.appProperties?.qid === a.id)!;

    // The listing still shows the file, but it is gone by the time the upload happens.
    const listed = await drive.listAppFiles();
    drive.files.delete(stale.id);
    drive.listAppFiles = async () => listed;
    storage.notes.set(a.id, { ...a, hlc: { ...a.hlc, ts: 7000 } });

    const result = await runBackup({ drive, storage, packNote });
    expect(result).toMatchObject({ uploadedNotes: 1, failures: [] });
    expect([...drive.files.values()].some((f) => f.appProperties?.qid === a.id)).toBe(true);
  });

  it('records per-item failures and carries on', async () => {
    const { storage } = seededLibrary();
    const drive = new FakeDrive();
    drive.failUploadFor = (req) =>
      req.appProperties.qk === 'blob' ? new DriveHttpError(400, 'badRequest', 'Bad attachment') : null;
    const result = await runBackup({ drive, storage, packNote });
    expect(result.uploadedNotes).toBe(2);
    expect(result.failures).toEqual([{ item: 'pdf_blob_1', message: 'Bad attachment' }]);
  });

  it('stops immediately when access is revoked or Drive is full', async () => {
    for (const fatal of [
      new DriveAuthError('reauth_required'),
      new DriveHttpError(403, 'storageQuotaExceeded', 'Quota exceeded'),
    ]) {
      const { storage } = seededLibrary();
      const drive = new FakeDrive();
      drive.failUploadFor = () => fatal;
      await expect(runBackup({ drive, storage, packNote })).rejects.toBe(fatal);
      expect(drive.uploads).toHaveLength(0);
    }
  });

  it('honours cancellation', async () => {
    const { storage } = seededLibrary();
    const controller = new AbortController();
    controller.abort();
    await expect(
      runBackup({ drive: new FakeDrive(), storage, packNote, signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

/* ----------------------------------------------------------------------------
   Token broker client and Drive REST client
   -------------------------------------------------------------------------- */

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

describe('token provider', () => {
  it('caches the token, shares concurrent refreshes and sends the CSRF header', async () => {
    let now = 0;
    const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      jsonResponse({ accessToken: `t${fetchMock.mock.calls.length}`, expiresIn: 3600 })
    );
    const getToken = createTokenProvider(fetchMock as unknown as typeof fetch, () => now);
    const [t1, t2] = await Promise.all([getToken(), getToken()]);
    expect(t1).toBe('t1');
    expect(t2).toBe('t1');
    expect(await getToken()).toBe('t1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/drive/token');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({ 'X-Quire-CSRF': '1' });

    now += 3600 * 1000;
    expect(await getToken()).toBe('t2');
    expect(await getToken(true)).toBe('t3');
  });

  it('maps broker 401s to auth errors', async () => {
    const reauth = createTokenProvider((async () =>
      jsonResponse({ error: 'reauth_required' }, 401)) as unknown as typeof fetch);
    await expect(reauth()).rejects.toMatchObject({ name: 'DriveAuthError', code: 'reauth_required' });
    const none = createTokenProvider((async () =>
      jsonResponse({ error: 'not_connected' }, 401)) as unknown as typeof fetch);
    await expect(none()).rejects.toMatchObject({ code: 'not_connected' });
    const broken = createTokenProvider((async () => jsonResponse({}, 502)) as unknown as typeof fetch);
    await expect(broken()).rejects.toBeInstanceOf(DriveHttpError);
  });

  it('builds the connect URL with an encoded return path', () => {
    expect(buildConnectUrl('/?a=1')).toBe('/api/auth/start?return=%2F%3Fa%3D1');
  });
});

describe('DriveClient', () => {
  type Call = { url: string; init: RequestInit };

  function makeClient(responder: (call: Call, index: number) => Response | Promise<Response>) {
    const calls: Call[] = [];
    const tokens: boolean[] = [];
    const client = new DriveClient({
      getToken: async (force = false) => {
        tokens.push(force);
        return force ? 'fresh-token' : 'token';
      },
      fetch: (async (url: unknown, init?: RequestInit) => {
        const call = { url: String(url), init: init ?? {} };
        calls.push(call);
        return responder(call, calls.length - 1);
      }) as unknown as typeof fetch,
      sleep: async () => {},
    });
    return { client, calls, tokens };
  }

  const auth = (call: Call) => (call.init.headers as Record<string, string>).Authorization;

  it('lists only Quire files and follows pagination', async () => {
    const { client, calls } = makeClient((_call, i) =>
      i === 0
        ? jsonResponse({ nextPageToken: 'p2', files: [{ id: '1', name: 'a', mimeType: 'x', size: '12' }] })
        : jsonResponse({ files: [{ id: '2', name: 'b', mimeType: 'x', appProperties: { qk: 'note' } }] })
    );
    const files = await client.listAppFiles();
    expect(files.map((f) => f.id)).toEqual(['1', '2']);
    expect(files[0].size).toBe(12);
    const first = new URL(calls[0].url);
    expect(first.searchParams.get('q')).toContain("key='quire'");
    expect(first.searchParams.get('q')).toContain('trashed = false');
    expect(new URL(calls[1].url).searchParams.get('pageToken')).toBe('p2');
    expect(auth(calls[0])).toBe('Bearer token');
  });

  it('refreshes the token once on 401 and retries', async () => {
    const { client, calls, tokens } = makeClient((_call, i) =>
      i === 0 ? jsonResponse({ error: { message: 'expired' } }, 401) : jsonResponse({ files: [] })
    );
    await client.listAppFiles();
    expect(calls).toHaveLength(2);
    expect(tokens).toContain(true);
  });

  it('retries rate limits and server errors, but not client errors', async () => {
    const flaky = makeClient((_call, i) =>
      i === 0
        ? jsonResponse({ error: { message: 'slow down', errors: [{ reason: 'userRateLimitExceeded' }] } }, 403)
        : i === 1
        ? jsonResponse({}, 503)
        : jsonResponse({ files: [] })
    );
    await flaky.client.listAppFiles();
    expect(flaky.calls).toHaveLength(3);

    const denied = makeClient(() =>
      jsonResponse({ error: { message: 'Quota', errors: [{ reason: 'storageQuotaExceeded' }] } }, 403)
    );
    await expect(denied.client.listAppFiles()).rejects.toMatchObject({
      status: 403,
      reason: 'storageQuotaExceeded',
    });
    expect(denied.calls).toHaveLength(1);
  });

  it('retries a dropped connection and gives up after the attempt limit', async () => {
    const down = makeClient(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(down.client.listAppFiles()).rejects.toBeInstanceOf(TypeError);
    expect(down.calls).toHaveLength(4);
  });

  it('creates small files with one multipart request and updates with PATCH', async () => {
    const { client, calls } = makeClient(() => jsonResponse({ id: 'new', name: 'n', mimeType: 'application/zip' }));
    const data = new Uint8Array([1, 2, 3]);
    await client.upload({
      name: 'Note [n1].quire',
      parentId: 'dir',
      mimeType: 'application/zip',
      appProperties: { qk: 'note', qdel: null },
      data,
    });
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].url).toContain('/upload/drive/v3/files?uploadType=multipart');
    const contentType = (calls[0].init.headers as Record<string, string>)['Content-Type'];
    expect(contentType).toMatch(/^multipart\/related; boundary=/);
    const text = await (calls[0].init.body as Blob).text();
    expect(text).toContain('"parents":["dir"]');
    expect(text).toContain('"qdel":null');

    await client.upload({ fileId: 'abc', name: 'x', parentId: 'dir', mimeType: 'application/zip', appProperties: {}, data });
    expect(calls[1].init.method).toBe('PATCH');
    expect(calls[1].url).toContain('/upload/drive/v3/files/abc?uploadType=multipart');
    // Parents cannot be changed through an update.
    expect(await (calls[1].init.body as Blob).text()).not.toContain('parents');
  });

  it('uploads large files in resumable chunks', async () => {
    const total = RESUMABLE_CHUNK_BYTES + 1024;
    expect(total).toBeGreaterThan(MULTIPART_LIMIT_BYTES);
    const { client, calls } = makeClient((call, i) => {
      if (i === 0) return new Response(null, { status: 200, headers: { Location: 'https://upload.example/session' } });
      const range = (call.init.headers as Record<string, string>)['Content-Range'];
      return range.endsWith(`${total - 1}/${total}`)
        ? jsonResponse({ id: 'big', name: 'audio', mimeType: 'audio/webm', size: String(total) })
        : new Response(null, { status: 308, headers: { Range: `bytes=0-${RESUMABLE_CHUNK_BYTES - 1}` } });
    });
    const file = await client.upload({
      name: 'audio.webm',
      parentId: 'dir',
      mimeType: 'audio/webm',
      appProperties: { qk: 'blob' },
      data: new Uint8Array(total),
    });
    expect(file.size).toBe(total);
    expect(calls).toHaveLength(3);
    const startHeaders = calls[0].init.headers as Record<string, string>;
    expect(calls[0].url).toContain('uploadType=resumable');
    expect(startHeaders['X-Upload-Content-Length']).toBe(String(total));
    expect((calls[1].init.headers as Record<string, string>)['Content-Range']).toBe(
      `bytes 0-${RESUMABLE_CHUNK_BYTES - 1}/${total}`
    );
    expect(calls[1].url).toBe('https://upload.example/session');
    expect((calls[2].init.headers as Record<string, string>)['Content-Range']).toBe(
      `bytes ${RESUMABLE_CHUNK_BYTES}-${total - 1}/${total}`
    );
  });

  it('falls back to the upload id when the session Location header is not readable', async () => {
    const { client, calls } = makeClient((_call, i) =>
      i === 0
        ? new Response(null, { status: 200, headers: { 'X-GUploader-UploadID': 'sess 1' } })
        : jsonResponse({ id: 'big', name: 'a', mimeType: 'x' })
    );
    await client.upload({
      name: 'a',
      mimeType: 'audio/webm',
      appProperties: {},
      data: new Uint8Array(MULTIPART_LIMIT_BYTES + 1),
    });
    expect(calls[1].url).toContain('upload_id=sess%201');
  });

  it('trashes instead of deleting, and reads the account email', async () => {
    const { client, calls } = makeClient((_call, i) =>
      i === 0 ? jsonResponse({ id: 'x' }) : jsonResponse({ user: { emailAddress: 'me@example.com' } })
    );
    await client.trash('x');
    expect(calls[0].init.method).toBe('PATCH');
    expect(calls[0].init.body).toBe('{"trashed":true}');
    expect(await client.accountEmail()).toBe('me@example.com');
  });
});

/* ----------------------------------------------------------------------------
   Scheduling controller
   -------------------------------------------------------------------------- */

function makeController(overrides: Partial<DriveSyncDeps> = {}, hostOverrides: Partial<DriveSyncHost> = {}) {
  const { storage } = seededLibrary();
  const drive = Object.assign(new FakeDrive(), { accountEmail: async () => 'me@example.com' });
  const timers: Array<{ id: number; fn: () => void; ms: number }> = [];
  let timerSeq = 0;
  const finished: number[] = [];
  const emails: Array<string | null> = [];
  const navigations: string[] = [];
  let online = true;
  const deps: DriveSyncDeps = {
    storage,
    drive,
    fetchStatus: async () => ({ connected: true }),
    disconnect: async () => {},
    packNote,
    importArchive: makeImporter(storage),
    navigate: (url) => navigations.push(url),
    isOnline: () => online,
    now: () => 42,
    setTimer: (fn, ms) => {
      const id = ++timerSeq;
      timers.push({ id, fn, ms });
      return id;
    },
    clearTimer: (id) => {
      const at = timers.findIndex((t) => t.id === id);
      if (at >= 0) timers.splice(at, 1);
    },
    ...overrides,
  };
  const host: DriveSyncHost = {
    isAutoBackupEnabled: () => true,
    canRun: () => true,
    getSkipBlobKeys: () => new Set(),
    flushPendingSaves: () => {},
    onBackupFinished: (_r, at) => finished.push(at),
    onAccountEmail: (email) => emails.push(email),
    ...hostOverrides,
  };
  const sync = new DriveSyncController(deps);
  sync.attach(host);
  return {
    sync,
    storage,
    drive,
    timers,
    finished,
    emails,
    navigations,
    setOnline: (v: boolean) => {
      online = v;
    },
  };
}

describe('DriveSyncController', () => {
  it('does nothing until connected, then backs up after a quiet period', async () => {
    const { sync, timers, drive, finished } = makeController();
    sync.notifyLocalChange();
    expect(timers).toHaveLength(0);

    expect(await sync.refreshConnection()).toBe('connected');
    sync.notifyLocalChange();
    sync.notifyLocalChange();
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(AUTO_BACKUP_QUIET_MS);
    expect(sync.getState().pendingChanges).toBe(true);

    timers.shift()!.fn();
    await vi.waitFor(() => expect(sync.getState().activity).toBe('idle'));
    await vi.waitFor(() => expect(finished).toEqual([42]));
    expect(drive.byKind('note')).toHaveLength(2);
    expect(sync.getState()).toMatchObject({ pendingChanges: false, lastError: null });
    expect(timers).toHaveLength(0);
  });

  it('respects the auto-backup switch but still allows a manual backup', async () => {
    const { sync, timers, drive } = makeController({}, { isAutoBackupEnabled: () => false });
    await sync.refreshConnection();
    sync.notifyLocalChange();
    expect(timers).toHaveLength(0);
    expect(sync.getState().pendingChanges).toBe(true);
    const result = await sync.backupNow();
    expect(result?.uploadedNotes).toBe(2);
    expect(drive.byKind('note')).toHaveLength(2);
  });

  it('finishes the OAuth round trip: records the account and backs up', async () => {
    const { sync, emails, drive } = makeController();
    await sync.completeConnect();
    await vi.waitFor(() => expect(drive.byKind('note')).toHaveLength(2));
    expect(emails).toEqual(['me@example.com']);
    expect(sync.getState().connection).toBe('connected');
  });

  it('stops and asks to reconnect when the grant is gone', async () => {
    const { sync, timers, finished } = makeController();
    await sync.refreshConnection();
    const drive = sync as unknown as { deps: DriveSyncDeps };
    drive.deps.drive.listAppFiles = async () => {
      throw new DriveAuthError('reauth_required');
    };
    expect(await sync.backupNow()).toBeNull();
    expect(sync.getState().connection).toBe('reauth');
    expect(sync.getState().lastError).toContain('Reconnect');
    expect(timers).toHaveLength(0);
    expect(finished).toHaveLength(0);
    // A later status check does not silently flip it back.
    expect(await sync.refreshConnection()).toBe('reauth');
  });

  it('keeps changes pending and schedules a retry after a network failure', async () => {
    const { sync, timers } = makeController();
    await sync.refreshConnection();
    (sync as unknown as { deps: DriveSyncDeps }).deps.drive.listAppFiles = async () => {
      throw new TypeError('Failed to fetch');
    };
    sync.notifyLocalChange();
    timers.shift()!.fn();
    await vi.waitFor(() => expect(sync.getState().lastError).toContain('No connection'));
    expect(sync.getState().pendingChanges).toBe(true);
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(60_000);
  });

  it('waits while offline or while another tab owns the database', async () => {
    const offline = makeController();
    await offline.sync.refreshConnection();
    offline.setOnline(false);
    offline.sync.notifyLocalChange();
    offline.timers.shift()!.fn();
    expect(offline.sync.getState().activity).toBe('idle');
    expect(offline.drive.uploads).toHaveLength(0);
    expect(offline.timers).toHaveLength(1);

    const paused = makeController({}, { canRun: () => false });
    await paused.sync.refreshConnection();
    expect(await paused.sync.backupNow()).toBeNull();
    expect(paused.drive.uploads).toHaveLength(0);
  });

  it('flushes immediately when the page is hidden with changes pending', async () => {
    const { sync, timers, drive } = makeController();
    await sync.refreshConnection();
    sync.flushSoon();
    expect(drive.uploads).toHaveLength(0);
    sync.notifyLocalChange();
    sync.flushSoon();
    expect(timers).toHaveLength(0);
    await vi.waitFor(() => expect(drive.byKind('note')).toHaveLength(2));
  });

  it('runs once more when edits arrive during a backup', async () => {
    const { sync, timers } = makeController();
    await sync.refreshConnection();
    const first = sync.backupNow();
    const second = sync.backupNow();
    expect(second).toBe(first);
    await first;
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(AUTO_BACKUP_QUIET_MS);
  });

  it('restores from Drive and reports what came back', async () => {
    const source = makeController();
    await source.sync.refreshConnection();
    await source.sync.backupNow();

    const fresh = new FakeStorage();
    const target = makeController({ storage: fresh, drive: source.drive as never, importArchive: makeImporter(fresh) });
    await target.sync.refreshConnection();
    const result = await target.sync.restoreNow();
    expect(result).toMatchObject({ importedNotes: 2, downloadedBlobs: 1, importedFolders: 1 });
    expect(fresh.notes.size).toBe(2);
    expect(target.sync.getState().activity).toBe('idle');
  });

  it('connects by navigating to the broker and disconnects cleanly', async () => {
    let disconnected = false;
    const { sync, navigations, emails } = makeController({
      disconnect: async () => {
        disconnected = true;
      },
    });
    sync.connect('/');
    expect(navigations).toEqual(['/api/auth/start?return=%2F']);
    await sync.refreshConnection();
    await sync.disconnect();
    expect(disconnected).toBe(true);
    expect(sync.getState().connection).toBe('disconnected');
    expect(emails).toEqual([null]);
  });
});
