import {
  DriveAuthError,
  DriveClient,
  DriveHttpError,
  buildConnectUrl,
  createTokenProvider,
  disconnectBroker,
  fetchBrokerStatus,
} from './driveApi';
import {
  runBackup,
  runRestore,
  type BackupProgress,
  type BackupResult,
  type BackupStorage,
  type DriveStore,
  type RestoreResult,
} from './driveBackup';
import { logDiagnostic } from './diagnostics';
import { quireStorage } from './storage';
import type { NoteDocument } from '../types';

/**
 * Decides *when* Google Drive backup runs and tracks what the UI needs to show.
 *
 *  - A change schedules a backup after a quiet period, so uploads happen when the pen is down.
 *  - A page going to the background flushes straight away (iPadOS suspends hidden pages).
 *  - Failures retry with backoff and again when the device comes back online.
 *  - An expired or revoked grant stops the loop and surfaces "Reconnect".
 */

export type DriveConnection = 'unknown' | 'disconnected' | 'connected' | 'reauth';

export interface DriveSyncState {
  connection: DriveConnection;
  activity: 'idle' | 'backup' | 'restore';
  progress: BackupProgress | null;
  /** Local edits that have not reached Drive yet. */
  pendingChanges: boolean;
  lastResult: BackupResult | null;
  lastError: string | null;
}

/** What the app shell provides to the controller. */
export interface DriveSyncHost {
  isAutoBackupEnabled(): boolean;
  /** False while another tab owns the database or the library has not loaded yet. */
  canRun(): boolean;
  /** Blobs still being written, e.g. the audio of a recording in progress. */
  getSkipBlobKeys(): ReadonlySet<string>;
  /** Push debounced note saves to storage before the library is read. */
  flushPendingSaves(): void;
  onBackupFinished(result: BackupResult, at: number): void;
  onAccountEmail(email: string | null): void;
}

export interface DriveSyncDeps {
  storage: BackupStorage;
  drive: DriveStore & { accountEmail(): Promise<string | null> };
  fetchStatus: () => Promise<{ connected: boolean }>;
  disconnect: () => Promise<void>;
  packNote: (note: NoteDocument) => Promise<Uint8Array>;
  importArchive: (bytes: Uint8Array) => Promise<{ importedNotes: number; conflictCopies: number }>;
  navigate: (url: string) => void;
  isOnline: () => boolean;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
}

export const AUTO_BACKUP_QUIET_MS = 15_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;

function describeError(err: unknown): string {
  if (err instanceof DriveHttpError && err.reason === 'storageQuotaExceeded') {
    return 'Your Google Drive storage is full.';
  }
  if (err instanceof TypeError) return 'No connection to Google Drive. Will retry when online.';
  return (err as Error)?.message ?? String(err);
}

export class DriveSyncController {
  private state: DriveSyncState = {
    connection: 'unknown',
    activity: 'idle',
    progress: null,
    pendingChanges: false,
    lastResult: null,
    lastError: null,
  };
  private readonly listeners = new Set<(state: DriveSyncState) => void>();
  private host: DriveSyncHost | null = null;
  private timer = 0;
  private retryDelayMs = RETRY_BASE_MS;
  private running: Promise<BackupResult | null> | null = null;
  private rerunRequested = false;
  private readonly deps: DriveSyncDeps;

  constructor(deps: DriveSyncDeps) {
    this.deps = deps;
  }

  getState(): DriveSyncState {
    return this.state;
  }

