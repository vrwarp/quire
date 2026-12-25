import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WindowLockCoordinator } from '../src/engine/windowLock';
import { decodeLatestWalFrame, encodePageQbin, encodeWalFrame } from '../src/engine/qbin';
import type { PagePayload } from '../src/types';

class FakeChannel {
  static open = new Set<FakeChannel>();
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor() {
    FakeChannel.open.add(this);
  }
  postMessage(data: unknown): void {
    for (const peer of [...FakeChannel.open]) {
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

  it('skips a zero-filled hole and still ignores a torn tail', () => {
    const wal = concat(frame('old'), new Uint8Array(64), frame('new'), frame('torn', 200).subarray(0, 900));
    expect(decodeLatestWalFrame(wal)?.strokes[0].id).toBe('new');
    expect(decodeLatestWalFrame(frame('torn', 200).subarray(0, 900))).toBeNull();
  });
});
