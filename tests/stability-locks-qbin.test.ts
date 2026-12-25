import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WindowLockCoordinator } from '../src/engine/windowLock';
import { decodeLatestWalFrame, decodePageQbin, encodePageQbin, encodeWalFrame } from '../src/engine/qbin';
import { mergeNoteVersions, tickHLC, withFreshPageIds } from '../src/engine/syncEngine';
import { DEFAULT_SETTINGS, createNewNote } from '../src/engine/storage';
import type { HLC, NoteDocument, PagePayload, VectorStroke } from '../src/types';

class FakeChannel {
  static open = new Set<FakeChannel>();
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor() {
    FakeChannel.open.add(this);
  }
  postMessage(data: unknown): void {
    for (const peer of FakeChannel.open) {
      if (peer !== this) setTimeout(() => FakeChannel.open.has(peer) && peer.onmessage?.({ data }), 1);
    }
  }
  close(): void {
    FakeChannel.open.delete(this);
  }
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Emulates a window whose exclusive OPFS handles take `yieldMs` to close. */
function makeWindow(world: { holders: Set<string>; clashes: number }, name: string, yieldMs = 0) {
  const state = { overlay: false, resumes: 0, failResume: false };
  const open = () => {
    if ([...world.holders].some((h) => h !== name)) world.clashes++;
    world.holders.add(name);
  };
  const lock = new WindowLockCoordinator({
    onYieldLock: async () => {
      state.overlay = true;
      await wait(yieldMs);
      world.holders.delete(name);
    },
    onResumeLock: async () => {
      state.resumes++;
      if (state.failResume) throw new Error('NoModificationAllowedError');
      open();
      await wait(20);
      state.overlay = false;
    },
  });
  const launched = { done: false };
  const launch = () =>
    lock.claimOwnership().then(() => {
      launched.done = true;
      if (!state.overlay) open();
    });
  return { state, lock, launch, launched };
}

describe('WindowLockCoordinator handoff', () => {
  const world = { holders: new Set<string>(), clashes: 0 };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('BroadcastChannel', FakeChannel);
    FakeChannel.open.clear();
    world.holders.clear();
    world.clashes = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('waits for a slow owner instead of opening storage under it', async () => {
    const a = makeWindow(world, 'a', 2000);
    void a.launch();
    await vi.advanceTimersByTimeAsync(1000);
    const b = makeWindow(world, 'b');
    void b.launch();
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.launched.done).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(b.launched.done).toBe(true);
    expect(world.clashes).toBe(0);
    expect([...world.holders]).toEqual(['b']);
  });

  it('ignores paused bystanders while the real owner is still yielding', async () => {
    const a = makeWindow(world, 'a');
    void a.launch();
    await vi.advanceTimersByTimeAsync(1000);
    const b = makeWindow(world, 'b', 200);
    void b.launch();
    await vi.advanceTimersByTimeAsync(1000);
    const c = makeWindow(world, 'c');
    void c.launch();
    await vi.advanceTimersByTimeAsync(3000);
    expect(world.clashes).toBe(0);
    expect([...world.holders]).toEqual(['c']);
  });

  it('leaves exactly one active window when two claim at the same time', async () => {
    const a = makeWindow(world, 'a');
    const b = makeWindow(world, 'b');
    void a.launch();
    void b.launch();
    await vi.advanceTimersByTimeAsync(3000);
    expect([a.lock.ownsLock, b.lock.ownsLock].filter(Boolean)).toHaveLength(1);
    expect(world.clashes).toBe(0);
    const [winner, loser] = a.lock.ownsLock ? [a, b] : [b, a];
    expect(winner.state.overlay).toBe(false);
    expect(loser.state.overlay).toBe(true);
    expect(loser.launched.done).toBe(false);
    void loser.lock.claimOwnership();
    await vi.advanceTimersByTimeAsync(3000);
    expect(loser.launched.done).toBe(true);
    expect(loser.state.overlay).toBe(false);
    expect(winner.state.overlay).toBe(true);
    expect(world.clashes).toBe(0);
  });

  it('waits for an owner that is too busy to answer, but not for a closed one', async () => {
    const held = new Set<object>();
    vi.stubGlobal('navigator', {
      locks: {
        query: async () => ({ held: [...held].map(() => ({ name: 'quire-window-lock-v1' })) }),
        request: async (_name: string, cb: () => Promise<void>) => {
          const token = {};
          held.add(token);
          await cb();
          held.delete(token);
        },
      },
    });
    const a = makeWindow(world, 'a');
    void a.launch();
    await vi.advanceTimersByTimeAsync(1000);
    const channel = [...FakeChannel.open][0];
    const onmessage = channel.onmessage!;
    channel.onmessage = (ev) => setTimeout(() => onmessage(ev), 1500); // main thread is blocked
    const b = makeWindow(world, 'b');
    void b.launch();
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.launched.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.launched.done).toBe(true);
    expect(a.state.overlay).toBe(true);
    expect(world.clashes).toBe(0);
    expect(held.size).toBe(1);

    b.lock.dispose();
    world.holders.clear();
    void a.lock.claimOwnership();
    await vi.advanceTimersByTimeAsync(500);
    expect(a.state.overlay).toBe(false);
  });

