import { describe, expect, it } from 'vitest';
import { sameSidebarNotes } from '../src/app';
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
