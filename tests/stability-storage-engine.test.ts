import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteDocument } from '../src/types';

type Rpc = { id: number; method: string; params?: Record<string, unknown> };
type Handler = (method: string, params: Record<string, unknown>, worker: FakeWorker) => unknown;

/** Serial RPC worker double that mirrors storage.worker's queue + paused rejection. */
class FakeWorker {
  static handler: Handler = () => null;
  static instances: FakeWorker[] = [];
  static calls: string[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message: string }) => void) | null = null;
  terminated = false;
  paused = false;
  private queue: Promise<void> = Promise.resolve();

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage({ id, method, params }: Rpc): void {
    this.queue = this.queue.then(async () => {
      let reply: Record<string, unknown>;
      try {
        if (this.paused && method !== 'resume' && method !== 'pause') throw new Error('paused');
        const result = await FakeWorker.handler(method, params ?? {}, this);
        if (method === 'pause') this.paused = true;
        if (method === 'resume') this.paused = false;
        FakeWorker.calls.push(method);
        reply = { id, ok: true, result };
      } catch (err) {
        reply = { id, ok: false, error: (err as Error).message };
      }
      if (!this.terminated) this.onmessage?.({ data: reply });
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

function stubOpfs(extra: Record<string, unknown> = {}): void {
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => Promise.reject(new Error('NotFoundError')), ...extra },
  });
}

async function freshStorage() {
  vi.resetModules();
  return await import('../src/engine/storage');
}

function makeNote(id: string, title = id): NoteDocument {
  return {
    id,
    title,
    folderId: null,
    tags: [],
    isFavorite: false,
    scrollDirection: 'vertical',
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    pages: [],
    strokesByPage: {},
    textBoxesByPage: {},
    imagesByPage: {},
    audioSessions: [],
    hlc: { ts: 1, counter: 0, deviceId: 'd' },
  };
}

beforeEach(() => {
  FakeWorker.handler = (method) => (method === 'getMeta' ? true : null);
  FakeWorker.instances = [];
  FakeWorker.calls = [];
  vi.stubGlobal('Worker', FakeWorker);
  stubOpfs();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'storage');
});

describe('window lock handoff', () => {
  it('posts a save issued just before the handoff ahead of pause', async () => {
    const { quireStorage } = await freshStorage();
    await quireStorage.init();
    const save = quireStorage.saveNote(makeNote('n1'));
    const pause = quireStorage.pauseForLockHandoff();
    await expect(save).resolves.toBeUndefined();
    await pause;
    expect(FakeWorker.calls.slice(-2)).toEqual(['saveNote', 'pause']);
  });

  it('releases handles when the claim lands while init is still running', async () => {
    const { quireStorage } = await freshStorage();
    const init = quireStorage.init();
    await quireStorage.pauseForLockHandoff();
    await init;
    expect(FakeWorker.instances[0].paused).toBe(true);
  });

  it('holds audio chunks recorded while paused and appends them after resume', async () => {
    const { quireStorage } = await freshStorage();
    await quireStorage.init();
    await quireStorage.pauseForLockHandoff();
    const chunk = quireStorage.appendBlobChunk('audio_1', new Uint8Array([1, 2, 3]));
    chunk.catch(() => {});
    await new Promise((r) => setTimeout(r, 5));
    await quireStorage.resumeAfterLockHandoff();
    await expect(chunk).resolves.toBeNull();
    expect(FakeWorker.calls.slice(-2)).toEqual(['resume', 'appendBlobChunk']);
  });

  it('retries resume while the other window still holds the handles', async () => {
    const { quireStorage } = await freshStorage();
    await quireStorage.init();
    await quireStorage.pauseForLockHandoff();
    let failures = 2;
    FakeWorker.handler = (method) => {
      if (method === 'resume' && failures-- > 0) throw new Error('The object can not be modified.');
      return null;
    };
    vi.useFakeTimers();
    const resumed = quireStorage.resumeAfterLockHandoff();
    resumed.catch(() => {});
    await vi.runAllTimersAsync();
    await expect(resumed).resolves.toBeUndefined();
    expect(FakeWorker.instances[0].paused).toBe(false);
  });
});

describe('init', () => {
  it('settles when the worker script fails to load', async () => {
    const { quireStorage } = await freshStorage();
    FakeWorker.handler = () => new Promise(() => {});
    vi.useFakeTimers();
    let settled = false;
    void quireStorage.init().then(() => (settled = true));
    for (let i = 0; i < 6; i++) {
      FakeWorker.instances.at(-1)?.onerror?.({ message: '' });
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(settled).toBe(true);
    expect(FakeWorker.instances.every((w) => w.terminated)).toBe(true);
  });

  it('retries with a fresh worker while the OPFS handles are still locked', async () => {
    const { quireStorage } = await freshStorage();
    let failures = 2;
    FakeWorker.handler = (method) => {
      if (method === 'init' && failures-- > 0) throw new Error('The object can not be modified.');
      return method === 'getMeta' ? true : null;
    };
    vi.useFakeTimers();
    const init = quireStorage.init();
    await vi.runAllTimersAsync();
    await init;
    expect(FakeWorker.instances.map((w) => w.terminated)).toEqual([true, true, false]);
    await quireStorage.saveNote(makeNote('n1'));
    expect(FakeWorker.calls.at(-1)).toBe('saveNote');
  });

  it('does not wait for the persistent-storage permission prompt', async () => {
    stubOpfs({ persist: () => new Promise(() => {}) });
    const { quireStorage } = await freshStorage();
    await expect(quireStorage.init()).resolves.toBeUndefined();
  });
});
