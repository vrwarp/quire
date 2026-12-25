/// <reference lib="webworker" />
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import sqliteWasmUrl from '@sqlite.org/sqlite-wasm/sqlite3.wasm?url';
import type {
  AppSettings,
  AudioSession,
  Folder,
  NoteDocument,
  NoteSummary,
  PageDescriptor,
  PagePayload,
} from '../types';
import { decodeLatestWalFrame, decodePageQbin, encodePageQbin, encodeWalFrame } from '../engine/qbin';

/**
 * Dedicated StorageSyncWorker (TDD §7.1):
 * - SQLite 3.54 WASM with `opfs-sahpool` VFS (zero COOP/COEP headers required on GitHub Pages)
 *   + FTS5 full-text search across titles, folder paths, tags, and typed text boxes.
 * - Synchronous OPFS `FileSystemSyncAccessHandle` for:
 *   • `pages/{pageId}.qbin` compact binary vector stroke snapshots
 *   • `wal/{pageId}.wal` append-only checksummed stroke WAL (<0.4ms flush)
 *   • `blobs/{key}` immutable PDFs, images, and O(1) 10-second appended audio chunks
 *   • `thumbs/{pageId}` cached WebP/PNG page thumbnails
 * - Deterministic reference-counted blob GC + `pauseVfs()`/`unpauseVfs()` for multi-tab handoff.
 */

type SyncHandle = {
  getSize: () => number;
  read: (buf: ArrayBufferView, opts?: { at?: number }) => number;
  write: (buf: ArrayBufferView, opts?: { at?: number }) => number;
  truncate: (newSize: number) => void;
  flush: () => void;
  close: () => void;
};

type FileHandleWithSync = FileSystemFileHandle & {
  createSyncAccessHandle: () => Promise<SyncHandle>;
};

export interface StorageRpcRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface StorageRpcResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let sahPool: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any = null;
let paused = false;
// note_id -> notes_fts rowid. `note_id` is UNINDEXED in FTS5, so filtering on it scans every
// indexed note. Built on first use; dropped with the connection since another tab may write.
let ftsRowids: Map<string, number> | null = null;

const SQLITE_ERROR = 1; // e.g. no such table
const SQLITE_IOERR = 10;
const SQLITE_CORRUPT = 11;

let quireRootDir: FileSystemDirectoryHandle | null = null;
let pagesDir: FileSystemDirectoryHandle | null = null;
let walDir: FileSystemDirectoryHandle | null = null;
let blobsDir: FileSystemDirectoryHandle | null = null;
let thumbsDir: FileSystemDirectoryHandle | null = null;

// Open SyncAccessHandles for active streaming audio appends (closed cleanly on pause/finalize)
const openAudioHandles = new Map<string, { handle: SyncHandle; offset: number }>();

// Blobs written or read since launch. A blob is stored before the note that references it is saved,
// and undo can bring back an image that no saved note references: GC must leave these alone.
const sessionBlobKeys = new Set<string>();

async function ensureOpfsDirs(): Promise<void> {
  if (quireRootDir && pagesDir && walDir && blobsDir && thumbsDir) return;
  const root = await navigator.storage.getDirectory();
  const quireRoot = await root.getDirectoryHandle('quire-v2', { create: true });
  quireRootDir = quireRoot;
  [pagesDir, walDir, blobsDir, thumbsDir] = await Promise.all(
    ['pages', 'wal', 'blobs', 'thumbs'].map((name) =>
      quireRoot.getDirectoryHandle(name, { create: true })
    )
  );
}

function sanitizeFileKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180);
}

async function writeOpfsSync(
  dir: FileSystemDirectoryHandle,
  fileName: string,
  bytes: Uint8Array
): Promise<void> {
  const fh = (await dir.getFileHandle(sanitizeFileKey(fileName), {
    create: true,
  })) as FileHandleWithSync;
  const sah = await fh.createSyncAccessHandle();
  try {
    // Overwrite in place and trim afterwards: truncating first would destroy the previous content
    // when the write then fails (disk full) or the app is killed.
    writeFully(sah, bytes, 0);
    sah.truncate(bytes.byteLength);
    sah.flush();
  } finally {
    sah.close();
  }
}

async function appendOpfsSync(
  dir: FileSystemDirectoryHandle,
  fileName: string,
  bytes: Uint8Array
): Promise<number> {
  const fh = (await dir.getFileHandle(sanitizeFileKey(fileName), {
    create: true,
  })) as FileHandleWithSync;
  const sah = await fh.createSyncAccessHandle();
  try {
    // A kill mid-append leaves a torn frame at the tail. The replay scan stops there, so anything
    // appended after it would be unreadable: resume at the exact offset the scan can still reach.
    const size = findWalAppendOffset(sah);
    if (size < sah.getSize()) sah.truncate(size);
    try {
      writeFully(sah, bytes, size);
      sah.flush();
    } catch (err) {
      try {
        sah.truncate(size);
      } catch {
        // The next append re-validates the tail
      }
      throw err;
    }
    return size + bytes.byteLength;
  } finally {
    sah.close();
  }
}

/** `write()` may store fewer bytes than asked when the disk fills up: treat that as a failure. */
function writeFully(sah: SyncHandle, bytes: Uint8Array, at: number): void {
  const written = sah.write(bytes, { at });
  if (typeof written === 'number' && written < bytes.byteLength) {
    throw new Error(`Storage full: wrote ${written} of ${bytes.byteLength} bytes`);
  }
}

/** Walks the `[len][checksum][payload]` records exactly like `decodeLatestWalFrame` does. */
function findWalAppendOffset(sah: SyncHandle): number {
  const total = sah.getSize();
  const header = new Uint8Array(8);
  const view = new DataView(header.buffer);
  let offset = 0;
  while (offset + 8 <= total) {
    if (sah.read(header, { at: offset }) < 8) break;
    const len = view.getUint32(0, true);
    if (len === 0 || offset + 8 + len > total) break;
    offset += 8 + len;
  }
  return offset;
}