  subscribe(listener: (state: DriveSyncState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(patch: Partial<DriveSyncState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  attach(host: DriveSyncHost): void {
    this.host = host;
  }

  /** Asks the broker whether this device holds a Drive session. */
  async refreshConnection(): Promise<DriveConnection> {
    try {
      const { connected } = await this.deps.fetchStatus();
      // A known-expired grant stays "reauth" until the user reconnects.
      if (connected && this.state.connection !== 'reauth') this.update({ connection: 'connected' });
      else if (!connected) this.update({ connection: 'disconnected' });
    } catch (err) {
      logDiagnostic('warn', 'drive', 'Could not check Google Drive connection', err);
    }
    return this.state.connection;
  }

  /** Called once the OAuth redirect lands back in the app with `?drive=connected`. */
  async completeConnect(): Promise<void> {
    this.update({ connection: 'connected', lastError: null });
    try {
      this.host?.onAccountEmail(await this.deps.drive.accountEmail());
    } catch (err) {
      this.handleFailure(err);
    }
    this.update({ pendingChanges: true });
    void this.backupNow();
  }

  /** Leaves the app for Google's consent screen. */
  connect(returnPath: string): void {
    this.host?.flushPendingSaves();
    this.deps.navigate(buildConnectUrl(returnPath));
  }

  async disconnect(): Promise<void> {
    this.clearSchedule();
    await this.deps.disconnect();
    this.host?.onAccountEmail(null);
    this.update({ connection: 'disconnected', pendingChanges: false, lastError: null, lastResult: null });
  }

  /** A note, folder or attachment changed locally. */
  notifyLocalChange(): void {
    if (this.state.connection !== 'connected') return;
    if (!this.state.pendingChanges) this.update({ pendingChanges: true });
    if (this.host?.isAutoBackupEnabled()) this.schedule(AUTO_BACKUP_QUIET_MS);
  }

  /** The page is being hidden or the network came back: do not wait out the quiet period. */
  flushSoon(): void {
    if (this.state.connection !== 'connected' || !this.state.pendingChanges) return;
    if (!this.host?.isAutoBackupEnabled()) return;
    this.clearSchedule();
    void this.backupNow();
  }

  private schedule(delayMs: number): void {
    this.clearSchedule();
    this.timer = this.deps.setTimer(() => {
      this.timer = 0;
      void this.backupNow();
    }, delayMs);
  }

  private clearSchedule(): void {
    if (this.timer) this.deps.clearTimer(this.timer);
    this.timer = 0;
  }

  private handleFailure(err: unknown): void {
    if (err instanceof DriveAuthError) {
      this.clearSchedule();
      this.update({
        connection: err.code === 'reauth_required' ? 'reauth' : 'disconnected',
        lastError: err.message,
      });
      return;
    }
    logDiagnostic('error', 'drive', 'Google Drive backup failed', err);
    this.update({ lastError: describeError(err) });
  }

  /** Runs a backup now; concurrent callers share one run and a follow-up run picks up late edits. */
  backupNow(): Promise<BackupResult | null> {
    if (this.running) {
      this.rerunRequested = true;
      return this.running;
    }
    if (this.state.activity !== 'idle' || this.state.connection !== 'connected') {
      return Promise.resolve(null);
    }
    if (!this.host?.canRun() || !this.deps.isOnline()) {
      if (this.state.pendingChanges && this.host?.isAutoBackupEnabled()) this.schedule(this.retryDelayMs);
      return Promise.resolve(null);
    }

    this.clearSchedule();
    this.host.flushPendingSaves();
    this.update({ activity: 'backup', progress: null, lastError: null });

    this.running = (async () => {
      try {
        const result = await runBackup({
          drive: this.deps.drive,
          storage: this.deps.storage,
          packNote: this.deps.packNote,
          skipBlobKeys: this.host!.getSkipBlobKeys(),
          onProgress: (progress) => this.update({ progress }),
          now: this.deps.now,
        });
        this.retryDelayMs = RETRY_BASE_MS;
        const clean = result.failures.length === 0;
        this.update({
          lastResult: result,
          pendingChanges: !clean,
          lastError: clean
            ? null
            : `${result.failures.length} item${result.failures.length === 1 ? '' : 's'} could not be backed up (${result.failures[0].message}).`,
        });
        if (clean) this.host?.onBackupFinished(result, this.deps.now());
        return result;
      } catch (err) {
        this.handleFailure(err);
        return null;
      } finally {
        this.running = null;
        this.update({ activity: 'idle', progress: null });
        this.afterRun();
      }
    })();
    return this.running;
  }

  private afterRun(): void {
    if (this.state.connection !== 'connected' || !this.host?.isAutoBackupEnabled()) {
      this.rerunRequested = false;
      return;
    }
    if (this.rerunRequested) {
      this.rerunRequested = false;
      this.schedule(AUTO_BACKUP_QUIET_MS);
    } else if (this.state.pendingChanges) {
      // Something failed: try again later, backing off while it keeps failing.
      this.schedule(this.retryDelayMs);
      this.retryDelayMs = Math.min(RETRY_MAX_MS, this.retryDelayMs * 2);
    }
  }

  /** Downloads whatever Drive has that this device lacks and merges it into the library. */
  async restoreNow(): Promise<RestoreResult | null> {
    if (this.state.connection !== 'connected' || this.state.activity !== 'idle') return null;
    if (this.running) await this.running;
    if (!this.host?.canRun()) return null;
    this.clearSchedule();
    this.host.flushPendingSaves();
    this.update({ activity: 'restore', progress: null, lastError: null });
    try {
      const result = await runRestore({
        drive: this.deps.drive,
        storage: this.deps.storage,
        importArchive: this.deps.importArchive,
        onProgress: (progress) => this.update({ progress }),
      });
      if (result.failures.length > 0) {
        this.update({
          lastError: `${result.failures.length} item${result.failures.length === 1 ? '' : 's'} could not be restored (${result.failures[0].message}).`,
        });
      }
      return result;
    } catch (err) {
      this.handleFailure(err);
      return null;
    } finally {
      this.update({ activity: 'idle', progress: null });
    }
  }
}

let singleton: DriveSyncController | null = null;

/** The app-wide controller, wired to the real broker, Drive API and local storage. */
export function getDriveSync(): DriveSyncController {
  if (singleton) return singleton;
  const drive = new DriveClient({ getToken: createTokenProvider() });
  singleton = new DriveSyncController({
    storage: quireStorage,
    drive,
    fetchStatus: () => fetchBrokerStatus(),
    disconnect: () => disconnectBroker(),
    packNote: async (note) => {
      const { exportNoteToQuireBundle } = await import('./exportEngine');
      return exportNoteToQuireBundle(note, undefined, { includeBlobs: false });
    },
    importArchive: async (bytes) => {
      const { importQuireArchive } = await import('./exportEngine');
      const summary = await importQuireArchive(bytes);
      return {
        importedNotes: summary.importedNotes.length,
        conflictCopies: summary.conflictCopies.length,
      };
    },
    navigate: (url) => window.location.assign(url),
    isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
    now: Date.now,
    setTimer: (fn, ms) => window.setTimeout(fn, ms),
    clearTimer: (id) => window.clearTimeout(id),
  });
  return singleton;
}
