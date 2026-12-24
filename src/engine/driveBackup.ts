import type { Folder, HLC, NoteDocument, NoteSummary } from '../types';
import { DriveAuthError, DriveHttpError, type DriveFile, type DriveUploadRequest } from './driveApi';
import type { BlobInfo } from './storage';

/**
 * Incremental Google Drive backup and restore (the logic; scheduling lives in `driveSync.ts`).
 *
 * Layout in the user's Drive, all created by Quire under the `drive.file` scope:
 *
 *   Quire Backup/
 *     library.json                 folder tree
 *     Notes/<Title> [<id>].quire   one archive per note: ink, text and page layout, no attachments
 *     Attachments/<blobKey>.<ext>  PDFs, images and audio, uploaded once each
 *
 * Every file carries `appProperties` (`qk` kind, `qid` id, `qhlc` version), so one listing call
 * tells us what Drive has and each run uploads only what changed. Nothing here keeps local
 * sync state: the plan is recomputed from the local library and that listing every time.
 *
 * Safety rules:
 *  - A note that is newer in Drive (edited on another device) is never overwritten; it is
 *    reported so the user can run Restore, which merges with conflict copies.
 *  - Absence is not deletion. A note missing locally is only removed from Drive when this
 *    device recorded a tombstone for it, or its own 30-day trash window has passed.
 *  - Removal means the Drive trash, which Google keeps for 30 days.
 */

export const ROOT_FOLDER_NAME = 'Quire Backup';
export const NOTES_FOLDER_NAME = 'Notes';
export const BLOBS_FOLDER_NAME = 'Attachments';
export const LIBRARY_FILE_NAME = 'library.json';
export const TOMBSTONES_META_KEY = 'drive_tombstones';

const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TOMBSTONES = 500;

type RemoteKind = 'root' | 'notes' | 'blobs' | 'library' | 'note' | 'blob';

/** The subset of `DriveClient` the backup engine needs (faked in tests). */
export interface DriveStore {
  listAppFiles(): Promise<DriveFile[]>;
  createFolder(name: string, parentId: string | null, appProperties: Record<string, string>): Promise<DriveFile>;
  upload(req: DriveUploadRequest): Promise<DriveFile>;
  download(fileId: string): Promise<Uint8Array>;
  trash(fileId: string): Promise<void>;
}

/** The subset of `quireStorage` the backup engine needs. */
export interface BackupStorage {
  loadNoteSummaries(): Promise<NoteSummary[]>;
  loadNote(noteId: string): Promise<NoteDocument | null>;
  loadAllFolders(): Promise<Folder[]>;
  saveFolder(folder: Folder): Promise<void>;
  listBlobs(): Promise<BlobInfo[]>;
  loadBlob(key: string): Promise<Uint8Array | null>;
  saveBlob(key: string, data: Uint8Array): Promise<void>;
  getMeta<T>(key: string): Promise<T | null>;
  setMeta(key: string, value: unknown): Promise<void>;
}

/** Remembers a permanently deleted note so its Drive copy is removed, not restored. */
export interface DriveTombstone {
  noteId: string;
  blobKeys: string[];
  at: number;
}

export interface RemoteIndex {
  rootId: string | null;
  notesDirId: string | null;
  blobsDirId: string | null;
  library: DriveFile | null;
  notes: Map<string, DriveFile>;
  blobs: Map<string, DriveFile>;
  /** Extra copies of a note or attachment (two devices raced); safe to trash. */
  duplicates: DriveFile[];
}

export interface BackupProgress {
  done: number;
  total: number;
  label: string;
}

export interface BackupFailure {
  item: string;
  message: string;
}

export interface BackupResult {
  uploadedNotes: number;
  uploadedBlobs: number;
  uploadedBytes: number;
  trashed: number;
  /** Notes edited more recently on another device; left untouched in Drive. */
  remoteNewer: number;
  /** Notes that exist in Drive but not on this device. */
  remoteOnly: number;
  failures: BackupFailure[];
}