async function readOpfsSync(
  dir: FileSystemDirectoryHandle,
  fileName: string,
  strict = false,
  /** Given the first 12 bytes and the file size, how many bytes to read (default: all). */
  readLength?: (prefix: Uint8Array, size: number) => number
): Promise<Uint8Array | null> {
  try {
    const fh = (await dir.getFileHandle(sanitizeFileKey(fileName))) as FileHandleWithSync;
    const sah = await fh.createSyncAccessHandle();
    try {
      let size = sah.getSize();
      if (size === 0) return new Uint8Array(0);
      if (readLength) {
        const prefix = new Uint8Array(12);
        sah.read(prefix, { at: 0 });
        size = readLength(prefix, size);
      }
      const buf = new Uint8Array(size);
      sah.read(buf, { at: 0 });
      return buf;
    } finally {
      sah.close();
    }
  } catch (err) {
    // Only a missing file means "no data": a locked or failing file must not pass for an empty one
    if (strict && (err as { name?: string } | null)?.name !== 'NotFoundError') throw err;
    return null;
  }
}

// OPFS lookups are IPC round trips, so serial per-page work is mostly waiting
const OPFS_CONCURRENCY = 8;

/**
 * Runs `fn` over `items` with bounded concurrency. Callers must pass items touching distinct
 * files (sync access handles are exclusive). Never settles while a handle may still be open:
 * after a failure no new item starts, running ones finish, then the first error is rethrown.
 */
async function forEachConcurrent<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const lane = async () => {
    while (!failed && next < items.length) {
      try {
        await fn(items[next++]);
      } catch (err) {
        if (!failed) firstError = err;
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(OPFS_CONCURRENCY, items.length) }, lane));
  if (failed) throw firstError;
}

async function deleteOpfsFile(dir: FileSystemDirectoryHandle, fileName: string): Promise<void> {
  try {
    await dir.removeEntry(sanitizeFileKey(fileName));
  } catch {
    // Already removed
  }
}

