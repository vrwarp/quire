import type { HLC, NoteDocument, NoteSummary, PagePayload } from '../types';
import { logDiagnostic } from './diagnostics';
import { noteToSummary } from './storage';

/**
 * Last-moment copy of edits that storage has not confirmed yet.
 *
 * Reloading or killing the page terminates the storage worker together with any write still queued
 * in it, so ink from the last moments would be gone. localStorage is written synchronously and
 * survives that. It only ever holds the few pages that are still owed when the page is hidden.
 */
const KEY_PREFIX = 'quire-unsaved-v1:';
/** localStorage holds about 5 MB per origin, and the write blocks the page that is going away. */
const MAX_CHARS = 2_000_000;

export interface UnsavedNote {
  note: NoteDocument;
  /** `undefined` means every page is owed. */
  dirtyPageIds?: string[];
}

interface JournalEntry {
  summary: NoteSummary;
  full: boolean;
  pages: PagePayload[];
}

interface JournalStorage {
  loadNoteSummaries(): Promise<NoteSummary[]>;
  loadNote(noteId: string): Promise<NoteDocument | null>;
  saveNote(note: NoteDocument, dirtyPageIds?: string[]): Promise<void>;
}

// Per window: two windows must not overwrite or clear each other's entries
const ownKey = `${KEY_PREFIX}${Math.random().toString(36).slice(2)}`;
let written = false;

export function writeSaveJournal(unsaved: UnsavedNote[]): void {
  if (unsaved.length === 0) {
    clearSaveJournal();
    return;
  }
  try {
    const entries = unsaved.map(({ note, dirtyPageIds }): JournalEntry => ({
      summary: noteToSummary(note),
      full: dirtyPageIds === undefined,
      pages: (dirtyPageIds ?? note.pages.map((p) => p.pageId)).map((pageId) => ({
        pageId,
        strokes: note.strokesByPage[pageId] ?? [],
        textBoxes: note.textBoxesByPage[pageId] ?? [],
        images: note.imagesByPage[pageId] ?? [],
      })),
    }));
    const json = JSON.stringify(entries);
    if (json.length > MAX_CHARS) return;
    localStorage.setItem(ownKey, json);
    written = true;
  } catch {
    // Storage blocked or full: the regular save is still under way
  }
}

export function clearSaveJournal(): void {
  if (!written) return;
  written = false;
  try {
    localStorage.removeItem(ownKey);
  } catch {
    // Storage blocked
  }
}

function isNewer(a: HLC, b: HLC): boolean {
  return a.ts > b.ts || (a.ts === b.ts && a.counter > b.counter);
}

/** Stores edits left behind by a window that was closed too early. Returns how many notes changed. */
export async function recoverSaveJournal(storage: JournalStorage): Promise<number> {
  let keys: string[];
  try {
    keys = Object.keys(localStorage).filter((k) => k.startsWith(KEY_PREFIX) && k !== ownKey);
  } catch {
    return 0;
  }
  if (keys.length === 0) return 0;

  let recovered = 0;
  for (const key of keys) {
    let entries: JournalEntry[];
    try {
      entries = JSON.parse(localStorage.getItem(key) ?? '[]') as JournalEntry[];
      if (!Array.isArray(entries)) throw new Error('not a list');
    } catch (err) {
      logDiagnostic('warn', 'storage', 'Discarded a damaged journal of unsaved edits', err);
      localStorage.removeItem(key);
      continue;
    }
    try {
      const stored = await storage.loadNoteSummaries();
      for (const { summary, full, pages } of entries) {
        const existing = stored.find((n) => n.id === summary.id);
        // Equal clocks still need the write: note details are stored before the pages
        if (existing && isNewer(existing.hlc, summary.hlc)) continue;
        const base = existing ? await storage.loadNote(summary.id) : null;
        const note: NoteDocument = {
          ...summary,
          strokesByPage: { ...base?.strokesByPage },
          textBoxesByPage: { ...base?.textBoxesByPage },
          imagesByPage: { ...base?.imagesByPage },
        };
        for (const page of pages) {
          note.strokesByPage[page.pageId] = page.strokes;
          note.textBoxesByPage[page.pageId] = page.textBoxes;
          note.imagesByPage[page.pageId] = page.images;
        }
        await storage.saveNote(note, full ? undefined : pages.map((p) => p.pageId));
        recovered++;
      }
      localStorage.removeItem(key);
    } catch (err) {
      // Keep the journal: the next launch tries again
      logDiagnostic('error', 'storage', 'Could not restore edits from the previous session', err);
    }
  }
  return recovered;
}
