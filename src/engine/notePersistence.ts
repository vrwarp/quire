import type { NoteDocument, NoteSummary } from '../types';

/**
 * Pages whose ink, text boxes or images changed between two versions of a note. Versions are
 * immutable and share untouched page arrays, so a reference check per page is enough.
 */
export function diffDirtyPageIds(prev: NoteDocument, next: NoteDocument): string[] {
  const dirty: string[] = [];
  for (const { pageId } of next.pages) {
    if (
      prev.strokesByPage[pageId] !== next.strokesByPage[pageId] ||
      prev.textBoxesByPage[pageId] !== next.textBoxesByPage[pageId] ||
      prev.imagesByPage[pageId] !== next.imagesByPage[pageId]
    ) {
      dirty.push(pageId);
    }
  }
  return dirty;
}

/** Merges dirty page sets of coalesced saves. `null` means "write every page". */
export function mergeDirtyPages(
  a: ReadonlySet<string> | null,
  b: ReadonlySet<string> | null
): Set<string> | null {
  return a && b ? new Set([...a, ...b]) : null;
}

/** True when two summaries of the same note differ at most in `updatedAt` / `hlc`. */
export function differsOnlyInClock(a: NoteSummary, b: NoteSummary): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.folderId === b.folderId &&
    a.tags === b.tags &&
    a.isFavorite === b.isFavorite &&
    a.scrollDirection === b.scrollDirection &&
    a.createdAt === b.createdAt &&
    (a.deletedAt ?? null) === (b.deletedAt ?? null) &&
    a.pages === b.pages &&
    a.audioSessions === b.audioSessions
  );
}
