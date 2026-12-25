import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoteSaveQueue } from '../src/engine/noteSaveQueue';
import { DEFAULT_SETTINGS, createNewNote, noteToSummary } from '../src/engine/storage';
import type { NoteDocument, VectorStroke } from '../src/types';

const KEY = 'quire-unsaved-v1:';
const stroke = (id: string, pageId: string) => ({ id, pageId, points: [] }) as unknown as VectorStroke;
const ids = (note: NoteDocument, pageId: string) => note.strokesByPage[pageId].map((s) => s.id);
const journalKeys = () => Object.keys(localStorage).filter((k) => k.startsWith(KEY));

/** Every import is a new window: the module picks its own journal key. */
const openWindow = async () => {
  vi.resetModules();
  return await import('../src/engine/saveJournal');
};

const makeStorage = (...notes: NoteDocument[]) => {
  const db = new Map(notes.map((n) => [n.id, structuredClone(n)]));
  return {
    db,
    loadNoteSummaries: vi.fn(async () => [...db.values()].map(noteToSummary)),
    loadNote: vi.fn(async (id: string) => structuredClone(db.get(id) ?? null)),
    saveNote: vi.fn(async (note: NoteDocument, _dirty?: string[]) => {
      db.set(note.id, structuredClone(note));
    }),
  };
};

describe('journal of unsaved edits', () => {
  let note: NoteDocument;
  let p1: string;
  beforeEach(() => {
    localStorage.clear();
    note = createNewNote(DEFAULT_SETTINGS, null, 'Lecture');
    p1 = note.pages[0].pageId;
    note.pages.push({ ...note.pages[0], pageId: 'p2' });
    note.strokesByPage = { [p1]: [stroke('old', p1)], p2: [stroke('other-page', 'p2')] };
  });
  afterEach(() => localStorage.clear());

  it('restores ink whose save was cut off by a reload and leaves other pages alone', async () => {
    const storage = makeStorage(note);
    const edited = structuredClone(note);
    edited.hlc.counter += 1;
    edited.strokesByPage[p1].push(stroke('new', p1));
    (await openWindow()).writeSaveJournal([{ note: edited, dirtyPageIds: [p1] }]);

    expect(await (await openWindow()).recoverSaveJournal(storage)).toBe(1);
    expect(storage.saveNote.mock.calls[0][1]).toEqual([p1]);
    const saved = storage.db.get(note.id)!;
    expect(ids(saved, p1)).toEqual(['old', 'new']);
    expect(ids(saved, 'p2')).toEqual(['other-page']);
    expect(journalKeys()).toEqual([]);
  });

  it('completes a save that stored the note details but not yet the page', async () => {
    const edited = structuredClone(note);
    edited.strokesByPage[p1].push(stroke('new', p1));
    const storage = makeStorage(note); // same clock, old ink
    (await openWindow()).writeSaveJournal([{ note: edited, dirtyPageIds: [p1] }]);
    await (await openWindow()).recoverSaveJournal(storage);
    expect(ids(storage.db.get(note.id)!, p1)).toEqual(['old', 'new']);
  });

  it('never replaces a newer stored version', async () => {
    const stale = structuredClone(note);
    stale.strokesByPage[p1] = [];
    note.hlc.ts += 1000;
    const storage = makeStorage(note);
    (await openWindow()).writeSaveJournal([{ note: stale }]);
    expect(await (await openWindow()).recoverSaveJournal(storage)).toBe(0);
    expect(storage.saveNote).not.toHaveBeenCalled();
    expect(journalKeys()).toEqual([]);
  });

  it('keeps the journal when storage fails and discards a damaged one', async () => {
    const storage = makeStorage();
    storage.saveNote.mockRejectedValueOnce(new Error('disk full'));
    (await openWindow()).writeSaveJournal([{ note }]);
    const next = await openWindow();
    expect(await next.recoverSaveJournal(storage)).toBe(0);
    expect(journalKeys()).toHaveLength(1);
    expect(await next.recoverSaveJournal(storage)).toBe(1);
    localStorage.setItem(`${KEY}bad`, '{oops');
    expect(await next.recoverSaveJournal(storage)).toBe(0);
    expect(journalKeys()).toEqual([]);
  });

  it('clears only its own entries', async () => {
    const a = await openWindow();
    const b = await openWindow();
    a.writeSaveJournal([{ note }]);
    b.writeSaveJournal([{ note }]);
    b.clearSaveJournal();
    expect(journalKeys()).toHaveLength(1);
  });
});

describe('NoteSaveQueue.unsaved', () => {
  it('covers writes in progress together with newer edits, until storage confirms them', async () => {
    let finish = () => {};
    const queue = new NoteSaveQueue(() => new Promise<void>((r) => (finish = r)), vi.fn());
    const note = createNewNote(DEFAULT_SETTINGS, null, 'v1');
    queue.enqueue(note, ['a'], true);
    queue.enqueue({ ...note, title: 'v2' }, ['b']);
    expect(queue.unsaved()).toEqual([
      { note: expect.objectContaining({ title: 'v2' }), dirtyPageIds: ['a', 'b'] },
    ]);
    const first = finish;
    const flushed = queue.flush();
    first();
    finish();
    await flushed;
    expect(queue.unsaved()).toEqual([]);
  });
});
