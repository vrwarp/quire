import { describe, expect, it } from 'vitest';
import type { NoteDocument, TextBoxItem } from '../src/types';
import { DEFAULT_SETTINGS, createBlankPage, createNewNote, noteToSummary } from '../src/engine/storage';
import {
  diffDirtyPageIds,
  differsOnlyInClock,
  mergeDirtyPages,
} from '../src/engine/notePersistence';

function makeNote(pageCount: number): NoteDocument {
  const note = createNewNote(DEFAULT_SETTINGS, null);
  const pages = Array.from({ length: pageCount }, (_, i) =>
    createBlankPage('lined', 'light', `a${i}`)
  );
  return {
    ...note,
    pages,
    strokesByPage: Object.fromEntries(pages.map((p) => [p.pageId, []])),
    textBoxesByPage: Object.fromEntries(pages.map((p) => [p.pageId, []])),
    imagesByPage: Object.fromEntries(pages.map((p) => [p.pageId, []])),
  };
}

describe('note persistence dirty tracking', () => {
  it('reports no dirty pages for metadata, template, reorder and page-removal edits', () => {
    const note = makeNote(4);
    expect(diffDirtyPageIds(note, { ...note, title: 'Renamed', tags: ['x'] })).toEqual([]);
    expect(diffDirtyPageIds(note, { ...note, pages: [...note.pages].reverse() })).toEqual([]);
    expect(diffDirtyPageIds(note, { ...note, pages: note.pages.slice(1) })).toEqual([]);
    expect(
      diffDirtyPageIds(note, {
        ...note,
        pages: note.pages.map((p) => ({
          ...p,
          source: { kind: 'template' as const, template: 'grid' as const, theme: 'dark' as const },
        })),
      })
    ).toEqual([]);
  });

  it('reports exactly the pages whose content changed, including emptied and added ones', () => {
    const note = makeNote(300);
    const [first, second] = note.pages;
    const box = { id: 'txt_1', plainText: 'hi' } as TextBoxItem;
    const withBox: NoteDocument = {
      ...note,
      textBoxesByPage: { ...note.textBoxesByPage, [second.pageId]: [box] },
    };
    expect(diffDirtyPageIds(note, withBox)).toEqual([second.pageId]);

    const emptied: NoteDocument = {
      ...withBox,
      textBoxesByPage: { ...withBox.textBoxesByPage, [second.pageId]: [] },
    };
    expect(diffDirtyPageIds(withBox, emptied)).toEqual([second.pageId]);

    const added = createBlankPage('blank', 'light', 'zz');
    const withPage: NoteDocument = {
      ...note,
      pages: [first, added, ...note.pages.slice(1)],
      strokesByPage: { ...note.strokesByPage, [added.pageId]: [] },
    };
    expect(diffDirtyPageIds(note, withPage)).toEqual([added.pageId]);
  });

  it('never narrows a coalesced full save to individual pages', () => {
    expect(mergeDirtyPages(null, new Set(['a']))).toBeNull();
    expect(mergeDirtyPages(new Set(['a']), null)).toBeNull();
    expect(mergeDirtyPages(new Set(['a']), new Set(['b']))).toEqual(new Set(['a', 'b']));
    expect(mergeDirtyPages(new Set(), new Set())).toEqual(new Set());
  });

  it('treats only updatedAt / hlc changes as clock-only', () => {
    const note = makeNote(2);
    const base = noteToSummary(note);
    const stroked = noteToSummary({
      ...note,
      updatedAt: note.updatedAt + 5,
      hlc: { ts: 9, counter: 1, deviceId: 'd' },
      strokesByPage: { ...note.strokesByPage },
    });
    expect(differsOnlyInClock(base, stroked)).toBe(true);
    for (const change of [
      { title: 'x' },
      { folderId: 'f' },
      { tags: ['t'] },
      { isFavorite: true },
      { deletedAt: 1 },
      { pages: [...note.pages] },
      { audioSessions: [] },
    ]) {
      expect(differsOnlyInClock(base, { ...stroked, ...change })).toBe(false);
    }
  });
});
