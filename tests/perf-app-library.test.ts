import { describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { NoteCardList, sameSidebarNotes } from '../src/app';
import type { NoteSummary } from '../src/types';

function summary(id: string, patch: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id,
    title: `Note ${id}`,
    folderId: null,
    tags: ['a', 'b'],
    isFavorite: false,
    scrollDirection: 'vertical',
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    pages: [],
    audioSessions: [],
    hlc: { ts: 1, counter: 0, deviceId: 'local' },
    ...patch,
  };
}

describe('sameSidebarNotes', () => {
  const base = [summary('1'), summary('2'), summary('3')];
  const withSecond = (patch: Partial<NoteSummary>) => [base[0], summary('2', patch), base[2]];

  it('ignores what a stroke commit changes', () => {
    expect(
      sameSidebarNotes(base, withSecond({ updatedAt: 99, hlc: { ts: 99, counter: 3, deviceId: 'x' } }))
    ).toBe(true);
  });

  it('notices everything the sidebar derives counts or tags from', () => {
    expect(sameSidebarNotes(base, withSecond({ deletedAt: 5 }))).toBe(false);
    expect(sameSidebarNotes(base, withSecond({ isFavorite: true }))).toBe(false);
    expect(sameSidebarNotes(base, withSecond({ folderId: 'f' }))).toBe(false);
    expect(sameSidebarNotes(base, withSecond({ tags: ['a', 'c'] }))).toBe(false);
    expect(sameSidebarNotes(base, withSecond({ tags: ['a'] }))).toBe(false);
    expect(sameSidebarNotes(base, [summary('0'), ...base])).toBe(false);
    expect(sameSidebarNotes(base, [base[1], base[0], base[2]])).toBe(false);
  });
});

describe('NoteCardList', () => {
  const actions = {
    open: vi.fn(),
    restore: vi.fn(),
    deleteForever: vi.fn(),
    toggleMoveMenu: vi.fn(),
    moveToFolder: vi.fn(),
    toggleFavorite: vi.fn(),
    trash: vi.fn(),
  };
  const base = {
    viewMode: 'grid' as const,
    resolvedTheme: 'light' as const,
    nightCanvasMode: 'off' as const,
    thumbUrls: {},
    moveMenuNoteId: null,
    folders: [],
    actions,
  };

  it('re-renders only the card whose note changed', () => {
    let reads = 0;
    // Tags are read once per card render and never by the list itself.
    const counted = (id: string, patch: Partial<NoteSummary> = {}) => {
      const note = summary(id, patch);
      const tags = note.tags;
      Object.defineProperty(note, 'tags', {
        enumerable: true,
        get: () => {
          reads++;
          return tags;
        },
      });
      return note;
    };
    const notes = ['1', '2', '3', '4'].map((id) => counted(id));
    const root = document.createElement('div');
    act(() => render(h(NoteCardList, { ...base, notes }), root));
    expect(root.querySelectorAll('.note-card')).toHaveLength(4);
    expect(reads).toBe(4);

    act(() => render(h(NoteCardList, { ...base, notes }), root));
    expect(reads).toBe(4);

    const next = notes.map((n) => (n.id === '3' ? counted('3', { title: 'Renamed' }) : n));
    act(() => render(h(NoteCardList, { ...base, notes: next }), root));
    expect(reads).toBe(5);
    expect(root.querySelectorAll('.note-meta-title')[2].textContent).toBe('Renamed');
    act(() => render(null, root));
  });

  it('mounts a large library in bounded steps that end with every card in order', () => {
    vi.useFakeTimers();
    try {
      const notes = Array.from({ length: 160 }, (_, i) => summary(String(i)));
      const root = document.createElement('div');
      const count = () => root.querySelectorAll('.note-card').length;
      act(() => render(h(NoteCardList, { ...base, notes }), root));
      let prev = count();
      expect(prev).toBeLessThan(100);
      while (prev < notes.length) {
        act(() => vi.advanceTimersByTime(16));
        expect(count()).toBeGreaterThan(prev);
        expect(count() - prev).toBeLessThan(100);
        prev = count();
      }
      expect([...root.querySelectorAll('.note-meta-title')].map((el) => el.textContent)).toEqual(
        notes.map((n) => n.title)
      );

      // Once complete, adding a note shows it immediately
      act(() => render(h(NoteCardList, { ...base, notes: [...notes, summary('new')] }), root));
      expect(count()).toBe(161);
      act(() => render(null, root));
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});
