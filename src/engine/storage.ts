import type {
  AppSettings,
  AudioSession,
  Folder,
  NoteDocument,
  NoteSummary,
  PageDescriptor,
  PagePayload,
  StorageHealth,
} from '../types';
import { generateOrderKey } from './inkMath';
import { logDiagnostic } from './diagnostics';
import {
  CURATED_HIGHLIGHTER_COLORS,
  CURATED_PEN_COLORS,
  DEFAULT_TOOL_PRESETS,
  cloneDefaultToolPresets,
  resolveActivePreset,
  sanitizeToolPresets,
} from './toolPresets';
import type { StorageRpcRequest, StorageRpcResponse } from '../workers/storage.worker';

/**
 * Local-First Storage Facade (SQLite WASM + OPFS SyncAccessHandle Worker, with
 * seamless v1 IndexedDB migration and Private-Browsing IndexedDB fallback).
 */

const LEGACY_DB_NAME = 'quire-local-v1';
const LEGACY_DB_VERSION = 1;
const STORE_NOTES = 'notes';
const STORE_FOLDERS = 'folders';
const STORE_BLOBS = 'blobs';
const STORE_META = 'meta';

// Backoff while another window (or the page we just reloaded from) still holds the OPFS handles
const LOCK_RETRY_DELAYS_MS = [250, 750, 1500];
const WORKER_LOAD_ERROR = 'Storage worker failed to load';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const DEFAULT_SETTINGS: AppSettings = {
  hasCompletedOnboarding: false,
  defaultTemplate: 'lined',
  defaultPaperTheme: 'cream',
  defaultScrollDirection: 'vertical',
  themeMode: 'system',
  nightCanvasMode: 'off',
  toolbarDock: 'top',
  fingerDrawMode: false,
  eraserMode: 'partial',
  eraserSize: 'medium',
  eraserAutoReturn: false,
  tapGestureTiming: 'medium',
  predictionLookaheadMs: 10,
  audioPreRollMs: 2000,
  showTelemetryHud: false,
  recordInputTrace: false,
  lastOpenedNoteId: null,
  penColorPresets: [...CURATED_PEN_COLORS],
  highlighterColorPresets: [...CURATED_HIGHLIGHTER_COLORS],
  toolPresets: cloneDefaultToolPresets(),
  activePresetId: DEFAULT_TOOL_PRESETS[0].id,
  backup: {
    lastBackupAt: null,
    reminderIntervalDays: 7,
    localFolderName: null,
    autoBackupLocalFolder: false,
  },
};

