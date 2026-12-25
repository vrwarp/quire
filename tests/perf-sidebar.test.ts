import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeLibraryStats,
  groupFoldersByParent,
  LibrarySidebar,
} from '../src/components/LibrarySidebar';
import { WindowLockCoordinator } from '../src/engine/windowLock';
import type { Folder, NoteSummary } from '../src/types';

function makeNote(i: number, extra: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id: `n${i}`,
    title: `Note ${i}`,
    folderId: i % 4 === 0 ? null : `f${i % 7}`,
    tags: i % 3 === 0 ? [`t${i % 11}`, 'Zed'] : [],
    isFavorite: i % 5 === 0,
    deletedAt: i % 9 === 0 ? 1000 + i : null,
    createdAt: i,
    updatedAt: i,
    pages: [],
    audioSessions: [],
    ...extra,
  } as unknown as NoteSummary;
}

function makeFolder(id: string, parentId: string | null, extra: Partial<Folder> = {}): Folder {
  return { id, name: `Folder ${id}`, parentId, color: '#fff', createdAt: 1, deletedAt: null, ...extra };
}

describe('computeLibraryStats', () => {
  const notes = Array.from({ length: 200 }, (_, i) => makeNote(i));

  it('matches the per-folder / per-kind filters it replaced', () => {
    const active = notes.filter((n) => !n.deletedAt);
    const stats = computeLibraryStats(notes);
    expect(stats.activeCount).toBe(active.length);
    expect(stats.trashCount).toBe(notes.filter((n) => !!n.deletedAt).length);
    expect(stats.favoriteCount).toBe(active.filter((n) => n.isFavorite).length);
    expect(stats.tags).toEqual(Array.from(new Set(active.flatMap((n) => n.tags))).sort());
    for (let f = 0; f < 8; f++) {
      expect(stats.folderCounts.get(`f${f}`) ?? 0).toBe(
        active.filter((n) => n.folderId === `f${f}`).length
      );
    }
  });

  it('reuses unchanged aggregates but never returns stale ones', () => {
    const first = computeLibraryStats(notes);
    const touched = notes.map((n) => (n.id === 'n1' ? { ...n, updatedAt: 999 } : n));
    const second = computeLibraryStats(touched, first);
    expect(second.folderCounts).toBe(first.folderCounts);
    expect(second.tags).toBe(first.tags);

    // Same number of folders and tags, different contents.
    const moved = [makeNote(1, { folderId: 'a', tags: ['x'] }), makeNote(2, { folderId: 'b' })];
    const before = computeLibraryStats(moved);
    const after = computeLibraryStats(
      [
        { ...moved[0], tags: ['y'] },
        { ...moved[1], folderId: 'c' },
      ],
      before
    );
    expect(after.tags).toEqual(['y']);
    expect([...after.folderCounts]).toEqual([
      ['a', 1],
      ['c', 1],
    ]);
  });
});

describe('groupFoldersByParent', () => {
  it('keeps folder order and drops deleted folders', () => {
    const folders = [
      makeFolder('b', null),
      makeFolder('b1', 'b'),
      makeFolder('gone', null, { deletedAt: 5 }),
      makeFolder('a', null),
      makeFolder('b0', 'b'),
    ];
    const grouped = groupFoldersByParent(folders);
    expect(grouped.get(null)?.map((f) => f.id)).toEqual(['b', 'a']);
    expect(grouped.get('b')?.map((f) => f.id)).toEqual(['b1', 'b0']);
  });
});

