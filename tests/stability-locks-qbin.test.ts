import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WindowLockCoordinator } from '../src/engine/windowLock';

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
