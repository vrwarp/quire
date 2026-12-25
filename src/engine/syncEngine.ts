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
  const { ts, counter } = readHLC(prev);
  if (now > ts) {
    return { ts: now, counter: 0, deviceId };
  }
  return { ts, counter: counter + 1, deviceId };
}

/** Clocks come from imported archives and old databases: they can be missing or malformed. */
function readHLC(hlc: Partial<HLC> | null | undefined): HLC {
  return {
    ts: Number.isFinite(hlc?.ts) ? hlc!.ts! : 0,
    counter: Number.isFinite(hlc?.counter) ? hlc!.counter! : 0,
    deviceId: typeof hlc?.deviceId === 'string' ? hlc.deviceId : 'unknown',
  };
}

export interface SyncMergeResult {
  merged: NoteDocument;
  conflictCopy: NoteDocument | null;
}

function collectContentIds(note: NoteDocument): Set<string> {
  const ids = new Set<string>();
  for (const { pageId } of note.pages) {
    for (const s of note.strokesByPage?.[pageId] ?? []) ids.add(s.id);
    for (const b of note.textBoxesByPage?.[pageId] ?? []) ids.add(b.id);
    for (const i of note.imagesByPage?.[pageId] ?? []) ids.add(i.id);
  }
  return ids;
}

function hasContentMissingFrom(note: NoteDocument, other: NoteDocument): boolean {
  const otherPageIds = new Set(other.pages.map((p) => p.pageId));
  let otherIds: Set<string> | null = null;
  const missing = (items?: Array<{ id: string }>, otherItems?: Array<{ id: string }>): boolean => {
    for (let i = 0; i < (items?.length ?? 0); i++) {
      // Usual case: unchanged page, or one side only appended. No id set needed.
      if (otherItems?.[i]?.id === items![i].id) continue;
      otherIds ??= collectContentIds(other);
      if (!otherIds.has(items![i].id)) return true;
    }
    return false;
  };
  return note.pages.some(({ pageId }) => {
    const shared = otherPageIds.has(pageId) ? other : null;
    return (
      missing(note.strokesByPage?.[pageId], shared?.strokesByPage?.[pageId]) ||
      missing(note.textBoxesByPage?.[pageId], shared?.textBoxesByPage?.[pageId]) ||
      missing(note.imagesByPage?.[pageId], shared?.imagesByPage?.[pageId])
    );
  });
}

export function mergeNoteVersions(local: NoteDocument, remote: NoteDocument): SyncMergeResult {
  const localHlc = readHLC(local.hlc);
  const remoteHlc = readHLC(remote.hlc);
  // Take the newer version, unless that would silently drop ink, text or images: either content
  // stored on this device, or content that only the other device's older version has.
  // An identical clock means identical content, unless a page was lost on this device: then the
  // backup is the only good version left.
  const sameVersion =
    remoteHlc.ts === localHlc.ts &&
    remoteHlc.counter === localHlc.counter &&
    remoteHlc.deviceId === localHlc.deviceId;
  const remoteIsNewer = sameVersion
    ? hasContentMissingFrom(remote, local)
    : remoteHlc.ts > localHlc.ts ||
      (remoteHlc.ts === localHlc.ts && remoteHlc.counter > localHlc.counter);
  const losesContent = remoteIsNewer
    ? hasContentMissingFrom(local, remote)
    : localHlc.deviceId !== remoteHlc.deviceId && hasContentMissingFrom(remote, local);

  if (!losesContent) {
    return { merged: remoteIsNewer ? remote : local, conflictCopy: null };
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
    title: `${remote.title} — Conflict Copy [${remoteHlc.deviceId.slice(0, 8)}, ${dateLabel}]`,
    updatedAt: Date.now(),
    hlc: tickHLC(local.hlc),
  };

  return { merged: local, conflictCopy };
}

/**
 * Gives every page of `note` a new id. Storage keys page files by `pageId` alone, so a copy saved
 * under the original ids would overwrite the original's ink, and deleting it would delete that
 * note's pages. Ink points are shared, not cloned.
 */
export function withFreshPageIds(note: NoteDocument): NoteDocument {
  const copy: NoteDocument = { ...note, strokesByPage: {}, textBoxesByPage: {}, imagesByPage: {} };
  copy.pages = note.pages.map((page) => {
    const pageId = createId('pg');
    copy.strokesByPage[pageId] = (note.strokesByPage?.[page.pageId] ?? []).map((s) => ({ ...s, pageId }));
    copy.textBoxesByPage[pageId] = (note.textBoxesByPage?.[page.pageId] ?? []).map((b) => ({ ...b, pageId }));
    copy.imagesByPage[pageId] = (note.imagesByPage?.[page.pageId] ?? []).map((i) => ({ ...i, pageId }));
    return { ...page, pageId };
  });
  return copy;
}