  it('keeps the overlay when a claim arrives while this window is resuming', async () => {
    const a = makeWindow(world, 'a');
    void a.launch();
    await vi.advanceTimersByTimeAsync(1000);
    const b = makeWindow(world, 'b');
    void b.launch();
    await vi.advanceTimersByTimeAsync(1000);
    void a.lock.claimOwnership();
    await vi.advanceTimersByTimeAsync(10); // a is inside onResumeLock
    expect(a.state.resumes).toBe(1);
    void b.lock.claimOwnership();
    await vi.advanceTimersByTimeAsync(3000);
    expect(a.state.overlay).toBe(true);
    expect(b.state.overlay).toBe(false);
    expect(world.clashes).toBe(0);
  });

  it('can retry "Resume Here" after a failed resume', async () => {
    const a = makeWindow(world, 'a');
    void a.launch();
    await vi.advanceTimersByTimeAsync(1000);
    const b = makeWindow(world, 'b');
    void b.launch();
    await vi.advanceTimersByTimeAsync(1000);
    a.state.failResume = true;
    void a.lock.claimOwnership();
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.state.overlay).toBe(true);
    a.state.failResume = false;
    void a.lock.claimOwnership();
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.state.resumes).toBe(2);
    expect(a.state.overlay).toBe(false);
  });
});

describe('.wal replay after a torn append', () => {
  const page = (id: string, count = 3): PagePayload => ({
    pageId: 'pg_1',
    strokes: [
      {
        id,
        pageId: 'pg_1',
        tool: 'pen',
        color: '#000',
        width: 2,
        points: Array.from({ length: count }, (_, i) => ({
          x: i,
          y: i,
          pressure: 0.5,
          altitude: 1,
          azimuth: 0,
          dtMs: i,
        })),
        bbox: { minX: 0, minY: 0, maxX: count, maxY: count },
      },
    ],
    textBoxes: [],
    images: [],
  });
  const concat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.byteLength;
    }
    return out;
  };
  const frame = (id: string, count?: number) => encodeWalFrame(encodePageQbin(page(id, count)));

  it('finds frames appended after a torn one', () => {
    for (const cut of [3, 8, 60, 2000]) {
      const wal = concat(frame('old'), frame('torn', 200).subarray(0, cut), frame('mid'), frame('new'));
      expect(decodeLatestWalFrame(wal)?.strokes[0].id).toBe('new');
    }
  });

  it('drops strokes whose points were cut off in a torn snapshot', () => {
    const payload = page('kept');
    payload.strokes.push(...page('partial', 100).strokes, ...page('lost', 100).strokes);
    const bytes = encodePageQbin(payload);
    const torn = decodePageQbin(bytes.subarray(0, bytes.byteLength - 150 * 16));
    expect(torn.strokes.map((s) => [s.id, s.points.length])).toEqual([
      ['kept', 3],
      ['partial', 50],
    ]);
  });

  it('skips a zero-filled hole and still ignores a torn tail', () => {
    const wal = concat(frame('old'), new Uint8Array(64), frame('new'), frame('torn', 200).subarray(0, 900));
    expect(decodeLatestWalFrame(wal)?.strokes[0].id).toBe('new');
    expect(decodeLatestWalFrame(frame('torn', 200).subarray(0, 900))).toBeNull();
  });
});