function initSchema(): void {
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_id TEXT,
      color TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      deleted_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      folder_id TEXT,
      tags_json TEXT NOT NULL,
      is_favorite INTEGER NOT NULL DEFAULT 0,
      scroll_direction TEXT NOT NULL DEFAULT 'vertical',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      pages_json TEXT NOT NULL,
      audio_sessions_json TEXT NOT NULL,
      hlc_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS page_index (
      page_id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL,
      plain_text TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_page_index_note ON page_index(note_id);

    CREATE TABLE IF NOT EXISTS blob_refs (
      blob_key TEXT PRIMARY KEY,
      ref_count INTEGER NOT NULL DEFAULT 0,
      byte_size INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      note_id UNINDEXED,
      title,
      folder_name,
      tags,
      body_text
    );
  `);
}

function openCatalogDb(): void {
  if (db) return;
  ftsRowids = null; // another tab, or the rollback of a hot journal, may have changed the index
  db = new sahPool.OpfsSAHPoolDb('/catalog.sqlite');
  try {
    initSchema();
  } catch (err) {
    // Never keep a half-initialized connection: it would also block pauseVfs()
    const broken = db;
    db = null;
    broken.close();
    throw err;
  }
}

const LOCK_RETRY_MS = 150;
const LOCK_RETRY_TIMEOUT_MS = 6000;

/**
 * Another tab may still be flushing before it yields, and WebKit releases the handles of a reloaded
 * page only once its old worker is gone. Failing right away would strand this tab on an empty
 * IndexedDB fallback library, so wait for the lock (every other error fails immediately).
 */
async function retryWhileLocked<T>(acquire: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_RETRY_TIMEOUT_MS;
  for (;;) {
    try {
      return await acquire();
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      const locked = name === 'NoModificationAllowedError' || name === 'InvalidStateError';
      if (!locked || Date.now() >= deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}

function closeAllStreamingHandles(): void {
  for (const key of openAudioHandles.keys()) {
    try {
      closeStreamingHandle(key);
    } catch {
      // Every appended chunk was flushed already
    }
  }
}

/** Always releases the exclusive lock, even when the final flush fails. */
function closeStreamingHandle(key: string): void {
  const entry = openAudioHandles.get(key);
  if (!entry) return;
  openAudioHandles.delete(key);
  try {
    entry.handle.flush();
  } finally {
    entry.handle.close();
  }
}

function inTransaction(fn: () => void): void {
  // Not db.transaction(): after an I/O error SQLite has already rolled back, and the failing
  // ROLLBACK would replace the error code that runRpc needs to reopen the catalog.
  try {
    db.exec('BEGIN');
    fn();
    db.exec('COMMIT');
  } catch (err) {
    ftsRowids = null; // Rolled back: the map may hold rowids that no longer exist
    try {
      db.exec('ROLLBACK');
    } catch {
      // Rolled back already
    }
    throw err;
  }
}

function getFtsRowids(): Map<string, number> {
  if (!ftsRowids) {
    ftsRowids = new Map();
    const rows: Array<{ rowid: number; note_id: string }> = db.selectObjects(
      'SELECT rowid, note_id FROM notes_fts'
    );
    for (const r of rows) ftsRowids.set(r.note_id, r.rowid);
  }
  return ftsRowids;
}

function deleteNoteFts(noteId: string): void {
  const rowids = getFtsRowids();
  const rowid = rowids.get(noteId);
  if (rowid === undefined) return;
  db.exec({ sql: 'DELETE FROM notes_fts WHERE rowid = ?', bind: [rowid] });
  rowids.delete(noteId);
}

/** The search index is derived data: damage to it must never fail the save of a note. */
function rebuildNoteFts(noteId: string): void {
  try {
    writeNoteFts(noteId);
  } catch (err) {
    ftsRowids = null;
    console.warn(`Search index update failed for note ${noteId}`, err);
  }
}

/**
 * For use inside a transaction: a passing error (disk full, I/O) rolls everything back so that a
 * retry re-indexes, but a missing or corrupt index must not block a rename or a delete forever.
 */
function reindexNote(noteId: string): void {
  try {
    writeNoteFts(noteId);
  } catch (err) {
    const code = ((err ?? {}) as { resultCode?: number }).resultCode ?? 0;
    if ((code & 0xff) !== SQLITE_ERROR && (code & 0xff) !== SQLITE_CORRUPT) throw err;
    ftsRowids = null;
    console.warn(`Search index is damaged: note ${noteId} not re-indexed`, err);
  }
}

function writeNoteFts(noteId: string): void {
  const row = db.selectObject(
    `SELECT n.title, n.tags_json, n.folder_id, f.name AS folder_name
     FROM notes n
     LEFT JOIN folders f ON f.id = n.folder_id
     WHERE n.id = ?`,
    [noteId]
  );
  if (!row) {
    deleteNoteFts(noteId);
    return;
  }

  const textRows: Array<{ plain_text: string }> = db.selectObjects(
    'SELECT plain_text FROM page_index WHERE note_id = ?',
    [noteId]
  );
  const bodyText = textRows
    .map((r) => r.plain_text)
    .filter(Boolean)
    .join('\n');
  let tagsStr = '';
  try {
    tagsStr = (JSON.parse(row.tags_json) as string[]).join(' ');
  } catch {
    tagsStr = '';
  }

  const title = row.title ?? '';
  const folderName = row.folder_name ?? '';
  const rowid = getFtsRowids().get(noteId);
  if (rowid !== undefined) {
    // Ink-only autosaves leave the indexed text unchanged: skip the FTS write (and its fsync)
    const current = db.selectObject(
      'SELECT title, folder_name, tags, body_text FROM notes_fts WHERE rowid = ?',
      [rowid]
    );
    if (
      current &&
      current.title === title &&
      current.folder_name === folderName &&
      current.tags === tagsStr &&
      current.body_text === bodyText
    ) {
      return;
    }
    deleteNoteFts(noteId);
  }
  db.exec({
    sql: 'INSERT INTO notes_fts(note_id, title, folder_name, tags, body_text) VALUES (?, ?, ?, ?, ?)',
    bind: [noteId, title, folderName, tagsStr, bodyText],
  });
  getFtsRowids().set(noteId, Number(db.selectValue('SELECT last_insert_rowid()')));
}

/** A stored `null` (from a malformed import) must not reach the UI as a list. */
function parseList<T>(json: unknown): T[] {
  const list: unknown = JSON.parse(String(json || '[]'));
  return Array.isArray(list) ? (list as T[]) : [];
}

/** Rejects notes that would crash the library on every launch once they are stored. */
function assertStorableNote(note: NoteSummary): void {
  const pagesOk =
    Array.isArray(note?.pages) &&
    note.pages.every((p) => p && typeof p.pageId === 'string' && p.source && typeof p.source === 'object');
  if (!pagesOk || typeof note.id !== 'string') {
    throw new Error('Invalid note data: damaged page list');
  }
}

function rowToSummary(row: Record<string, unknown>): NoteSummary {
  return {
    id: String(row.id),
    title: String(row.title),
    folderId: (row.folder_id as string | null) ?? null,
    tags: parseList<string>(row.tags_json),
    isFavorite: Boolean(row.is_favorite),
    scrollDirection: (row.scroll_direction as NoteSummary['scrollDirection']) || 'vertical',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
    pages: parseList<PageDescriptor>(row.pages_json),
    audioSessions: parseList<AudioSession>(row.audio_sessions_json),
    hlc: JSON.parse(String(row.hlc_json || '{"ts":0,"counter":0,"deviceId":"local"}')),
  };
}

function upsertNoteRow(summary: NoteSummary): void {
  db.exec({
    sql: `INSERT INTO notes(
            id, title, folder_id, tags_json, is_favorite, scroll_direction,
            created_at, updated_at, deleted_at, pages_json, audio_sessions_json, hlc_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            folder_id = excluded.folder_id,
            tags_json = excluded.tags_json,
            is_favorite = excluded.is_favorite,
            scroll_direction = excluded.scroll_direction,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at,
            pages_json = excluded.pages_json,
            audio_sessions_json = excluded.audio_sessions_json,
            hlc_json = excluded.hlc_json`,
    bind: [
      summary.id,
      summary.title,
      summary.folderId,
      JSON.stringify(summary.tags ?? []),
      summary.isFavorite ? 1 : 0,
      summary.scrollDirection,
      summary.createdAt,
      summary.updatedAt,
      summary.deletedAt ?? null,
      JSON.stringify(summary.pages),
      JSON.stringify(summary.audioSessions ?? []),
      JSON.stringify(summary.hlc ?? { ts: 0, counter: 0, deviceId: 'local' }),
    ],
  });
}

function collectBlobKeysFromNote(
  pages: PageDescriptor[],
  audioSessions: AudioSession[]
): Set<string> {
  const keys = new Set<string>();
  for (const p of pages) {
    if (p.source.kind === 'pdf') keys.add(p.source.blobKey);
  }
  for (const a of audioSessions) {
    keys.add(a.blobKey);
  }
  return keys;
}

async function loadPagePayload(pageId: string, salvage = false): Promise<PagePayload> {
  await ensureOpfsDirs();
  // Check WAL first for uncompacted latest frames
  const walBytes = await readOpfsSync(walDir!, `${pageId}.wal`, true);
  if (walBytes && walBytes.byteLength > 0) {
    const walDecoded = decodeLatestWalFrame(walBytes);
    if (walDecoded) return walDecoded;
  }
  const qbinBytes = await readOpfsSync(pagesDir!, `${pageId}.qbin`, true);
  if (qbinBytes && qbinBytes.byteLength > 0) {
    try {
      return decodePageQbin(qbinBytes);
    } catch (err) {
      if (!salvage) throw err;
      // One damaged page must not lock the user out of the rest of the note. Keep the damaged bytes
      // aside, because the next save of this page replaces the file.
      console.error(`Page ${pageId} is damaged and opens blank`, err);
      await writeOpfsSync(pagesDir!, `${pageId}.corrupt`, qbinBytes);
    }
  }
  return { pageId, strokes: [], textBoxes: [], images: [] };
}

/** Damaged pages open blank here (see loadPagePayload); unreadable ones still fail the load. */
async function hydrateNote(summary: NoteSummary): Promise<NoteDocument> {
  const payloads = new Map<string, PagePayload>();
  await forEachConcurrent([...new Set(summary.pages.map((p) => p.pageId))], async (pageId) => {
    payloads.set(pageId, await loadPagePayload(pageId, true));
  });
  const strokesByPage: NoteDocument['strokesByPage'] = {};
  const textBoxesByPage: NoteDocument['textBoxesByPage'] = {};
  const imagesByPage: NoteDocument['imagesByPage'] = {};
  for (const { pageId } of summary.pages) {
    const payload = payloads.get(pageId)!;
    strokesByPage[pageId] = payload.strokes;
    textBoxesByPage[pageId] = payload.textBoxes;
    imagesByPage[pageId] = payload.images;
  }
  return { ...summary, strokesByPage, textBoxesByPage, imagesByPage };
}

function isEmptyPayload(payload: PagePayload): boolean {
  return (
    payload.strokes.length === 0 &&
    payload.textBoxes.length === 0 &&
    payload.images.length === 0
  );
}

async function writePageFiles(payload: PagePayload, compact: boolean): Promise<void> {
  await ensureOpfsDirs();
  // Always log the new content first. Replacing or deleting the snapshot is not atomic, and the WAL
  // outranks the snapshot on load: a kill before the final WAL delete must replay this payload,
  // never a torn snapshot or an older frame.
  const qbin = encodePageQbin(payload);
  const walSize = await appendOpfsSync(walDir!, `${payload.pageId}.wal`, encodeWalFrame(qbin));
  if (isEmptyPayload(payload) && compact) {
    // Empty page has no ink/text/images: remove any stale files instead of writing empty .qbin
    await deleteOpfsFile(pagesDir!, `${payload.pageId}.qbin`);
    await deleteOpfsFile(walDir!, `${payload.pageId}.wal`);
  } else if (compact || walSize > 32 * 1024) {
    await writeOpfsSync(pagesDir!, `${payload.pageId}.qbin`, qbin);
    await deleteOpfsFile(walDir!, `${payload.pageId}.wal`);
  }
}

/**
 * Writes the pages, carrying on past a failing one, then indexes those that reached the disk.
 * Returns the failures, for the caller to throw once everything else is safe.
 */
async function writePages(
  noteId: string,
  payloads: PagePayload[],
  compact: boolean
): Promise<unknown[]> {
  const failures: unknown[] = [];
  const failedIds = new Set<string>();
  await forEachConcurrent(payloads, async (payload) => {
    try {
      await writePageFiles(payload, compact);
    } catch (err) {
      failures.push(err);
      failedIds.add(payload.pageId);
    }
  });
  try {
    indexPages(noteId, payloads.filter((p) => !failedIds.has(p.pageId)), failedIds);
  } catch (err) {
    failures.push(err);
  }
  return failures;
}

/** Indexes pages whose files are already on disk, in one transaction, then the note's FTS row. */
function indexPages(noteId: string, payloads: PagePayload[], failedIds: Set<string>): void {
  if (payloads.length > 0 || failedIds.size > 0) {
    inTransaction(() => {
      for (const pageId of failedIds) {
        // Its WAL frame may have been stored: without a row, a later full save would take the page
        // for never stored and leave erased ink on disk
        db.exec({
          sql: "INSERT OR IGNORE INTO page_index(page_id, note_id, plain_text) VALUES (?, ?, '')",
          bind: [pageId, noteId],
        });
      }
      for (const payload of payloads) {
        const plainText = payload.textBoxes.map((b) => b.plainText).filter(Boolean).join('\n');
        if (plainText || !isEmptyPayload(payload)) {
          // The WHERE keeps an ink-only save from dirtying (and fsyncing) an identical row
          db.exec({
            sql: `INSERT INTO page_index(page_id, note_id, plain_text)
                  VALUES (?, ?, ?)
                  ON CONFLICT(page_id) DO UPDATE SET note_id = excluded.note_id, plain_text = excluded.plain_text
                  WHERE note_id <> excluded.note_id OR plain_text <> excluded.plain_text`,
            bind: [payload.pageId, noteId, plainText],
          });
        } else {
          db.exec({
            sql: 'DELETE FROM page_index WHERE page_id = ?',
            bind: [payload.pageId],
          });
        }
      }
    });
  }
  rebuildNoteFts(noteId);
}

/**
 * The `images` of a page without reading or decoding its point streams: a `.qbin` prefix that
 * ends where the points start decodes to the same page with empty strokes.
 */
async function loadPageImages(pageId: string): Promise<PagePayload['images']> {
  await ensureOpfsDirs();
  // Strict: a page that cannot be read right now must not look like one without images
  const walBytes = await readOpfsSync(walDir!, `${pageId}.wal`, true);
  if (walBytes && walBytes.byteLength > 0) {
    const walDecoded = decodeLatestWalFrame(walBytes);
    if (walDecoded) return walDecoded.images;
  }
  const head = await readOpfsSync(pagesDir!, `${pageId}.qbin`, true, (prefix, size) => {
    if (size < 12) return size;
    const metaLen = new DataView(prefix.buffer).getUint32(8, true);
    return Math.min(size, Math.ceil((12 + metaLen) / 4) * 4);
  });
  return head && head.byteLength > 0 ? decodePageQbin(head).images : [];
}

function listPageIds(sql: string, noteId: string): string[] {
  const rows: Array<{ pages_json: string }> = db.selectObjects(sql, [noteId]);
  return rows.flatMap((r) => parseList<PageDescriptor>(r.pages_json).map((p) => p.pageId));
}

/** Lets the next GC reclaim the blobs of a note that is about to be deleted for good. */
async function releaseSessionBlobs(noteId: string): Promise<void> {
  if (sessionBlobKeys.size === 0) return;
  const row = db.selectObject('SELECT pages_json, audio_sessions_json FROM notes WHERE id = ?', [
    noteId,
  ]);
  if (!row) return;
  try {
    const pages = parseList<PageDescriptor>(row.pages_json);
    const audioSessions = parseList<AudioSession>(row.audio_sessions_json);
    for (const k of collectBlobKeysFromNote(pages, audioSessions)) sessionBlobKeys.delete(k);
    for (const p of pages) {
      for (const img of await loadPageImages(p.pageId)) sessionBlobKeys.delete(img.blobKey);
    }
  } catch {
    // Unreadable note: its blobs stay until a later launch
  }
}

/** Housekeeping: a failure purges nothing more and must not fail the delete or launch that ran it. */
async function runBlobGc(): Promise<number> {
  try {
    return await purgeUnreferencedBlobs(true);
  } catch (err) {
    console.warn('Blob GC skipped: could not read every note', err);
    return 0;
  }
}

async function purgeUnreferencedBlobs(keepSessionBlobs: boolean): Promise<number> {
  await ensureOpfsDirs();
  const tracked: Array<{ blob_key: string }> = db.selectObjects('SELECT blob_key FROM blob_refs');
  const orphans = new Set(
    tracked
      .map((row) => row.blob_key)
      .filter((k) => !openAudioHandles.has(k) && !(keepSessionBlobs && sessionBlobKeys.has(k)))
  );
  // Text- and ink-only libraries have no blobs: skip parsing every note's metadata
  if (orphans.size === 0) return 0;
  const pageIds = new Set<string>();
  const allNoteRows: Array<Record<string, unknown>> = db.selectObjects(
    'SELECT id, pages_json, audio_sessions_json FROM notes'
  );
  for (const row of allNoteRows) {
    const pages = parseList<PageDescriptor>(row.pages_json);
    const audioSessions = parseList<AudioSession>(row.audio_sessions_json);
    for (const k of collectBlobKeysFromNote(pages, audioSessions)) orphans.delete(k);
    for (const p of pages) pageIds.add(p.pageId);
  }

  // Only a page image can still reference what is left, so stop reading once nothing is
  await forEachConcurrent([...pageIds], async (pageId) => {
    if (orphans.size === 0) return;
    for (const img of await loadPageImages(pageId)) orphans.delete(img.blobKey);
  });

  // Files first: a crash in between leaves rows that the next GC retries
  await forEachConcurrent([...orphans], (key) => deleteOpfsFile(blobsDir!, key));
  if (orphans.size > 0) {
    inTransaction(() => {
      for (const key of orphans) {
        db.exec({ sql: 'DELETE FROM blob_refs WHERE blob_key = ?', bind: [key] });
      }
    });
  }
  return orphans.size;
}

async function handleRpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  if (method === 'init') {
    const dirsReady = ensureOpfsDirs();
    if (!sahPool) {
      const initFn = sqlite3InitModule as unknown as (opts?: {
        locateFile?: (file: string) => string;
      }) => ReturnType<typeof sqlite3InitModule>;
      // First paint of the library waits on this: open directories while the WASM compiles
      const [sqlite3] = await Promise.all([
        initFn({
          locateFile: (file: string) => (file.endsWith('.wasm') ? sqliteWasmUrl : file),
        }),
        dirsReady,
      ]);
      const poolOptions = {
        name: 'quire-sahpool',
        directory: '/quire-sqlite-v2',
        initialCapacity: 8,
        preserveOnInitFailure: true,
        forceReinitIfPreviouslyFailed: true, // otherwise a retry only gets the cached rejection
      };
      sahPool = await retryWhileLocked(() => sqlite3.installOpfsSAHPoolVfs(poolOptions));
    }
    await dirsReady;
    openCatalogDb();
    paused = false;
    return { backend: 'sqlite-opfs' };
  }

  if (method === 'pause') {
    if (!paused) {
      closeAllStreamingHandles();
      if (db) {
        db.close();
        db = null;
        ftsRowids = null;
      }
      if (sahPool) {
        sahPool.pauseVfs();
      }
      paused = true;
    }
    return { paused: true };
  }

  if (method === 'resume') {
    // `!db` also covers a pause that failed half-way after closing the database
    if ((paused || !db) && sahPool) {
      await retryWhileLocked(() => sahPool.unpauseVfs());
      openCatalogDb();
      paused = false;
    }
    return { paused: false };
  }

  if (paused || !db) {
    throw new Error('StorageSyncWorker is paused while another tab owns the OPFS lock');
  }

  switch (method) {
    case 'getMeta': {
      const key = String(params.key);
      const row = db.selectObject('SELECT value_json FROM meta WHERE key = ?', [key]);
      return row ? JSON.parse(String(row.value_json)) : null;
    }

    case 'setMeta': {
      const key = String(params.key);
      const valueJson = JSON.stringify(params.value ?? null);
      db.exec({
        sql: `INSERT INTO meta(key, value_json) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        bind: [key, valueJson],
      });
      return true;
    }

    case 'loadSettings': {
      const row = db.selectObject('SELECT value_json FROM meta WHERE key = ?', ['settings']);
      return row ? JSON.parse(String(row.value_json)) : null;
    }

    case 'saveSettings': {
      const settings = params.settings as AppSettings;
      db.exec({
        sql: `INSERT INTO meta(key, value_json) VALUES ('settings', ?)
              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
        bind: [JSON.stringify({ ...settings, settingsVersion: 4 })],
      });
      return true;
    }

    case 'loadAllFolders': {
      const rows: Array<Record<string, unknown>> = db.selectObjects(
        'SELECT id, name, parent_id, color, created_at, deleted_at FROM folders ORDER BY created_at ASC'
      );
      return rows.map(
        (r): Folder => ({
          id: String(r.id),
          name: String(r.name),
          parentId: (r.parent_id as string | null) ?? null,
          color: String(r.color),
          createdAt: Number(r.created_at),
          deletedAt: r.deleted_at === null || r.deleted_at === undefined ? null : Number(r.deleted_at),
        })
      );
    }

    case 'saveFolder': {
      const f = params.folder as Folder;
      const previous = db.selectObject('SELECT name FROM folders WHERE id = ?', [f.id]);
      // One transaction: a new name stored without its re-index would never be repaired,
      // because later saves of the same name skip it
      inTransaction(() => {
        db.exec({
          sql: `INSERT INTO folders(id, name, parent_id, color, created_at, deleted_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  name = excluded.name,
                  parent_id = excluded.parent_id,
                  color = excluded.color,
                  deleted_at = excluded.deleted_at`,
          bind: [f.id, f.name, f.parentId, f.color, f.createdAt, f.deletedAt ?? null],
        });
        // Only the name is indexed: recolouring, moving or trashing a folder needs no re-index
        if (previous && previous.name === f.name) return;
        const affected: Array<{ id: string }> = db.selectObjects(
          'SELECT id FROM notes WHERE folder_id = ?',
          [f.id]
        );
        for (const n of affected) reindexNote(n.id);
      });
      return true;
    }

    case 'deleteFolder': {
      const folderId = String(params.folderId);
      db.exec({ sql: 'DELETE FROM folders WHERE id = ?', bind: [folderId] });
      return true;
    }

    case 'loadNoteSummaries': {
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      const expired: Array<{ id: string }> = db.selectObjects(
        'SELECT id FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?',
        [cutoff]
      );
      for (const ex of expired) {
        try {
          await handleRpc('hardDeleteNote', { noteId: ex.id, skipGc: true });
        } catch (err) {
          // Retried on the next launch: the library itself must still load
          console.warn(`Could not purge expired note ${ex.id}`, err);
        }
      }
      if (expired.length > 0) {
        await runBlobGc();
      }
      const rows: Array<Record<string, unknown>> = db.selectObjects(
        'SELECT * FROM notes ORDER BY updated_at DESC'
      );
      return rows.map(rowToSummary);
    }

    case 'loadNote': {
      const noteId = String(params.noteId);
      const row = db.selectObject('SELECT * FROM notes WHERE id = ?', [noteId]);
      if (!row) return null;
      return await hydrateNote(rowToSummary(row));
    }

    case 'loadAllNotes': {
      const summaries = (await handleRpc('loadNoteSummaries')) as NoteSummary[];
      const docs: NoteDocument[] = [];
      for (const s of summaries) {
        docs.push(await hydrateNote(s));
      }
      return docs;
    }

    case 'saveNoteMetadata': {
      const summary = params.summary as NoteSummary;
      assertStorableNote(summary);
      upsertNoteRow(summary);
      rebuildNoteFts(summary.id);
      return true;
    }

    case 'savePage': {
      if (!db) throw new Error('Storage is paused: page not saved');
      const noteId = String(params.noteId);
      const payload = params.payload as PagePayload;
      const compact = Boolean(params.compact);
      const failures = await writePages(noteId, [payload], compact);
      if (failures.length > 0) throw failures[0];
      return true;
    }

    case 'saveNote': {
      const note = params.note as NoteDocument;
      assertStorableNote(note);
      // While paused the other tab owns the page files: writing ours would overwrite its newer ink
      if (!db) throw new Error('Storage is paused: note not saved');
      const dirtyPageIds = params.dirtyPageIds as string[] | undefined;
      // One failing step must not discard the ink of the remaining pages: callers do not resend it
      const failures: unknown[] = [];
      const dirty = dirtyPageIds && dirtyPageIds.length > 0 ? new Set(dirtyPageIds) : null;
      // Pages with stored content (page_index only keeps rows of non-empty pages). A full save must
      // also write those that are empty now, or erased ink comes back on the next load.
      const storedPageIds = new Set<string>();
      try {
        upsertNoteRow(note);
        if (!dirty) {
          const stored: Array<{ page_id: string }> = db.selectObjects(
            'SELECT page_id FROM page_index WHERE note_id = ?',
            [note.id]
          );
          for (const r of stored) storedPageIds.add(r.page_id);
        }
      } catch (err) {
        failures.push(err);
      }
      const targets = new Map<string, PagePayload>();
      for (const { pageId } of note.pages) {
        const payload: PagePayload = {
          pageId,
          strokes: note.strokesByPage[pageId] ?? [],
          textBoxes: note.textBoxesByPage[pageId] ?? [],
          images: note.imagesByPage[pageId] ?? [],
        };
        const wanted = dirty
          ? dirty.has(pageId)
          : !isEmptyPayload(payload) ||
            // Absent content means "unchanged" (the facade leaves out pages already on disk)
            (note.strokesByPage[pageId] !== undefined && storedPageIds.has(pageId));
        if (wanted) targets.set(pageId, payload);
      }
      failures.push(...(await writePages(note.id, [...targets.values()], !dirtyPageIds)));
      if (failures.length > 0) throw failures[0];
      return true;
    }

    case 'updateAudioSessionCheckpoint': {
      const noteId = String(params.noteId);
      const sessionId = String(params.sessionId);
      const durationMs = Number(params.durationMs);
      const segments = params.segments as AudioSession['segments'];
      const row = db.selectObject('SELECT audio_sessions_json FROM notes WHERE id = ?', [noteId]);
      if (!row) return false;
      const sessions = parseList<AudioSession>(row.audio_sessions_json);
      const updated = sessions.map((s) =>
        s.id === sessionId ? { ...s, durationMs, segments } : s
      );
      db.exec({
        sql: 'UPDATE notes SET audio_sessions_json = ?, updated_at = ? WHERE id = ?',
        bind: [JSON.stringify(updated), Date.now(), noteId],
      });
      return true;
    }

    case 'hardDeleteNote': {
      const noteId = String(params.noteId);
      const skipGc = Boolean(params.skipGc);
      await releaseSessionBlobs(noteId);
      const pageRows: Array<{ page_id: string }> = db.selectObjects(
        'SELECT page_id FROM page_index WHERE note_id = ?',
        [noteId]
      );
      const pageIds = new Set(pageRows.map((p) => p.page_id));
      // page_index has no rows for blank pages, but those can own a WAL file and a thumbnail
      for (const pid of listPageIds('SELECT pages_json FROM notes WHERE id = ?', noteId)) {
        pageIds.add(pid);
      }
      // Page files are keyed by page id only and a sync conflict copy shares the ids of the
      // original note: never delete ink that another note still uses.
      for (const pid of listPageIds('SELECT pages_json FROM notes WHERE id != ?', noteId)) {
        pageIds.delete(pid);
      }
      await ensureOpfsDirs();
      await forEachConcurrent([...pageIds], async (pid) => {
        await deleteOpfsFile(pagesDir!, `${pid}.qbin`);
        await deleteOpfsFile(pagesDir!, `${pid}.corrupt`);
        await deleteOpfsFile(walDir!, `${pid}.wal`);
        await deleteOpfsFile(thumbsDir!, `${pid}.webp`);
      });
      inTransaction(() => {
        db.exec({ sql: 'DELETE FROM page_index WHERE note_id = ?', bind: [noteId] });
        db.exec({ sql: 'DELETE FROM notes WHERE id = ?', bind: [noteId] });
        reindexNote(noteId); // only removes the entry now
      });
      if (!skipGc) {
        await runBlobGc();
      }
      return true;
    }

    case 'searchNoteIds': {
      const rawQuery = String(params.query ?? '').trim();
      if (!rawQuery) return null;
      // Tokenize for prefix FTS5 match (safe against FTS5 syntax chars)
      const tokens = rawQuery
        .replace(/["'()*^:]/g, ' ')
        .split(/\s+/)
        .filter(Boolean)
        .map((t) => `"${t.replace(/"/g, '')}"*`);
      if (tokens.length === 0) return null;
      const ftsQuery = tokens.join(' AND ');
      try {
        const rows: Array<{ note_id: string }> = db.selectObjects(
          'SELECT note_id FROM notes_fts WHERE notes_fts MATCH ?',
          [ftsQuery]
        );
        return rows.map((r) => r.note_id);
      } catch {
        // Fallback LIKE scan if FTS query fails
        const like = `%${rawQuery.toLowerCase()}%`;
        const rows: Array<{ id: string }> = db.selectObjects(
          `SELECT id FROM notes WHERE lower(title) LIKE ? OR lower(tags_json) LIKE ?`,
          [like, like]
        );
        return rows.map((r) => r.id);
      }
    }

    case 'saveBlob': {
      await ensureOpfsDirs();
      const key = String(params.key);
      const data = params.data as Uint8Array;
      sessionBlobKeys.add(key);
      try {
        await writeOpfsSync(blobsDir!, key, data);
      } catch (err) {
        // Without a blob_refs row GC would never find the partial file, and it holds the quota
        // that ran out. An already tracked blob keeps its file.
        if (!db.selectObject('SELECT 1 AS x FROM blob_refs WHERE blob_key = ?', [key])) {
          await deleteOpfsFile(blobsDir!, key);
        }
        throw err;
      }
      db.exec({
        sql: `INSERT INTO blob_refs(blob_key, ref_count, byte_size)
              VALUES (?, 1, ?)
              ON CONFLICT(blob_key) DO UPDATE SET byte_size = excluded.byte_size`,
        bind: [key, data.byteLength],
      });
      return true;
    }

    case 'appendBlobChunk': {
      await ensureOpfsDirs();
      const key = String(params.key);
      const chunk = params.data as Uint8Array;
      sessionBlobKeys.add(key);
      let entry = openAudioHandles.get(key);
      if (!entry) {
        const fh = (await blobsDir!.getFileHandle(sanitizeFileKey(key), {
          create: true,
        })) as FileHandleWithSync;
        const handle = await fh.createSyncAccessHandle();
        entry = { handle, offset: handle.getSize() };
        openAudioHandles.set(key, entry);
      }
      try {
        writeFully(entry.handle, chunk, entry.offset);
        entry.handle.flush();
      } catch (err) {
        // Drop the partial chunk and the handle: a handle that WebKit invalidated in the background
        // fails forever, whereas the next chunk can reopen the file and keep recording.
        try {
          entry.handle.truncate(entry.offset);
        } catch {
          // Handle is dead
        }
        try {
          closeStreamingHandle(key);
        } catch {
          // Report the write error instead
        }
        throw err;
      }
      const previousEnd = entry.offset;
      entry.offset += chunk.byteLength;
      try {
        db.exec({
          sql: `INSERT INTO blob_refs(blob_key, ref_count, byte_size)
                VALUES (?, 1, ?)
                ON CONFLICT(blob_key) DO UPDATE SET byte_size = excluded.byte_size`,
          bind: [key, entry.offset],
        });
      } catch (err) {
        // A failed append is repeated (by runRpc and by the recorder): take the chunk out again,
        // because storing it twice would corrupt the audio.
        entry.offset = previousEnd;
        entry.handle.truncate(previousEnd);
        entry.handle.flush();
        throw err;
      }
      return entry.offset;
    }

    case 'finalizeBlobStream': {
      const key = String(params.key);
      closeStreamingHandle(key);
      return true;
    }

    case 'loadBlob': {
      await ensureOpfsDirs();
      const key = String(params.key);
      sessionBlobKeys.add(key);
      // If currently open for streaming, flush and read from its handle
      const open = openAudioHandles.get(key);
      if (open) {
        open.handle.flush();
        const size = open.handle.getSize();
        const buf = new Uint8Array(size);
        open.handle.read(buf, { at: 0 });
        return buf;
      }
      return await readOpfsSync(blobsDir!, key);
    }

    case 'deleteBlob': {
      await ensureOpfsDirs();
      const key = String(params.key);
      const open = openAudioHandles.get(key);
      if (open) {
        open.handle.close();
        openAudioHandles.delete(key);
      }
      await deleteOpfsFile(blobsDir!, key);
      db.exec({ sql: 'DELETE FROM blob_refs WHERE blob_key = ?', bind: [key] });
      return true;
    }

    case 'saveThumbnail': {
      await ensureOpfsDirs();
      const pageId = String(params.pageId);
      const data = params.data as Uint8Array;
      await writeOpfsSync(thumbsDir!, `${pageId}.webp`, data);
      return true;
    }

    case 'loadThumbnail': {
      await ensureOpfsDirs();
      const pageId = String(params.pageId);
      // Strict: the facade remembers `null` as "has no preview"
      return await readOpfsSync(thumbsDir!, `${pageId}.webp`, true);
    }

    case 'runBlobGc': {
      // Explicit request: failures are reported. The app always asks to keep this session's blobs.
      return await purgeUnreferencedBlobs(Boolean(params.keepSessionBlobs));
    }

    case 'getStats': {
      const noteRow = db.selectObject('SELECT COUNT(*) AS c FROM notes WHERE deleted_at IS NULL');
      const blobRow = db.selectObject('SELECT COUNT(*) AS c FROM blob_refs');
      return {
        noteCount: Number(noteRow?.c ?? 0),
        blobCount: Number(blobRow?.c ?? 0),
      };
    }

    default:
      throw new Error(`Unknown storage RPC method: ${method}`);
  }
}