export function createId(prefix = 'q'): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 12)}_${Date.now().toString(36)}`;
}

export function getDeviceId(): string {
  try {
    const existing = localStorage.getItem('quire-device-id');
    if (existing) return existing;
    const id = createId('dev');
    localStorage.setItem('quire-device-id', id);
    return id;
  } catch {
    return 'dev_local';
  }
}

export function formatDefaultNoteTitle(date = new Date()): string {
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function createBlankPage(
  template: AppSettings['defaultTemplate'],
  theme: AppSettings['defaultPaperTheme'],
  orderKey = '1000'
): PageDescriptor {
  return {
    pageId: createId('pg'),
    orderKey,
    widthPt: 612,
    heightPt: 792,
    source: { kind: 'template', template, theme },
  };
}

export function createNewNote(
  settings: AppSettings,
  folderId: string | null = null,
  title?: string
): NoteDocument {
  const now = Date.now();
  const page = createBlankPage(settings.defaultTemplate, settings.defaultPaperTheme, generateOrderKey());
  return {
    id: createId('note'),
    title: title ?? formatDefaultNoteTitle(new Date(now)),
    folderId,
    tags: [],
    isFavorite: false,
    scrollDirection: settings.defaultScrollDirection,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    pages: [page],
    strokesByPage: { [page.pageId]: [] },
    textBoxesByPage: { [page.pageId]: [] },
    imagesByPage: { [page.pageId]: [] },
    audioSessions: [],
    hlc: { ts: now, counter: 0, deviceId: getDeviceId() },
  };
}

export function noteToSummary(note: NoteDocument): NoteSummary {
  return {
    id: note.id,
    title: note.title,
    folderId: note.folderId,
    tags: note.tags,
    isFavorite: note.isFavorite,
    scrollDirection: note.scrollDirection,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    deletedAt: note.deletedAt ?? null,
    pages: note.pages,
    audioSessions: note.audioSessions,
    hlc: note.hlc,
  };
}

export function normalizeLoadedSettings(stored: Record<string, unknown> | null | undefined): AppSettings {
  if (!stored || typeof stored !== 'object') {
    return {
      ...DEFAULT_SETTINGS,
      toolPresets: cloneDefaultToolPresets(),
      backup: { ...DEFAULT_SETTINGS.backup },
    };
  }
  const cleanStored = { ...stored };
  delete cleanStored.pro;
  delete cleanStored.sync;
  delete cleanStored.scribbleEraseEnabled;
  const legacyDarkMode = typeof cleanStored.darkMode === 'boolean' ? cleanStored.darkMode : undefined;
  delete cleanStored.darkMode;
  const schemaVer = typeof cleanStored.settingsVersion === 'number' ? cleanStored.settingsVersion : 1;
  delete cleanStored.settingsVersion;

  const migratedTheme =
    cleanStored.themeMode === 'system' ||
    cleanStored.themeMode === 'light' ||
    cleanStored.themeMode === 'dark'
      ? cleanStored.themeMode
      : legacyDarkMode === true
      ? 'dark'
      : DEFAULT_SETTINGS.themeMode;

  const toolPresets = sanitizeToolPresets(cleanStored.toolPresets);
  const activePreset = resolveActivePreset(
    toolPresets,
    typeof cleanStored.activePresetId === 'string' ? cleanStored.activePresetId : null
  );
  const eraserMode =
    cleanStored.eraserMode === 'stroke' || cleanStored.eraserMode === 'partial'
      ? cleanStored.eraserMode
      : DEFAULT_SETTINGS.eraserMode;
  const tapGestureTiming =
    cleanStored.tapGestureTiming === 'short' ||
    cleanStored.tapGestureTiming === 'medium' ||
    cleanStored.tapGestureTiming === 'long' ||
    cleanStored.tapGestureTiming === 'longest'
      ? cleanStored.tapGestureTiming
      : DEFAULT_SETTINGS.tapGestureTiming;

  // The editor slices these lists on every render, so a null or mistyped value would crash it
  const colorList = (value: unknown, fallback: readonly string[]): string[] => {
    const colors = Array.isArray(value) ? value.filter((c) => typeof c === 'string') : [];
    return colors.length > 0 ? colors : [...fallback];
  };
  const finite = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

  const rawBackup = (stored.backup as Record<string, unknown> | undefined) ?? {};
  return {
    ...DEFAULT_SETTINGS,
    ...(cleanStored as Partial<AppSettings>),
    themeMode: migratedTheme,
    ...(schemaVer < 2 ? { fingerDrawMode: false } : {}),
    eraserMode,
    tapGestureTiming,
    toolPresets,
    activePresetId: activePreset.id,
    penColorPresets: colorList(cleanStored.penColorPresets, CURATED_PEN_COLORS),
    highlighterColorPresets: colorList(
      cleanStored.highlighterColorPresets,
      CURATED_HIGHLIGHTER_COLORS
    ),
    predictionLookaheadMs: finite(
      cleanStored.predictionLookaheadMs,
      DEFAULT_SETTINGS.predictionLookaheadMs
    ),
    audioPreRollMs: finite(cleanStored.audioPreRollMs, DEFAULT_SETTINGS.audioPreRollMs),
    showTelemetryHud:
      typeof cleanStored.showTelemetryHud === 'boolean' ? cleanStored.showTelemetryHud : false,
    recordInputTrace:
      typeof cleanStored.recordInputTrace === 'boolean' ? cleanStored.recordInputTrace : false,
    lastOpenedNoteId:
      typeof cleanStored.lastOpenedNoteId === 'string' ? cleanStored.lastOpenedNoteId : null,
    backup: {
      lastBackupAt: typeof rawBackup.lastBackupAt === 'number' ? rawBackup.lastBackupAt : null,
      reminderIntervalDays:
        typeof rawBackup.reminderIntervalDays === 'number'
          ? rawBackup.reminderIntervalDays
          : DEFAULT_SETTINGS.backup.reminderIntervalDays,
      localFolderName:
        typeof rawBackup.localFolderName === 'string' ? rawBackup.localFolderName : null,
      autoBackupLocalFolder: Boolean(rawBackup.autoBackupLocalFolder),
    },
  };
}

// Set while the IndexedDB fallback holds work that SQLite has not imported yet
const FALLBACK_FLAG_KEY = 'quire-fallback-writes';
const FALLBACK_MARKER_PREFIX = 'fallback:';

function copyRecoveredNote(note: NoteDocument): NoteDocument {
  // Page content is stored per pageId, so a copy must not share page IDs with the original
  const pageIds = new Map(note.pages.map((p) => [p.pageId, createId('pg')]));
  const remap = <T extends { pageId: string }>(byPage: Record<string, T[]>): Record<string, T[]> => {
    const out: Record<string, T[]> = {};
    for (const [oldId, pageId] of pageIds) {
      out[pageId] = (byPage?.[oldId] ?? []).map((item) => ({ ...item, pageId }));
    }
    return out;
  };
  return {
    ...note,
    id: createId('note'),
    title: `${note.title} (recovered)`,
    pages: note.pages.map((p) => ({ ...p, pageId: pageIds.get(p.pageId)! })),
    strokesByPage: remap(note.strokesByPage),
    textBoxesByPage: remap(note.textBoxesByPage),
    imagesByPage: remap(note.imagesByPage),
  };
}

class QuireStorage {
  private worker: Worker | null = null;
  private rpcId = 0;
  private pendingRpc = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  private initPromise: Promise<void> | null = null;
  private backend: 'sqlite-opfs' | 'indexeddb-fallback' = 'indexeddb-fallback';
  private privateModeWarning = false;
  private migratedFromV1 = false;
  private persistGranted = false;
  private persistRequested = false;
  // Non-null while another window owns the OPFS lock; `promise` settles once we resume
  private resumeGate: { promise: Promise<void>; open: () => void } | null = null;
  private pausedAt = 0;
  private heldSavedTs = new Map<string, number>();
  private handoffEpoch = 0;
  // Latest version of each note saved while paused, written once we own the lock again
  private heldNotes = new Map<
    string,
    { note: NoteDocument; dirty: Set<string> | null; done: Promise<void>; settle: (err?: unknown) => void }
  >();

  // Fallback IndexedDB handle (used in Private Browsing or Vitest/jsdom, and for v1 migration reads)
  private legacyDbPromise: Promise<IDBDatabase> | null = null;
  // In-memory streaming audio buffer for IndexedDB fallback only
  private fallbackAudioStreams = new Map<string, Uint8Array[]>();
  private fallbackThumbs = new Map<string, Uint8Array>();

  private openLegacyDB(): Promise<IDBDatabase> {
    if (this.legacyDbPromise) return this.legacyDbPromise;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(LEGACY_DB_NAME, LEGACY_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NOTES)) {
          db.createObjectStore(STORE_NOTES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_FOLDERS)) {
          db.createObjectStore(STORE_FOLDERS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS);
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        // iPadOS can kill the IndexedDB server while the app is suspended: reopen on next use
        db.onclose = () => this.dropLegacyDB(opening);
        db.onversionchange = () => {
          db.close();
          this.dropLegacyDB(opening);
        };
        resolve(db);
      };
      req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    });
    this.legacyDbPromise = opening;
    opening.catch(() => this.dropLegacyDB(opening));
    return opening;
  }

  private dropLegacyDB(opening: Promise<IDBDatabase>): void {
    if (this.legacyDbPromise === opening) this.legacyDbPromise = null;
  }

  private async withLegacyTx<T>(
    storeNames: string | string[],
    mode: IDBTransactionMode,
    body: (tx: IDBTransaction, resolve: (value: T) => void) => void
  ): Promise<T> {
    let db = await this.openLegacyDB();
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeNames, mode);
    } catch (err) {
      if ((err as DOMException | null)?.name !== 'InvalidStateError') throw err;
      this.legacyDbPromise = null;
      db = await this.openLegacyDB();
      tx = db.transaction(storeNames, mode);
    }
    return await new Promise<T>((resolve, reject) => {
      // Every failure ends in abort; a quota error at commit time fires nothing else
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      body(tx, resolve);
    });
  }

  private writeLegacy(
    storeNames: string | string[],
    body: (tx: IDBTransaction) => void
  ): Promise<void> {
    return this.withLegacyTx<void>(storeNames, 'readwrite', (tx, resolve) => {
      tx.oncomplete = () => resolve();
      body(tx);
    });
  }

  /** Read-modify-write in one transaction, so a save landing in between is never reverted. */
  private updateLegacyNote(
    noteId: string,
    update: (existing: NoteDocument) => NoteDocument
  ): Promise<void> {
    return this.writeLegacy([STORE_NOTES, STORE_META], (tx) => {
      const store = tx.objectStore(STORE_NOTES);
      const req = store.get(noteId);
      req.onsuccess = () => {
        if (!req.result) return;
        store.put(update(req.result as NoteDocument));
        this.markFallbackWrite(tx, `note:${noteId}`);
      };
    });
  }

  private readLegacy<T>(
    storeName: string,
    request: (store: IDBObjectStore) => IDBRequest
  ): Promise<T | undefined> {
    return this.withLegacyTx<T | undefined>(storeName, 'readonly', (tx, resolve) => {
      const req = request(tx.objectStore(storeName));
      req.onsuccess = () => resolve(req.result as T | undefined);
    });
  }

  private callWorker<T>(
    method: string,
    params?: Record<string, unknown>,
    transfer: Transferable[] = []
  ): Promise<T> {
    if (!this.worker) {
      return Promise.reject(new Error('StorageSyncWorker not initialized'));
    }
    const id = ++this.rpcId;
    return new Promise<T>((resolve, reject) => {
      this.pendingRpc.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      const req: StorageRpcRequest = { id, method, params };
      this.worker!.postMessage(req, transfer);
    });
  }

  async init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInit();
    return this.initPromise;
  }

  private async startWorker(): Promise<void> {
    const worker = new Worker(new URL('../workers/storage.worker.ts', import.meta.url), {
      type: 'module',
      name: 'quire-storage-worker',
    });
    let ready = false;
    worker.onmessage = (ev: MessageEvent<StorageRpcResponse>) => {
      const { id, ok, result, error } = ev.data;
      const entry = this.pendingRpc.get(id);
      if (!entry) return;
      this.pendingRpc.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || 'Storage worker RPC error'));
    };
    worker.onerror = (ev) => {
      logDiagnostic('error', 'storage.worker', 'Worker runtime error', ev.message);
      // A worker whose script never loaded can't answer 'init': fail it instead of hanging launch
      if (!ready) {
        const pending = [...this.pendingRpc.values()];
        this.pendingRpc.clear();
        pending.forEach((entry) => entry.reject(new Error(WORKER_LOAD_ERROR)));
      }
    };
    this.worker = worker;
    await this.callWorker('init');
    ready = true;
  }

  /**
   * The previous page (reload) or another window can hold the exclusive OPFS handles for a moment.
   * Falling back to IndexedDB then would open an empty library, so retry transient failures.
   */
  private async startWorkerWithRetry(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.startWorker();
      } catch (err) {
        // sqlite-wasm caches a failed VFS install, so every attempt needs a fresh worker
        this.worker?.terminate();
        this.worker = null;
        const message = err instanceof Error ? err.message : String(err);
        const transient = message === WORKER_LOAD_ERROR || /access handles? |AccessHandle is active|modif/i.test(message);
        if (!transient || attempt >= LOCK_RETRY_DELAYS_MS.length) throw err;
        await delay(LOCK_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  private async doInit(): Promise<void> {
    // Never awaited: Firefox keeps persist() pending until its permission prompt is answered
    void this.ensurePersistentStorage();

    const canUseWorkerOpfs =
      typeof Worker !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      Boolean(navigator.storage?.getDirectory);

    if (canUseWorkerOpfs) {
      try {
        await this.startWorkerWithRetry();
        this.backend = 'sqlite-opfs';
        this.privateModeWarning = false;
        logDiagnostic('info', 'storage', 'Initialized SQLite WASM (opfs-sahpool) + OPFS worker');
        await this.migrateFromLegacyV1IfNeeded();
        await this.recoverFallbackWrites();
        return;
      } catch (err) {
        logDiagnostic(
          'warn',
          'storage',
          'OPFS SQLite unavailable (Private Browsing or restricted context); using IndexedDB fallback',
          err
        );
        this.worker?.terminate();
        this.worker = null;
        this.backend = 'indexeddb-fallback';
        this.privateModeWarning = true;
      }
    } else {
      this.backend = 'indexeddb-fallback';
      this.privateModeWarning = false;
    }
  }

  private async migrateFromLegacyV1IfNeeded(): Promise<void> {
    if (this.backend !== 'sqlite-opfs' || typeof indexedDB === 'undefined') return;
    try {
      const alreadyDone = await this.callWorker<boolean>('getMeta', { key: 'migrated_v1' });
      if (alreadyDone) return;

      // Finished items are recorded one by one: a retry after a partial failure must never
      // re-import (and so revert) something the user has edited or deleted since.
      const doneKey = 'migrated_v1_items';
      const done = new Set(
        (await this.callWorker<string[] | null>('getMeta', { key: doneKey })) ?? []
      );
      let failed = 0;
      const migrateItem = async (item: string, run: () => Promise<unknown>): Promise<void> => {
        if (done.has(item)) return;
        try {
          await run();
          done.add(item);
          await this.callWorker('setMeta', { key: doneKey, value: [...done] });
        } catch (err) {
          failed++;
          logDiagnostic('error', 'storage.migration', `Could not migrate ${item}; will retry`, err);
        }
      };

      const legacyNotes =
        (await this.readLegacy<NoteDocument[]>(STORE_NOTES, (store) => store.getAll())) ?? [];
      const legacyFolders =
        (await this.readLegacy<Folder[]>(STORE_FOLDERS, (store) => store.getAll())) ?? [];
      const legacyBlobKeys =
        (await this.readLegacy<IDBValidKey[]>(STORE_BLOBS, (store) => store.getAllKeys())) ?? [];
      const legacySettings = await this.readLegacy<Record<string, unknown>>(STORE_META, (store) =>
        store.get('settings')
      );

      // Also check legacy OPFS `/quire/blobs` directory
      let oldBlobs: FileSystemDirectoryHandle | null = null;
      try {
        const root = await navigator.storage.getDirectory();
        const oldQuire = await root.getDirectoryHandle('quire');
        oldBlobs = await oldQuire.getDirectoryHandle('blobs');
      } catch {
        // No legacy OPFS blobs directory
      }
      if (oldBlobs) {
        const iter = (
          oldBlobs as FileSystemDirectoryHandle & {
            entries: () => AsyncIterable<[string, FileSystemHandle]>;
          }
        ).entries();
        for await (const [name, handle] of iter) {
          if (handle.kind === 'file') {
            await migrateItem(`opfs-blob:${name}`, async () => {
              const file = await (handle as FileSystemFileHandle).getFile();
              const bytes = new Uint8Array(await file.arrayBuffer());
              await this.callWorker('saveBlob', { key: name, data: bytes }, [bytes.buffer]);
            });
          }
        }
      }

      if (legacyNotes.length > 0 || legacyFolders.length > 0 || legacySettings) {
        for (const blobKey of legacyBlobKeys) {
          // One at a time: a library of PDFs and recordings does not fit in memory at once
          await migrateItem(`blob:${String(blobKey)}`, async () => {
            const value = await this.readLegacy<unknown>(STORE_BLOBS, (store) => store.get(blobKey));
            if (!(value instanceof Uint8Array)) return;
            const copy = new Uint8Array(value);
            await this.callWorker('saveBlob', { key: String(blobKey), data: copy }, [copy.buffer]);
          });
        }
        const currentFolders = (await this.callWorker<Folder[] | null>('loadAllFolders')) ?? [];
        for (const folder of legacyFolders) {
          await migrateItem(`folder:${folder.id}`, async () => {
            if (currentFolders.some((f) => f.id === folder.id)) return;
            await this.callWorker('saveFolder', { folder });
          });
        }
        for (const note of legacyNotes) {
          await migrateItem(`note:${note.id}`, async () => {
            const current = await this.callWorker<NoteDocument | null>('loadNote', {
              noteId: note.id,
            });
            const editedSince =
              current &&
              (current.updatedAt !== note.updatedAt ||
                current.hlc?.ts !== note.hlc?.ts ||
                current.hlc?.counter !== note.hlc?.counter);
            if (editedSince) return;
            await this.callWorker('saveNote', { note });
          });
        }
        if (legacySettings) {
          await migrateItem('settings', async () => {
            if (await this.callWorker('loadSettings')) return;
            await this.callWorker('saveSettings', {
              settings: normalizeLoadedSettings(legacySettings),
            });
          });
        }
        this.migratedFromV1 = true;
        logDiagnostic(
          failed > 0 ? 'warn' : 'info',
          'storage.migration',
          `Migrated ${legacyNotes.length} notes and ${legacyFolders.length} folders from quire-local-v1 to SQLite OPFS (${failed} items failed)`
        );
      }

      // Leave the flag unset after a failure so the remaining items are retried next launch
      if (failed > 0) return;
      await this.callWorker('setMeta', { key: 'migrated_v1', value: true });
    } catch (err) {
      logDiagnostic('warn', 'storage.migration', 'Legacy v1 migration skipped/failed', err);
    }
  }

  /** Notes a write made while SQLite was unexpectedly unavailable, for recoverFallbackWrites. */
  private markFallbackWrite(tx: IDBTransaction, item: string): void {
    if (!this.privateModeWarning) return;
    tx.objectStore(STORE_META).put(Date.now(), FALLBACK_MARKER_PREFIX + item);
    try {
      localStorage.setItem(FALLBACK_FLAG_KEY, '1');
    } catch {
      // The markers stay in IndexedDB; only the automatic import on next launch is lost
    }
  }

  /**
   * Imports notes, folders and blobs saved in an earlier session that had to fall back to
   * IndexedDB (locked OPFS handles, worker load failure). Never overwrites a SQLite note.
   */
  private async recoverFallbackWrites(): Promise<void> {
    try {
      if (!localStorage.getItem(FALLBACK_FLAG_KEY)) return;
    } catch {
      return;
    }
    try {
      const keys = (
        (await this.readLegacy<IDBValidKey[]>(STORE_META, (store) => store.getAllKeys())) ?? []
      )
        .map(String)
        .filter((key) => key.startsWith(FALLBACK_MARKER_PREFIX));
      let failed = 0;
      for (const key of keys) {
        const item = key.slice(FALLBACK_MARKER_PREFIX.length);
        const id = item.slice(item.indexOf(':') + 1);
        try {
          if (item.startsWith('blob:')) {
            const value = await this.readLegacy<Uint8Array>(STORE_BLOBS, (store) => store.get(id));
            if (value) {
              const copy = new Uint8Array(value);
              await this.callWorker('saveBlob', { key: id, data: copy }, [copy.buffer]);
            }
          } else if (item.startsWith('folder:')) {
            const folder = await this.readLegacy<Folder>(STORE_FOLDERS, (store) => store.get(id));
            const current = (await this.callWorker<Folder[] | null>('loadAllFolders')) ?? [];
            if (folder && !current.some((f) => f.id === id)) {
              await this.callWorker('saveFolder', { folder });
            }
          } else if (item.startsWith('note:')) {
            const note = await this.readLegacy<NoteDocument>(STORE_NOTES, (store) => store.get(id));
            const current = note
              ? await this.callWorker<NoteDocument | null>('loadNote', { noteId: id })
              : null;
            const sameVersion =
              current?.hlc?.ts === note?.hlc?.ts && current?.hlc?.counter === note?.hlc?.counter;
            // saveNote writes metadata before pages, so an equal version may be a half-finished
            // import from a failed attempt: write it again
            if (note && (!current || (sameVersion && current.updatedAt === note.updatedAt))) {
              await this.callWorker('saveNote', { note });
            } else if (note && current && !note.deletedAt && !sameVersion) {
              await this.callWorker('saveNote', { note: copyRecoveredNote(note) });
            }
          }
          await this.writeLegacy(STORE_META, (tx) => {
            tx.objectStore(STORE_META).delete(key);
          });
        } catch (err) {
          failed++;
          logDiagnostic('error', 'storage.recovery', `Could not recover ${item}; will retry`, err);
        }
      }
      if (failed === 0) localStorage.removeItem(FALLBACK_FLAG_KEY);
      logDiagnostic(
        'info',
        'storage.recovery',
        `Recovered ${keys.length - failed} of ${keys.length} items saved in the IndexedDB fallback`
      );
    } catch (err) {
      logDiagnostic('error', 'storage.recovery', 'Fallback recovery failed; will retry', err);
    }
  }

  async pauseForLockHandoff(): Promise<void> {
    this.handoffEpoch++;
    if (!this.initPromise) return;
    // Same await depth as every save method: saves issued just before the handoff post first,
    // and an init still acquiring OPFS handles finishes so there is something to release.
    await this.init();
    if (this.backend !== 'sqlite-opfs' || !this.worker) return;
    if (!this.resumeGate) {
      let open = () => {};
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });
      this.resumeGate = { promise, open };
      this.pausedAt = Date.now();
    }
    try {
      await this.callWorker('pause');
    } catch (err) {
      this.openResumeGate();
      throw err;
    }
  }

  async resumeAfterLockHandoff(): Promise<void> {
    const epoch = this.handoffEpoch;
    if (!this.initPromise) return;
    await this.init();
    if (this.backend !== 'sqlite-opfs' || !this.worker) return;
    // The other window may still be flushing (its handles stay locked past the 350ms claim wait)
    for (let attempt = 0; ; attempt++) {
      try {
        await this.callWorker('resume');
        break;
      } catch (err) {
        if (attempt >= LOCK_RETRY_DELAYS_MS.length) throw err;
        await delay(LOCK_RETRY_DELAYS_MS[attempt]);
        if (epoch !== this.handoffEpoch) throw err;
      }
    }
    while (this.heldNotes.size > 0 && epoch === this.handoffEpoch) await this.flushHeldNotes(epoch);
    if (epoch === this.handoffEpoch) this.openResumeGate();
  }

  private holdNote(note: NoteDocument, dirtyPageIds?: string[]): Promise<void> {
    const dirty = dirtyPageIds && dirtyPageIds.length > 0 ? new Set(dirtyPageIds) : null;
    const held = this.heldNotes.get(note.id);
    if (held) {
      held.note = note;
      if (dirty && held.dirty) dirty.forEach((id) => held.dirty!.add(id));
      // A full save skips empty pages, so list them all in case one was erased while held
      else if (dirty || held.dirty) held.dirty = new Set(note.pages.map((p) => p.pageId));
      return held.done;
    }
    let settle: (err?: unknown) => void = () => {};
    const done = new Promise<void>((resolve, reject) => {
      settle = (err) => (err === undefined ? resolve() : reject(err));
    });
    this.heldNotes.set(note.id, { note, dirty, done, settle });
    return done;
  }

  private async flushHeldNotes(epoch: number): Promise<void> {
    for (const [id, held] of this.heldNotes) {
      if (epoch !== this.handoffEpoch) return;
      const { note, dirty, settle } = held;
      this.heldNotes.delete(id);
      try {
        const current = await this.callWorker<NoteDocument | null>('loadNote', { noteId: id });
        const theirs = current && current.hlc.ts !== this.heldSavedTs.get(id) ? current : null;
        if (theirs && theirs.hlc.ts > this.pausedAt) {
          // The other window edited this note meanwhile: keep both versions
          await this.callWorker('saveNote', { note: copyRecoveredNote(note) });
        } else {
          await this.callWorker('saveNote', { note, dirtyPageIds: dirty ? [...dirty] : undefined });
          this.heldSavedTs.set(id, note.hlc.ts);
        }
        settle();
      } catch (err) {
        if (epoch !== this.handoffEpoch && !this.heldNotes.has(id)) {
          // Yielded again mid-flush: keep it for the next resume
          this.heldNotes.set(id, held);
          return;
        }
        settle(err);
      }
    }
  }

  /** Reads issued while another window owns the lock (e.g. launch hydration) wait for resume. */
  private async readWorker<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (this.resumeGate) await this.waitWhilePaused();
    return await this.callWorker<T>(method, params);
  }

  private openResumeGate(): void {
    this.heldSavedTs.clear();
    this.resumeGate?.open();
    this.resumeGate = null;
  }

  /**
   * Holds writes that belong to this window only (uniquely keyed blobs, live audio chunks) until
   * it owns the OPFS lock again, instead of letting the paused worker reject and lose them.
   */
  private async waitWhilePaused(): Promise<void> {
    while (this.resumeGate) await this.resumeGate.promise;
  }

  async ensurePersistentStorage(): Promise<boolean> {
    if (this.persistRequested) return this.persistGranted;
    this.persistRequested = true;
    try {
      if (navigator.storage?.persist) {
        this.persistGranted = await navigator.storage.persist();
        return this.persistGranted;
      }
    } catch {
      // Ignore in non-supporting browsers
    }
    return false;
  }

  async getStorageHealth(): Promise<StorageHealth> {
    await this.init();
    let usageBytes = 0;
    let quotaBytes = 0;
    let persisted = this.persistGranted;
    try {
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        usageBytes = est.usage ?? 0;
        quotaBytes = est.quota ?? 0;
      }
      if (navigator.storage?.persisted) {
        persisted = await navigator.storage.persisted();
      }
    } catch {
      // ignore
    }

    let noteCount = 0;
    let blobCount = 0;
    if (this.backend === 'sqlite-opfs') {
      const stats = await this.readWorker<{ noteCount: number; blobCount: number }>('getStats');
      noteCount = stats.noteCount;
      blobCount = stats.blobCount;
    } else {
      const all = await this.loadNoteSummaries();
      noteCount = all.filter((n) => !n.deletedAt).length;
    }

    return {
      backend: this.backend,
      privateModeWarning: this.privateModeWarning,
      persisted,
      usageBytes,
      quotaBytes,
      noteCount,
      blobCount,
      migratedFromV1: this.migratedFromV1,
    };
  }

  async saveBlob(key: string, data: Uint8Array | Blob): Promise<void> {
    await this.init();
    const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data);
    if (this.backend === 'sqlite-opfs') {
      if (this.resumeGate) await this.waitWhilePaused();
      await this.callWorker('saveBlob', { key, data: bytes }, [bytes.buffer]);
      return;
    }
    await this.writeLegacy([STORE_BLOBS, STORE_META], (tx) => {
      tx.objectStore(STORE_BLOBS).put(bytes, key);
      this.markFallbackWrite(tx, `blob:${key}`);
    });
  }

  async appendBlobChunk(key: string, chunk: Uint8Array | Blob): Promise<number> {
    await this.init();
    const bytes = chunk instanceof Blob ? new Uint8Array(await chunk.arrayBuffer()) : new Uint8Array(chunk);
    if (this.backend === 'sqlite-opfs') {
      if (this.resumeGate) await this.waitWhilePaused();
      return await this.callWorker<number>('appendBlobChunk', { key, data: bytes }, [bytes.buffer]);
    }
    const existing = this.fallbackAudioStreams.get(key) ?? [];
    existing.push(bytes);
    this.fallbackAudioStreams.set(key, existing);
    const totalLen = existing.reduce((sum, b) => sum + b.byteLength, 0);
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of existing) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    await this.saveBlob(key, merged).catch((err) => {
      existing.pop(); // the recorder retries failed chunks; keeping this one would duplicate it
      throw err;
    });
    return totalLen;
  }

  async finalizeBlobStream(key: string): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      if (this.resumeGate) await this.waitWhilePaused();
      await this.callWorker('finalizeBlobStream', { key });
      return;
    }
    this.fallbackAudioStreams.delete(key);
  }

  async loadBlob(key: string): Promise<Uint8Array | null> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      return await this.readWorker<Uint8Array | null>('loadBlob', { key });
    }
    return (await this.readLegacy<Uint8Array>(STORE_BLOBS, (store) => store.get(key))) ?? null;
  }

  async deleteBlob(key: string): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      await this.callWorker('deleteBlob', { key });
      return;
    }
    await this.writeLegacy(STORE_BLOBS, (tx) => {
      tx.objectStore(STORE_BLOBS).delete(key);
    });
  }

  async saveThumbnail(pageId: string, bytes: Uint8Array): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      const copy = new Uint8Array(bytes);
      await this.callWorker('saveThumbnail', { pageId, data: copy }, [copy.buffer]);
      return;
    }
    this.fallbackThumbs.set(pageId, bytes);
  }

  async loadThumbnail(pageId: string): Promise<Uint8Array | null> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      return await this.readWorker<Uint8Array | null>('loadThumbnail', { pageId });
    }
    return this.fallbackThumbs.get(pageId) ?? null;
  }

  async saveNote(note: NoteDocument, dirtyPageIds?: string[]): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      if (this.resumeGate) return await this.holdNote(note, dirtyPageIds);
      await this.callWorker('saveNote', { note, dirtyPageIds });
      return;
    }
    await this.writeLegacy([STORE_NOTES, STORE_META], (tx) => {
      tx.objectStore(STORE_NOTES).put(note);
      this.markFallbackWrite(tx, `note:${note.id}`);
    });
  }

  async saveNoteMetadata(summary: NoteSummary): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      await this.callWorker('saveNoteMetadata', { summary });
      return;
    }
    await this.updateLegacyNote(summary.id, (existing) => ({ ...existing, ...summary }));
  }

  async savePage(noteId: string, payload: PagePayload, compact = false): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      await this.callWorker('savePage', { noteId, payload, compact });
      return;
    }
    await this.updateLegacyNote(noteId, (existing) => ({
      ...existing,
      strokesByPage: { ...existing.strokesByPage, [payload.pageId]: payload.strokes },
      textBoxesByPage: { ...existing.textBoxesByPage, [payload.pageId]: payload.textBoxes },
      imagesByPage: { ...existing.imagesByPage, [payload.pageId]: payload.images },
    }));
  }

  async updateAudioSessionCheckpoint(
    noteId: string,
    sessionId: string,
    durationMs: number,
    segments: AudioSession['segments']
  ): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      if (this.resumeGate) await this.waitWhilePaused();
      await this.callWorker('updateAudioSessionCheckpoint', {
        noteId,
        sessionId,
        durationMs,
        segments,
      });
      return;
    }
    await this.updateLegacyNote(noteId, (existing) => ({
      ...existing,
      updatedAt: Date.now(),
      audioSessions: existing.audioSessions.map((s) =>
        s.id === sessionId ? { ...s, durationMs, segments } : s
      ),
    }));
  }

  async loadNoteSummaries(): Promise<NoteSummary[]> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      return await this.readWorker<NoteSummary[]>('loadNoteSummaries');
    }
    const all = await this.loadAllNotes();
    return all.map(noteToSummary);
  }

  async loadNote(noteId: string): Promise<NoteDocument | null> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      return await this.readWorker<NoteDocument | null>('loadNote', { noteId });
    }
    return (await this.readLegacy<NoteDocument>(STORE_NOTES, (store) => store.get(noteId))) ?? null;
  }

  async loadAllNotes(): Promise<NoteDocument[]> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      return await this.readWorker<NoteDocument[]>('loadAllNotes');
    }
    const all = (await this.readLegacy<NoteDocument[]>(STORE_NOTES, (store) => store.getAll())) ?? [];

    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const expired = all.filter((n) => n.deletedAt && n.deletedAt < cutoff);
    for (const n of expired) {
      try {
        await this.hardDeleteNote(n.id);
      } catch (err) {
        // Purging needs free disk space too; it must not stop the library from loading
        logDiagnostic('warn', 'storage', 'Could not purge expired note; will retry next load', err);
      }
    }
    return all.filter((n) => !n.deletedAt || n.deletedAt >= cutoff);
  }

  async hardDeleteNote(noteId: string): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      await this.callWorker('hardDeleteNote', { noteId });
      return;
    }
    await this.writeLegacy(STORE_NOTES, (tx) => {
      tx.objectStore(STORE_NOTES).delete(noteId);
    });
  }

  async searchNoteIds(query: string): Promise<string[] | null> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      return await this.readWorker<string[] | null>('searchNoteIds', { query });
    }
    const [allNotes, allFolders] = await Promise.all([
      this.loadAllNotes(),
      this.loadAllFolders(),
    ]);
    return searchNotes(allNotes, allFolders, query).map((n) => n.id);
  }

  async runBlobGc(): Promise<number> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      return await this.callWorker<number>('runBlobGc');
    }
    return 0;
  }

  async saveFolder(folder: Folder): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      await this.callWorker('saveFolder', { folder });
      return;
    }
    await this.writeLegacy([STORE_FOLDERS, STORE_META], (tx) => {
      tx.objectStore(STORE_FOLDERS).put(folder);
      this.markFallbackWrite(tx, `folder:${folder.id}`);
    });
  }

  async loadAllFolders(): Promise<Folder[]> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      return await this.readWorker<Folder[]>('loadAllFolders');
    }
    return (await this.readLegacy<Folder[]>(STORE_FOLDERS, (store) => store.getAll())) ?? [];
  }

  async deleteFolder(folderId: string): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      await this.callWorker('deleteFolder', { folderId });
      return;
    }
    await this.writeLegacy(STORE_FOLDERS, (tx) => {
      tx.objectStore(STORE_FOLDERS).delete(folderId);
    });
  }

  async loadSettings(): Promise<AppSettings> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      const stored = await this.readWorker<Record<string, unknown> | null>('loadSettings');
      return normalizeLoadedSettings(stored);
    }
    const stored = await this.readLegacy<Record<string, unknown>>(STORE_META, (store) => store.get('settings'));
    return normalizeLoadedSettings(stored);
  }

  async saveSettings(settings: AppSettings): Promise<void> {
    await this.init();
    if (this.backend === 'sqlite-opfs') {
      await this.callWorker('saveSettings', { settings });
      return;
    }
    await this.writeLegacy(STORE_META, (tx) => {
      tx.objectStore(STORE_META).put({ ...settings, settingsVersion: 4 }, 'settings');
    });
  }
}

export const quireStorage = new QuireStorage();

/**
 * Synchronous in-memory search helper (used when filtering hydrated notes or in unit tests).
 */
export function searchNotes<T extends NoteSummary & Partial<Pick<NoteDocument, 'textBoxesByPage'>>>(
  notes: T[],
  folders: Folder[],
  query: string
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return notes;

  const folderMap = new Map<string, string>();
  for (const f of folders) {
    folderMap.set(f.id, f.name.toLowerCase());
  }

  return notes.filter((note) => {
    if (note.title.toLowerCase().includes(q)) return true;
    if (note.tags.some((t) => t.toLowerCase().includes(q))) return true;
    if (note.folderId && folderMap.get(note.folderId)?.includes(q)) return true;
    if (note.textBoxesByPage) {
      for (const boxes of Object.values(note.textBoxesByPage)) {
        if (boxes.some((b) => b.plainText.toLowerCase().includes(q))) return true;
      }
    }
    return false;
  });
}

/**
 * Computes folder nesting depth (up to 5 levels).
 */
export function getFolderDepth(folderId: string | null, folders: Folder[]): number {
  let depth = 0;
  let curr = folderId;
  const seen = new Set<string>();
  while (curr && !seen.has(curr)) {
    seen.add(curr);
    const f = folders.find((item) => item.id === curr);
    if (!f) break;
    depth++;
    curr = f.parentId;
  }
  return depth;
}

/**
 * Returns a folder and all of its nested descendant folder IDs.
 */
export function getDescendantFolderIds(rootFolderId: string, folders: Folder[]): string[] {
  const result: string[] = [rootFolderId];
  const queue: string[] = [rootFolderId];
  const seen = new Set<string>([rootFolderId]);
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const f of folders) {
      if (f.parentId === parent && !seen.has(f.id)) {
        seen.add(f.id);
        result.push(f.id);
        queue.push(f.id);
      }
    }
  }
  return result;
}