describe('LibrarySidebar', () => {
  const root = document.createElement('div');
  afterEach(() => render(null, root));

  function setup() {
    let nameReads = 0;
    const counted = makeFolder('f1', null);
    Object.defineProperty(counted, 'name', {
      get() {
        nameReads++;
        return 'Counted';
      },
    });
    const props = {
      collapsed: false,
      notes: [makeNote(1, { tags: ['x'] }), makeNote(2)],
      folders: [counted, makeFolder('f2', 'f1')],
      filter: { kind: 'all' } as const,
      searchQuery: '',
      themeMode: 'system' as const,
      onCycleTheme: vi.fn(),
      onSearchChange: vi.fn(),
      onSelectFilter: vi.fn(),
      onNewNote: vi.fn(),
      onTriggerPdfImport: vi.fn(),
      onCreateFolder: vi.fn(),
      onRenameFolder: vi.fn(),
      onDeleteFolder: vi.fn(),
      onMoveNoteToFolder: vi.fn(),
      onOpenSettings: vi.fn(),
    };
    const show = (extra: Partial<Parameters<typeof LibrarySidebar>[0]> = {}) =>
      act(() => render(h(LibrarySidebar, { ...props, ...extra }), root));
    return { props, show, reads: () => nameReads };
  }

  it('does not re-render folder rows for note saves or search typing', async () => {
    const { props, show, reads } = setup();
    await show();
    const html = root.innerHTML;
    const initial = reads();
    expect(initial).toBeGreaterThan(0);

    await show({ notes: props.notes.map((n) => ({ ...n, updatedAt: n.updatedAt + 1 })) });
    await show({ searchQuery: 'abc' });
    expect(reads()).toBe(initial);
    await show();
    expect(root.innerHTML).toBe(html);

    await show({ notes: [...props.notes, makeNote(15)] });
    expect(reads()).toBeGreaterThan(initial);
    expect(root.querySelector('[role="button"] .nav-count')?.textContent).toBe('2');
  });

  it('still renames a folder from its row', async () => {
    const { props, show } = setup();
    await show();
    await act(() =>
      root.querySelector<HTMLButtonElement>('[aria-label="Rename folder Folder f2"]')!.click()
    );
    const input = root.querySelector<HTMLInputElement>('.nav-item form input')!;
    expect(input.value).toBe('Folder f2');
    await act(() => {
      input.value = ' Renamed ';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => {
      input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(props.onRenameFolder).toHaveBeenCalledWith('f2', 'Renamed');
    expect(root.querySelector('.nav-item form')).toBeNull();
    expect(props.onSelectFilter).not.toHaveBeenCalled();
  });
});

describe('installChromeInsets', () => {
  it('neither probes env() nor rewrites <html> on resize when the insets cannot change', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const probeReads = vi.spyOn(window, 'getComputedStyle');
    const { installChromeInsets } = await import('../src/engine/safeArea');
    const root = document.documentElement;

    installChromeInsets();
    expect(root.style.getPropertyValue('--status-bar-fallback')).toBe('0px');
    expect(root.style.getPropertyValue('--window-controls-inset')).toBe('0px');
    expect(root.hasAttribute('data-windowed')).toBe(false);

    const writes = vi.spyOn(root.style, 'setProperty');
    window.dispatchEvent(new Event('resize'));
    expect(frames).toHaveLength(1);
    frames.forEach((cb) => cb(0));
    expect(writes).not.toHaveBeenCalled();
    expect(probeReads).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it('still publishes the same insets as a full recompute across iPad window changes', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('navigator', { userAgent: 'iPad', standalone: true, maxTouchPoints: 5 });
    vi.stubGlobal('screen', { width: 820, height: 1180 });
    let envTop = 0;
    vi.spyOn(window, 'getComputedStyle').mockImplementation(
      () => ({ paddingTop: `${envTop}px` }) as CSSStyleDeclaration
    );
    vi.resetModules();
    const { installChromeInsets, computeChromeInsets } = await import('../src/engine/safeArea');
    const root = document.documentElement;
    const resize = (width: number, height: number, top: number) => {
      envTop = top;
      vi.stubGlobal('innerWidth', width);
      vi.stubGlobal('innerHeight', height);
      window.dispatchEvent(new Event('resize'));
      frames.splice(0).forEach((cb) => cb(0));
    };

    vi.stubGlobal('innerWidth', 820);
    vi.stubGlobal('innerHeight', 1180);
    installChromeInsets();
    expect(root.style.getPropertyValue('--status-bar-fallback')).toBe('24px');

    const steps: [number, number, number][] = [
      [820, 1180, 24],
      [600, 900, 0],
      [600, 900, 24],
      [1180, 820, 0],
      [820, 1156, 0],
      [820, 1180, 0],
    ];
    for (const [width, height, top] of steps) {
      resize(width, height, top);
      const want = computeChromeInsets({
        standalone: true,
        iPad: true,
        viewportWidth: width,
        viewportHeight: height,
        screenWidth: 820,
        screenHeight: 1180,
        envSafeTop: top,
      });
      expect(root.style.getPropertyValue('--status-bar-fallback')).toBe(`${want.statusBarFallback}px`);
      expect(root.style.getPropertyValue('--window-controls-inset')).toBe(
        `${want.windowControlsInset}px`
      );
      expect(root.hasAttribute('data-windowed')).toBe(want.windowed);
      expect(root.hasAttribute('data-standalone')).toBe(true);
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
});

describe('WindowLockCoordinator cold launch', () => {
  const TRUSTED = 'quire-lock-presence-trusted';
  let lockNames: string[] = [];
  let channels: FakeChannel[] = [];

  class FakeChannel {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    sent: { type: string; tabId: string }[] = [];
    constructor() {
      channels.push(this);
    }
    postMessage(msg: { type: string; tabId: string }) {
      this.sent.push(msg);
    }
    close() {}
  }

  beforeEach(() => {
    lockNames = [];
    channels = [];
    localStorage.clear();
    sessionStorage.clear();
    vi.useFakeTimers();
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    vi.stubGlobal('navigator', {
      locks: {
        request: (name: string, cb: () => Promise<void>) => {
          lockNames.push(name);
          return cb().then(() => {
            lockNames = lockNames.filter((n) => n !== name);
          });
        },
        query: async () => ({ held: lockNames.map((name) => ({ name })), pending: [] }),
      },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function launch() {
    const coordinator = new WindowLockCoordinator({
      onYieldLock: async () => {},
      onResumeLock: async () => {},
    });
    let claimed = false;
    void coordinator.claimOwnership().then(() => {
      claimed = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    return { coordinator, channel: channels[channels.length - 1], claimed: () => claimed };
  }

  it('waits in full until trusted, then skips the wait for a lone fresh window', async () => {
    const first = await launch();
    expect(first.claimed()).toBe(false);
    await vi.advanceTimersByTimeAsync(350);
    expect(first.claimed()).toBe(true);
    expect(localStorage.getItem(TRUSTED)).toBe('1');
    first.coordinator.dispose();
    await vi.advanceTimersByTimeAsync(0);

    // Same tab again (reload): the old worker may still hold OPFS handles.
    const reloaded = await launch();
    expect(reloaded.claimed()).toBe(false);
    await vi.advanceTimersByTimeAsync(350);
    reloaded.coordinator.dispose();
    await vi.advanceTimersByTimeAsync(0);

    sessionStorage.clear();
    const fresh = await launch();
    expect(fresh.claimed()).toBe(true);
    expect(fresh.channel.sent.map((m) => m.type)).toEqual(['claim-lock']);
  });

  it('keeps waiting for the ack when another window is present', async () => {
    localStorage.setItem(TRUSTED, '1');
    lockNames.push('quire-window-presence:other');
    const win = await launch();
    expect(win.claimed()).toBe(false);
    const forTabId = win.channel.sent[0].tabId;
    win.channel.onmessage!({ data: { type: 'lock-released', tabId: 'other', forTabId } });
    await vi.advanceTimersByTimeAsync(0);
    expect(win.claimed()).toBe(true);
    expect(localStorage.getItem(TRUSTED)).toBe('1');
  });

  it('stops trusting presence locks once a window without one speaks up', async () => {
    localStorage.setItem(TRUSTED, '1');
    const win = await launch();
    win.channel.onmessage!({ data: { type: 'claim-lock', tabId: 'legacy', ts: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(localStorage.getItem(TRUSTED)).toBeNull();
  });
});
