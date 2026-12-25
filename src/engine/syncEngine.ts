import type { HLC, NoteDocument } from '../types';
import { createId, getDeviceId } from './storage';

/**
 * Local-First Delta Sync & Non-Destructive Conflict Resolution Engine (FR-SYN-01, CUJ 6).
 *
 * - Uses Hybrid Logical Clocks (HLC) to detect causal divergence across offline devices.
 * - Never silently overwrites user ink: if two devices edited the same note offline,
 *   produces a clearly labeled conflict copy ("Note Name — Conflict Copy [Device, Date]")
 *   while preserving both versions intact.
 */

export function tickHLC(prev: HLC, now = Date.now()): HLC {
  const deviceId = getDeviceId();
  if (now > prev.ts) {
    return { ts: now, counter: 0, deviceId };
  }
  return { ts: prev.ts, counter: prev.counter + 1, deviceId };
}

export interface SyncMergeResult {
  merged: NoteDocument;
  conflictCopy: NoteDocument | null;
}

/** True when some shared page has ink on each side that the other side lacks. */
function hasDivergedPage(local: NoteDocument, remote: NoteDocument): boolean {
  const remotePageIds = new Set(remote.pages.map((p) => p.pageId));
  for (const { pageId } of local.pages) {
    if (!remotePageIds.has(pageId)) continue;
    const localStrokes = local.strokesByPage[pageId] ?? [];
    const remoteStrokes = remote.strokesByPage[pageId] ?? [];

    // Usual case: unchanged page, or one side only appended. No id sets needed.
    const sharedLen = Math.min(localStrokes.length, remoteStrokes.length);
    let i = 0;
    while (i < sharedLen && localStrokes[i].id === remoteStrokes[i].id) i++;
    if (i === sharedLen) continue;

    const remoteIds = new Set(remoteStrokes.map((s) => s.id));
    if (!localStrokes.some((s) => !remoteIds.has(s.id))) continue;
    const localIds = new Set(localStrokes.map((s) => s.id));
    if (remoteStrokes.some((s) => !localIds.has(s.id))) return true;
  }
  return false;
}

export function mergeNoteVersions(local: NoteDocument, remote: NoteDocument): SyncMergeResult {
  // Identical HLC -> no-op
  if (
    local.hlc.ts === remote.hlc.ts &&
    local.hlc.counter === remote.hlc.counter &&
    local.hlc.deviceId === remote.hlc.deviceId
  ) {
    return { merged: local, conflictCopy: null };
  }

  // Same device or strict linear progression with identical page stroke counts -> fast-forward newer
  const hasConcurrentPageConflict =
    local.hlc.deviceId !== remote.hlc.deviceId && hasDivergedPage(local, remote);

  if (!hasConcurrentPageConflict) {
    const winner =
      remote.hlc.ts > local.hlc.ts ||
      (remote.hlc.ts === local.hlc.ts && remote.hlc.counter > local.hlc.counter)
        ? remote
        : local;
    return { merged: winner, conflictCopy: null };
  }

  // Non-destructive conflict copy creation (CUJ 6)
  const dateLabel = new Date(remote.updatedAt).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
  // Shares page data with `remote`: notes are immutable, and deep-cloning every ink point here
  // stalled the main thread right before saveNote clones it again for the worker.
  const conflictCopy: NoteDocument = {
    ...remote,
    id: createId('note'),
    title: `${remote.title} — Conflict Copy [${remote.hlc.deviceId.slice(0, 8)}, ${dateLabel}]`,
    updatedAt: Date.now(),
    hlc: tickHLC(local.hlc),
  };

  return { merged: local, conflictCopy };
}

/**
 * The same note with new page ids. Storage keys page files by `pageId` alone, so a conflict copy
 * saved under the original ids would overwrite the local note's ink, and deleting it would delete
 * that note's pages. Ink points are shared, not cloned.
 */
export function withNewPageIds(note: NoteDocument): NoteDocument {
  const newIds = new Map(note.pages.map((p) => [p.pageId, createId('pg')]));
  const rekey = <T extends { pageId: string }>(byPage: Record<string, T[]>): Record<string, T[]> => {
    const out: Record<string, T[]> = {};
    for (const [oldId, pageId] of newIds) {
      out[pageId] = (byPage[oldId] ?? []).map((item) => ({ ...item, pageId }));
    }
    return out;
  };
  return {
    ...note,
    pages: note.pages.map((p) => ({ ...p, pageId: newIds.get(p.pageId)! })),
    strokesByPage: rekey(note.strokesByPage),
    textBoxesByPage: rekey(note.textBoxesByPage),
    imagesByPage: rekey(note.imagesByPage),
  };
}