describe('mergeNoteVersions never drops ink', () => {
  const ink = (id: string, pageId: string): VectorStroke => ({
    id,
    pageId,
    tool: 'pen',
    color: '#000',
    width: 2,
    points: [{ x: 1, y: 1, pressure: 0.5, altitude: 1, azimuth: 0, dtMs: 0 }],
    bbox: { minX: 1, minY: 1, maxX: 1, maxY: 1 },
  });
  const base = createNewNote(DEFAULT_SETTINGS, null, 'Note');
  base.pages.push({ ...base.pages[0], pageId: 'pg_second' });
  const p1 = base.pages[0].pageId;
  const version = (hlc: Partial<HLC>, strokes: Record<string, string[]>): NoteDocument => ({
    ...structuredClone(base),
    hlc: { ts: 1000, counter: 0, deviceId: 'dev_ipad', ...hlc },
    strokesByPage: Object.fromEntries(
      Object.entries(strokes).map(([pid, ids]) => [pid, ids.map((id) => ink(id, pid))])
    ),
  });

  it('gives a conflict copy its own page ids so it cannot overwrite the original pages', () => {
    const { merged, conflictCopy } = mergeNoteVersions(
      version({}, { [p1]: ['a'] }),
      version({ ts: 2000, deviceId: 'dev_mac' }, { [p1]: ['b'] })
    );
    const copy = withFreshPageIds(conflictCopy!);
    const originalIds = merged.pages.map((p) => p.pageId);
    expect(copy.pages).toHaveLength(2);
    expect(new Set(copy.pages.map((p) => p.pageId)).size).toBe(2);
    expect(copy.pages.some((p) => originalIds.includes(p.pageId))).toBe(false);
    const moved = copy.strokesByPage[copy.pages[0].pageId];
    expect(moved.map((s) => [s.id, s.pageId])).toEqual([['b', copy.pages[0].pageId]]);
  });

  it('detects divergence across different pages and in text boxes', () => {
    const local = version({}, { [p1]: ['shared', 'a'] });
    const remote = version({ ts: 2000, deviceId: 'dev_mac' }, { [p1]: ['shared'], pg_second: ['b'] });
    const pages = mergeNoteVersions(local, remote);
    expect(pages.merged).toBe(local);
    expect(pages.conflictCopy?.strokesByPage.pg_second[0].id).toBe('b');

    const typed = version({}, { [p1]: ['shared'] });
    typed.textBoxesByPage[p1] = [{ id: 'txt_local', pageId: p1 } as never];
    expect(mergeNoteVersions(typed, remote).conflictCopy).not.toBeNull();
  });

  it('keeps local-only ink when the newer version only changed something else', () => {
    const local = version({ ts: 1000 }, { [p1]: ['shared', 'a'] });
    const renamed = version({ ts: 2000, deviceId: 'dev_mac' }, { [p1]: ['shared'] });
    const incoming = mergeNoteVersions(local, renamed);
    expect(incoming.merged).toBe(local);
    expect(incoming.conflictCopy).not.toBeNull();
    // The mirror image: this device only renamed, the other one drew.
    const drawn = mergeNoteVersions(renamed, local);
    expect(drawn.conflictCopy?.strokesByPage[p1].map((s) => s.id)).toEqual(['shared', 'a']);
  });

  it('still fast-forwards when nothing would be lost', () => {
    const older = version({}, { [p1]: ['a'] });
    const newer = version({ ts: 2000, deviceId: 'dev_mac' }, { [p1]: ['a', 'b'] });
    expect(mergeNoteVersions(older, newer)).toEqual({ merged: newer, conflictCopy: null });
    expect(mergeNoteVersions(newer, older)).toEqual({ merged: newer, conflictCopy: null });
    // Same device, strokes erased since the backup: not a conflict.
    const erased = version({ ts: 3000 }, { [p1]: [] });
    expect(mergeNoteVersions(erased, older)).toEqual({ merged: erased, conflictCopy: null });
  });

  it('survives missing or malformed clocks and page maps from an archive', () => {
    for (const bad of [undefined, null, {}, { ts: 'x', counter: null }]) {
      expect(tickHLC(bad as never, 500)).toMatchObject({ ts: 500, counter: 0 });
    }
    const local = version({}, { [p1]: ['a'] });
    const broken = { ...version({}, { [p1]: ['b'] }), hlc: undefined } as unknown as NoteDocument;
    expect(mergeNoteVersions(local, broken).conflictCopy?.strokesByPage[p1][0].id).toBe('b');
    const bare = { ...local, strokesByPage: undefined, hlc: null } as unknown as NoteDocument;
    expect(mergeNoteVersions(local, bare)).toEqual({ merged: local, conflictCopy: null });
  });

  it('restores a page that was lost locally from a backup of the very same version', () => {
    const backup = version({}, { [p1]: ['a'], pg_second: ['b'] });
    const damaged = version({}, { [p1]: ['a'], pg_second: [] });
    expect(mergeNoteVersions(damaged, backup)).toEqual({ merged: backup, conflictCopy: null });
    expect(mergeNoteVersions(backup, damaged)).toEqual({ merged: backup, conflictCopy: null });
  });
});

describe('storage pause for a window handoff', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('hands pending saves to the worker before pausing it', async () => {
    const calls: string[] = [];
    class FakeWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      postMessage(req: { id: number; method: string }): void {
        calls.push(req.method);
        setTimeout(() => this.onmessage?.({ data: { id: req.id, ok: true, result: true } }), 0);
      }
      terminate(): void {}
    }
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}) } });
    vi.resetModules();
    const { quireStorage } = await import('../src/engine/storage');
    const launching = quireStorage.init();
    await quireStorage.pauseForLockHandoff(); // claimed by another window during launch
    await launching;
    expect(calls.at(-1)).toBe('pause');

    await quireStorage.resumeAfterLockHandoff();
    await quireStorage.resumeAfterLockHandoff();
    await quireStorage.resumeAfterLockHandoff();
    calls.length = 0;
    void quireStorage.saveNote(createNewNote(DEFAULT_SETTINGS, null, 'Last words'));
    await quireStorage.pauseForLockHandoff();
    expect(calls).toEqual(['saveNote', 'pause']);
  });
});