let reopening: Promise<void> | null = null;

/** Overlapping thumbnail reads share one reopen instead of closing each other's catalog. */
function reopenStorage(): Promise<void> {
  reopening ??= doReopenStorage().finally(() => {
    reopening = null;
  });
  return reopening;
}

/** Drops every OPFS handle and opens the catalog again (SQLite rolls back a hot journal itself). */
async function doReopenStorage(): Promise<void> {
  closeAllStreamingHandles();
  try {
    db?.close();
  } catch {
    // The connection is unusable either way
  }
  db = null;
  sahPool.pauseVfs();
  await retryWhileLocked(() => sahPool.unpauseVfs());
  openCatalogDb();
}

/**
 * The browser can invalidate long-lived SyncAccessHandles behind our back (iPadOS suspends the app
 * and restarts its storage process). SQLite then answers every call with SQLITE_IOERR until the
 * handles are acquired again, so reopen once and repeat the request.
 */
async function runRpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const isLifecycle = method === 'init' || method === 'pause' || method === 'resume';
  if (isLifecycle || paused || !sahPool) return await handleRpc(method, params);
  if (!db) await reopenStorage();
  try {
    return await handleRpc(method, params);
  } catch (err) {
    const { resultCode } = (err ?? {}) as { resultCode?: number };
    if (resultCode === undefined || (resultCode & 0xff) !== SQLITE_IOERR) throw err;
    console.warn(`Storage I/O error during ${method}: reopening the catalog`, err);
    await reopenStorage();
    return await handleRpc(method, params);
  }
}

