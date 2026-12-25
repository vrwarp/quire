import type { NoteDocument, NoteSummary } from '../types';
import type { UnsavedNote } from './saveJournal';

const SAVE_DEBOUNCE_MS = 180;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 30_000;

interface PendingSave {
  note: NoteDocument;
  /** `undefined` means every page must be written. */
  dirtyPageIds?: Set<string>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Debounced per-note save queue.
 *
 * Only dirty pages are written, so a write that fails has to stay owed: later saves of the same
 * note cover other pages and would otherwise leave the failed page's ink in memory only.
 */
export class NoteSaveQueue {
  private pending = new Map<string, PendingSave>();
  /** Newest document handed to storage per note, so a failed write never requeues an older version. */
  private inFlight = new Map<
    string,
    { note: NoteDocument; writes: number; dirtyPageIds?: Set<string> }
  >();
  private writes = new Set<Promise<void>>();
  private consecutiveFailures = 0;
  private suspended = false;

  private readonly write: (note: NoteDocument, dirtyPageIds?: string[]) => Promise<void>;
  private readonly onError: (err: unknown) => void;

  constructor(
    write: (note: NoteDocument, dirtyPageIds?: string[]) => Promise<void>,
    onError: (err: unknown) => void
  ) {
    this.write = write;
    this.onError = onError;
  }

  /** Without `dirtyPageIds` every page is written; an empty list writes the note's details only. */
  enqueue(note: NoteDocument, dirtyPageIds?: string[], immediate = false): void {
    const dirty = dirtyPageIds && new Set(dirtyPageIds);
    this.merge(note, dirty, SAVE_DEBOUNCE_MS);
    if (immediate) this.dispatch(note.id);
  }

  /** Writes everything owed now. Resolves once every write has settled (failed ones stay queued). */
  async flush(): Promise<void> {
    for (const id of this.pending.keys()) this.dispatch(id);
    await Promise.all(this.writes);
  }

  /** Holds writes back while another window owns storage; edits stay queued until `resume`. */
  suspend(): void {
    this.suspended = true;
  }

  resume(): void {
    this.suspended = false;
    void this.flush();
  }

  pendingNotes(): NoteDocument[] {
    return [...this.pending.values()].map((entry) => entry.note);
  }

  /** Everything storage has not confirmed yet, writes in progress included. */
  unsaved(): UnsavedNote[] {
    const ids = new Set([...this.inFlight.keys(), ...this.pending.keys()]);
    return [...ids].map((id) => {
      const owed = [this.inFlight.get(id), this.pending.get(id)].filter((e) => e !== undefined);
      return {
        note: owed[owed.length - 1].note,
        dirtyPageIds: owed.every((e) => e.dirtyPageIds)
          ? [...new Set(owed.flatMap((e) => [...e.dirtyPageIds!]))]
          : undefined,
      };
    });
  }

  cancel(noteId: string): void {
    clearTimeout(this.pending.get(noteId)?.timer);
    this.pending.delete(noteId);
    this.inFlight.delete(noteId);
  }

  /** Applies a metadata-only change to documents not stored yet, so their write cannot undo it. */
  patchMetadata(summary: NoteSummary): void {
    const pending = this.pending.get(summary.id);
    if (pending) pending.note = { ...pending.note, ...summary };
    const slot = this.inFlight.get(summary.id);
    if (slot) slot.note = { ...slot.note, ...summary };
  }

  /** The document still owed to storage, if any: it is newer than the stored copy. */
  getPending(noteId: string): NoteDocument | null {
    return this.pending.get(noteId)?.note ?? null;
  }

  private merge(note: NoteDocument, dirty: Set<string> | undefined, delayMs: number): void {
    const prev = this.pending.get(note.id);
    clearTimeout(prev?.timer);
    let dirtyPageIds = dirty;
    if (prev && dirty) {
      dirtyPageIds = prev.dirtyPageIds ? new Set([...prev.dirtyPageIds, ...dirty]) : undefined;
    }
    const timer = setTimeout(() => this.dispatch(note.id), delayMs);
    this.pending.set(note.id, { note, dirtyPageIds, timer });
  }

  private dispatch(noteId: string): void {
    const entry = this.pending.get(noteId);
    if (!entry || this.suspended) return;
    clearTimeout(entry.timer);
    this.pending.delete(noteId);

    const dirty = entry.dirtyPageIds;
    const slot = this.inFlight.get(noteId) ?? { note: entry.note, writes: 0, dirtyPageIds: dirty };
    slot.note = entry.note;
    slot.writes++;
    slot.dirtyPageIds =
      dirty && slot.dirtyPageIds ? new Set([...slot.dirtyPageIds, ...dirty]) : undefined;
    this.inFlight.set(noteId, slot);

    const done = this.write(entry.note, dirty ? [...dirty] : undefined)
      .then(
        () => {
          this.consecutiveFailures = 0;
        },
        (err) => {
          // A cancelled note (permanently deleted) must not be written back
          if (this.inFlight.get(noteId) === slot) {
            const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** this.consecutiveFailures++);
            const newer = this.pending.get(noteId)?.note ?? slot.note;
            this.merge(newer, dirty, delay);
          }
          this.onError(err);
        }
      )
      .then(() => {
        slot.writes--;
        if (slot.writes === 0 && this.inFlight.get(noteId) === slot) this.inFlight.delete(noteId);
        this.writes.delete(done);
      });
    this.writes.add(done);
  }
}