export interface RestoreResult {
  importedNotes: number;
  conflictCopies: number;
  downloadedBlobs: number;
  importedFolders: number;
  failures: BackupFailure[];
}

/* ----------------------------------------------------------------------------
   Versions, names and hashing
   -------------------------------------------------------------------------- */

export function encodeHlc(hlc: HLC): string {
  return `${hlc.ts}.${hlc.counter}.${hlc.deviceId}`;
}

export function decodeHlc(value: string | undefined): HLC | null {
  if (!value) return null;
  const first = value.indexOf('.');
  const second = value.indexOf('.', first + 1);
  if (first < 0 || second < 0) return null;
  const ts = Number(value.slice(0, first));
  const counter = Number(value.slice(first + 1, second));
  if (!Number.isFinite(ts) || !Number.isFinite(counter)) return null;
  return { ts, counter, deviceId: value.slice(second + 1) };
}

/** Total order over versions: wall clock, then counter, then device id as a stable tiebreak. */
export function compareHlc(a: HLC, b: HLC): number {
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  if (a.deviceId === b.deviceId) return 0;
  return a.deviceId < b.deviceId ? -1 : 1;
}

export function noteFileName(title: string, noteId: string): string {
  const clean = Array.from(title, (ch) =>
    ch < ' ' || ch === '\u007f' || ch === '/' || ch === '\\' ? ' ' : ch
  )
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${clean || 'Untitled'} [${noteId}].quire`;
}

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.byteLength < offset + signature.length) return false;
  return signature.every((b, i) => bytes[offset + i] === b);
}

/** Gives attachments a real type and extension so they open directly from Google Drive. */
export function sniffBlobType(bytes: Uint8Array): { mimeType: string; ext: string } {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) return { mimeType: 'application/pdf', ext: 'pdf' };
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return { mimeType: 'image/png', ext: 'png' };
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return { mimeType: 'image/gif', ext: 'gif' };
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return { mimeType: 'audio/webm', ext: 'webm' };
  if (startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) return { mimeType: 'audio/mp4', ext: 'm4a' };
  if (startsWith(bytes, [0x4f, 0x67, 0x67, 0x53])) return { mimeType: 'audio/ogg', ext: 'ogg' };
  return { mimeType: 'application/octet-stream', ext: 'bin' };
}

/** Small non-cryptographic content hash (two FNV-1a passes), used to skip unchanged uploads. */
export function contentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export function serializeLibrary(folders: Folder[]): { json: string; hash: string } {
  const sorted = [...folders].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const stable = JSON.stringify(sorted);
  const json = JSON.stringify({ formatVersion: 1, kind: 'quire-drive-library', folders: sorted }, null, 2);
  return { json, hash: contentHash(stable) };
}

/* ----------------------------------------------------------------------------
   Remote index
   -------------------------------------------------------------------------- */

function kindOf(file: DriveFile): RemoteKind | null {
  const kind = file.appProperties?.qk;
  return kind === 'root' ||
    kind === 'notes' ||
    kind === 'blobs' ||
    kind === 'library' ||
    kind === 'note' ||
    kind === 'blob'
    ? kind
    : null;
}

export function indexRemoteFiles(files: DriveFile[]): RemoteIndex {
  const index: RemoteIndex = {
    rootId: null,
    notesDirId: null,
    blobsDirId: null,
    library: null,
    notes: new Map(),
    blobs: new Map(),
    duplicates: [],
  };
  // Sorting by id makes every device pick the same folder if two were ever created in a race.
  for (const file of [...files].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const kind = kindOf(file);
    if (kind === 'root') index.rootId ??= file.id;
    else if (kind === 'notes') index.notesDirId ??= file.id;
    else if (kind === 'blobs') index.blobsDirId ??= file.id;
    else if (kind === 'library') index.library ??= file;
    else if (kind === 'note' || kind === 'blob') {
      const id = file.appProperties?.qid;
      if (!id) continue;
      const map = kind === 'note' ? index.notes : index.blobs;
      const existing = map.get(id);
      if (!existing) {
        map.set(id, file);
        continue;
      }
      const keepNew =
        kind === 'note'
          ? compareHlc(
              decodeHlc(file.appProperties?.qhlc) ?? { ts: 0, counter: 0, deviceId: '' },
              decodeHlc(existing.appProperties?.qhlc) ?? { ts: 0, counter: 0, deviceId: '' }
            ) > 0
          : (file.size ?? 0) > (existing.size ?? 0);
      if (keepNew) {
        map.set(id, file);
        index.duplicates.push(existing);
      } else {
        index.duplicates.push(file);
      }
    }
  }
  return index;
}

/* ----------------------------------------------------------------------------
   Planning (pure)
   -------------------------------------------------------------------------- */

export interface BackupPlan {
  noteUploads: Array<{ note: NoteSummary; existing: DriveFile | null }>;
  blobUploads: Array<{ blob: BlobInfo; existing: DriveFile | null }>;
  trash: DriveFile[];
  remoteNewer: string[];
  remoteOnly: string[];
  libraryChanged: boolean;
}

export interface BackupPlanInput {
  notes: NoteSummary[];
  blobs: BlobInfo[];
  remote: RemoteIndex;
  tombstones: DriveTombstone[];
  libraryHash: string;
  /** Blobs still being written (an audio recording in progress). */
  skipBlobKeys?: ReadonlySet<string>;
  now: number;
}

export function planBackup(input: BackupPlanInput): BackupPlan {
  const { notes, blobs, remote, now } = input;
  const localNoteIds = new Set(notes.map((n) => n.id));
  const localBlobKeys = new Set(blobs.map((b) => b.key));
  // A note that came back (re-imported) is no longer deleted.
  const tombstones = input.tombstones.filter((t) => !localNoteIds.has(t.noteId));
  const tombstonedNotes = new Set(tombstones.map((t) => t.noteId));
  const tombstonedBlobs = new Set(tombstones.flatMap((t) => t.blobKeys));

  const plan: BackupPlan = {
    noteUploads: [],
    blobUploads: [],
    trash: [...remote.duplicates],
    remoteNewer: [],
    remoteOnly: [],
    libraryChanged: remote.library?.appProperties?.qhash !== input.libraryHash,
  };

  for (const note of notes) {
    const existing = remote.notes.get(note.id) ?? null;
    const remoteHlc = decodeHlc(existing?.appProperties?.qhlc);
    if (!existing || !remoteHlc) {
      plan.noteUploads.push({ note, existing });
      continue;
    }
    const order = compareHlc(note.hlc, remoteHlc);
    if (order > 0) plan.noteUploads.push({ note, existing });
    else if (order < 0) plan.remoteNewer.push(note.id);
  }

  for (const [noteId, file] of remote.notes) {
    if (localNoteIds.has(noteId)) continue;
    const deletedAt = Number(file.appProperties?.qdel ?? 0);
    if (tombstonedNotes.has(noteId) || (deletedAt > 0 && now - deletedAt > TRASH_RETENTION_MS)) {
      plan.trash.push(file);
    } else {
      plan.remoteOnly.push(noteId);
    }
  }

  for (const blob of blobs) {
    if (blob.size <= 0 || input.skipBlobKeys?.has(blob.key)) continue;
    const existing = remote.blobs.get(blob.key) ?? null;
    if (!existing || existing.size !== blob.size) plan.blobUploads.push({ blob, existing });
  }

  for (const [key, file] of remote.blobs) {
    if (tombstonedBlobs.has(key) && !localBlobKeys.has(key)) plan.trash.push(file);
  }

  return plan;
}

export interface RestorePlan {
  noteDownloads: DriveFile[];
  blobDownloads: Array<{ key: string; file: DriveFile }>;
  library: DriveFile | null;
}

export function planRestore(input: {
  notes: NoteSummary[];
  blobs: BlobInfo[];
  remote: RemoteIndex;
  tombstones: DriveTombstone[];
}): RestorePlan {
  const localNotes = new Map(input.notes.map((n) => [n.id, n]));
  const localBlobs = new Map(input.blobs.map((b) => [b.key, b.size]));
  const tombstoned = new Set(
    input.tombstones.filter((t) => !localNotes.has(t.noteId)).map((t) => t.noteId)
  );

  const noteDownloads: DriveFile[] = [];
  for (const [noteId, file] of input.remote.notes) {
    if (tombstoned.has(noteId)) continue;
    const local = localNotes.get(noteId);
    const remoteHlc = decodeHlc(file.appProperties?.qhlc);
    if (!local || !remoteHlc) {
      noteDownloads.push(file);
      continue;
    }
    const order = compareHlc(remoteHlc, local.hlc);
    // Identical, or an older upload from this same device: nothing to merge.
    if (order === 0 || (order < 0 && remoteHlc.deviceId === local.hlc.deviceId)) continue;
    noteDownloads.push(file);
  }

  const blobDownloads: Array<{ key: string; file: DriveFile }> = [];
  for (const [key, file] of input.remote.blobs) {
    if ((localBlobs.get(key) ?? 0) <= 0) blobDownloads.push({ key, file });
  }

  return { noteDownloads, blobDownloads, library: input.remote.library };
}

/* ----------------------------------------------------------------------------
   Tombstones
   -------------------------------------------------------------------------- */

export async function loadTombstones(storage: Pick<BackupStorage, 'getMeta'>): Promise<DriveTombstone[]> {
  const stored = await storage.getMeta<DriveTombstone[]>(TOMBSTONES_META_KEY);
  return Array.isArray(stored) ? stored.filter((t) => t && typeof t.noteId === 'string') : [];
}

export async function recordTombstone(
  storage: Pick<BackupStorage, 'getMeta' | 'setMeta'>,
  noteId: string,
  blobKeys: string[],
  now = Date.now()
): Promise<void> {
  const existing = (await loadTombstones(storage)).filter((t) => t.noteId !== noteId);
  existing.push({ noteId, blobKeys, at: now });
  await storage.setMeta(TOMBSTONES_META_KEY, existing.slice(-MAX_TOMBSTONES));
}

/* ----------------------------------------------------------------------------
   Execution
   -------------------------------------------------------------------------- */

export interface BackupRunOptions {
  drive: DriveStore;
  storage: BackupStorage;
  /** Packs a note into a `.quire` archive without its attachments. */
  packNote: (note: NoteDocument) => Promise<Uint8Array>;
  skipBlobKeys?: ReadonlySet<string>;
  onProgress?: (progress: BackupProgress) => void;
  signal?: AbortSignal;
  now?: () => number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Backup cancelled');
    err.name = 'AbortError';
    throw err;
  }
}

/** Errors that affect every remaining item, so the run stops instead of failing one by one. */
function isFatal(err: unknown): boolean {
  if (err instanceof DriveAuthError) return true;
  if ((err as Error)?.name === 'AbortError') return true;
  return err instanceof DriveHttpError && err.reason === 'storageQuotaExceeded';
}

function isNotFound(err: unknown): boolean {
  return err instanceof DriveHttpError && err.status === 404;
}

/** Overwrites `fileId` if it still exists; otherwise (deleted in Drive meanwhile) creates anew. */
async function uploadOrRecreate(drive: DriveStore, req: DriveUploadRequest): Promise<DriveFile> {
  if (!req.fileId) return drive.upload(req);
  try {
    return await drive.upload(req);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    return drive.upload({ ...req, fileId: undefined });
  }
}

async function ensureFolders(drive: DriveStore, remote: RemoteIndex): Promise<void> {
  remote.rootId ??= (await drive.createFolder(ROOT_FOLDER_NAME, null, { quire: '1', qk: 'root' })).id;
  remote.notesDirId ??= (
    await drive.createFolder(NOTES_FOLDER_NAME, remote.rootId, { quire: '1', qk: 'notes' })
  ).id;
  remote.blobsDirId ??= (
    await drive.createFolder(BLOBS_FOLDER_NAME, remote.rootId, { quire: '1', qk: 'blobs' })
  ).id;
}

export async function runBackup(options: BackupRunOptions): Promise<BackupResult> {
  const { drive, storage, signal } = options;
  const now = options.now ?? Date.now;
  const result: BackupResult = {
    uploadedNotes: 0,
    uploadedBlobs: 0,
    uploadedBytes: 0,
    trashed: 0,
    remoteNewer: 0,
    remoteOnly: 0,
    failures: [],
  };

  const [notes, blobs, folders, tombstones, remoteFiles] = await Promise.all([
    storage.loadNoteSummaries(),
    storage.listBlobs(),
    storage.loadAllFolders(),
    loadTombstones(storage),
    drive.listAppFiles(),
  ]);
  throwIfAborted(signal);

  const remote = indexRemoteFiles(remoteFiles);
  const library = serializeLibrary(folders);
  const plan = planBackup({
    notes,
    blobs,
    remote,
    tombstones,
    libraryHash: library.hash,
    skipBlobKeys: options.skipBlobKeys,
    now: now(),
  });
  result.remoteNewer = plan.remoteNewer.length;
  result.remoteOnly = plan.remoteOnly.length;

  const total =
    plan.blobUploads.length + plan.noteUploads.length + plan.trash.length + (plan.libraryChanged ? 1 : 0);
  let done = 0;
  const step = (label: string) => options.onProgress?.({ done: done++, total, label });
  const attempt = async (item: string, work: () => Promise<void>) => {
    throwIfAborted(signal);
    try {
      await work();
    } catch (err) {
      if (isFatal(err)) throw err;
      result.failures.push({ item, message: (err as Error)?.message ?? String(err) });
    }
  };

  if (total > 0) await ensureFolders(drive, remote);

  // Attachments first, so a note in Drive never points at one that is not there yet.
  for (const { blob, existing } of plan.blobUploads) {
    step('Uploading attachments…');
    await attempt(blob.key, async () => {
      const data = await storage.loadBlob(blob.key);
      if (!data || data.byteLength === 0) return;
      const type = sniffBlobType(data);
      await uploadOrRecreate(drive, {
        fileId: existing?.id,
        name: `${blob.key}.${type.ext}`,
        parentId: remote.blobsDirId!,
        mimeType: type.mimeType,
        appProperties: { quire: '1', qk: 'blob', qid: blob.key },
        data,
      });
      result.uploadedBlobs++;
      result.uploadedBytes += data.byteLength;
    });
  }

  for (const { note, existing } of plan.noteUploads) {
    step('Uploading notes…');
    await attempt(note.title || note.id, async () => {
      // Re-read at upload time: the note may have changed (or gone) since the plan was made.
      const full = await storage.loadNote(note.id);
      if (!full) return;
      const data = await options.packNote(full);
      const appProperties: Record<string, string | null> = {
        quire: '1',
        qk: 'note',
        qid: full.id,
        qhlc: encodeHlc(full.hlc),
        // `null` clears the marker when a note comes back out of the trash.
        qdel: full.deletedAt ? String(full.deletedAt) : null,
      };
      await uploadOrRecreate(drive, {
        fileId: existing?.id,
        name: noteFileName(full.title, full.id),
        parentId: remote.notesDirId!,
        mimeType: 'application/zip',
        appProperties,
        data,
      });
      result.uploadedNotes++;
      result.uploadedBytes += data.byteLength;
    });
  }

  if (plan.libraryChanged) {
    step('Saving folder list…');
    await attempt(LIBRARY_FILE_NAME, async () => {
      await uploadOrRecreate(drive, {
        fileId: remote.library?.id,
        name: LIBRARY_FILE_NAME,
        parentId: remote.rootId!,
        mimeType: 'application/json',
        appProperties: { quire: '1', qk: 'library', qhash: library.hash },
        data: new TextEncoder().encode(library.json),
      });
    });
  }

  const trashedNoteIds = new Set<string>();
  for (const file of plan.trash) {
    step('Removing deleted notes…');
    await attempt(file.name, async () => {
      try {
        await drive.trash(file.id);
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      result.trashed++;
      if (file.appProperties?.qk === 'note' && file.appProperties.qid) {
        trashedNoteIds.add(file.appProperties.qid);
      }
    });
  }

  // A tombstone has done its job once its note is gone from Drive.
  const remaining = tombstones.filter(
    (t) => remote.notes.has(t.noteId) && !trashedNoteIds.has(t.noteId)
  );
  if (remaining.length !== tombstones.length) {
    await storage.setMeta(TOMBSTONES_META_KEY, remaining);
  }

  options.onProgress?.({ done: total, total, label: 'Backup complete' });
  return result;
}

export interface RestoreRunOptions {
  drive: DriveStore;
  storage: BackupStorage;
  /** Merges a downloaded `.quire` archive into the library (HLC conflict-safe). */
  importArchive: (bytes: Uint8Array) => Promise<{ importedNotes: number; conflictCopies: number }>;
  onProgress?: (progress: BackupProgress) => void;
  signal?: AbortSignal;
}

export async function runRestore(options: RestoreRunOptions): Promise<RestoreResult> {
  const { drive, storage, signal } = options;
  const result: RestoreResult = {
    importedNotes: 0,
    conflictCopies: 0,
    downloadedBlobs: 0,
    importedFolders: 0,
    failures: [],
  };

  const [notes, blobs, folders, tombstones, remoteFiles] = await Promise.all([
    storage.loadNoteSummaries(),
    storage.listBlobs(),
    storage.loadAllFolders(),
    loadTombstones(storage),
    drive.listAppFiles(),
  ]);
  throwIfAborted(signal);

  const plan = planRestore({ notes, blobs, remote: indexRemoteFiles(remoteFiles), tombstones });
  const total = plan.blobDownloads.length + plan.noteDownloads.length + (plan.library ? 1 : 0);
  let done = 0;
  const step = (label: string) => options.onProgress?.({ done: done++, total, label });
  const attempt = async (item: string, work: () => Promise<void>) => {
    throwIfAborted(signal);
    try {
      await work();
    } catch (err) {
      if (isFatal(err)) throw err;
      result.failures.push({ item, message: (err as Error)?.message ?? String(err) });
    }
  };

  if (plan.library) {
    step('Restoring folders…');
    await attempt(LIBRARY_FILE_NAME, async () => {
      const text = new TextDecoder().decode(await drive.download(plan.library!.id));
      const parsed = JSON.parse(text) as { folders?: Folder[] };
      const known = new Set(folders.map((f) => f.id));
      for (const folder of parsed.folders ?? []) {
        if (!folder || typeof folder.id !== 'string' || known.has(folder.id)) continue;
        await storage.saveFolder(folder);
        result.importedFolders++;
      }
    });
  }

  // Attachments before notes, so restored pages find their PDF or audio straight away.
  for (const { key, file } of plan.blobDownloads) {
    step('Downloading attachments…');
    await attempt(file.name, async () => {
      await storage.saveBlob(key, await drive.download(file.id));
      result.downloadedBlobs++;
    });
  }

  for (const file of plan.noteDownloads) {
    step('Restoring notes…');
    await attempt(file.name, async () => {
      const summary = await options.importArchive(await drive.download(file.id));
      result.importedNotes += summary.importedNotes;
      result.conflictCopies += summary.conflictCopies;
    });
  }

  options.onProgress?.({ done: total, total, label: 'Restore complete' });
  return result;
}