let rpcQueue: Promise<void> = Promise.resolve();
// The library asks for thumbnails in bursts. Those reads may overlap each other but nothing
// else; one lane per page id keeps two reads of a file off its exclusive access handle.
let thumbLanes: Array<Promise<void> | undefined> = [];

function thumbLaneOf(pageId: string): number {
  const key = sanitizeFileKey(pageId);
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) >>> 0;
  return hash % OPFS_CONCURRENCY;
}

self.onmessage = (ev: MessageEvent<StorageRpcRequest>) => {
  const { id, method, params } = ev.data;
  const run = async () => {
    try {
      const result = await runRpc(method, params);
      const transfer: Transferable[] = [];
      if (result instanceof Uint8Array && result.byteLength > 0) {
        transfer.push(result.buffer);
      }
      self.postMessage({ id, ok: true, result } satisfies StorageRpcResponse, transfer);
    } catch (err) {
      self.postMessage({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies StorageRpcResponse);
    }
  };
  if (method === 'loadThumbnail') {
    const lane = thumbLaneOf(String(params?.pageId));
    thumbLanes[lane] = (thumbLanes[lane] ?? rpcQueue).then(run);
  } else {
    rpcQueue = Promise.all([rpcQueue, ...thumbLanes]).then(run);
    thumbLanes = [];
  }
};
