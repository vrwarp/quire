import { afterEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync, strFromU8 } from 'fflate';
import {
  ArbitrationDecision,
  CHUNK_CAPACITY,
  InputEventKind,
  MAX_RETAINED_RECORDS,
  RECORD_STRIDE,
  type InputRecorderFromWorkerMessage,
  type InputRecorderToWorkerMessage,
} from '../src/engine/inputRecorderProtocol';

const RECORD_BYTES = RECORD_STRIDE * 8;

/** In-memory stand-in for the exclusive OPFS sync access handle. */
class FakeHandle {
  closed = false;
  quotaBytes = Infinity;
  broken = false;
  bytes: Uint8Array;
  constructor(initial = new Uint8Array(0)) {
    this.bytes = initial;
  }
  private check() {
    if (this.closed || this.broken) throw new DOMException('closed', 'InvalidStateError');
  }
  getSize() {
    this.check();
    return this.bytes.byteLength;
  }
  truncate(n: number) {
    this.check();
    const next = new Uint8Array(n);
    next.set(this.bytes.subarray(0, n));
    this.bytes = next;
  }
  write(view: Uint8Array, opts?: { at?: number }) {
    this.check();
    const at = opts?.at ?? 0;
    const end = at + view.byteLength;
    if (end > this.bytes.byteLength) {
      if (end > this.quotaBytes) throw new DOMException('full', 'QuotaExceededError');
      this.truncate(end);
    }
    this.bytes.set(view, at);
    return view.byteLength;
  }
  read(view: Uint8Array, opts?: { at?: number }) {
    this.check();
    const src = this.bytes.subarray(opts?.at ?? 0, (opts?.at ?? 0) + view.byteLength);
    view.set(src);
    return src.byteLength;
  }
  flush() {
    this.check();
  }
  close() {
    this.closed = true;
  }
}

function makeRecords(count: number, firstId = 0): ArrayBuffer {
  const arr = new Float64Array(CHUNK_CAPACITY * RECORD_STRIDE);
  for (let i = 0; i < count; i++) {
    arr[i * RECORD_STRIDE + 2] = InputEventKind.POINTER_MOVE;
    arr[i * RECORD_STRIDE + 3] = firstId + i;
    arr[i * RECORD_STRIDE + 15] = ArbitrationDecision.NONE;
  }
  return arr.buffer;
}

async function startWorker(createSyncAccessHandle: () => Promise<unknown>) {
  vi.resetModules();
  const posted: InputRecorderFromWorkerMessage[] = [];
  vi.stubGlobal('postMessage', (m: InputRecorderFromWorkerMessage) => posted.push(m));
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: {
      getDirectory: async () => ({ getFileHandle: async () => ({ createSyncAccessHandle }) }),
    },
  });
  await import('../src/workers/inputRecorder.worker');
  const handler = self.onmessage as unknown as (ev: { data: unknown }) => Promise<void>;
  const send = (msg: InputRecorderToWorkerMessage) => handler({ data: msg });
  let reqId = 1;
  return {
    posted,
    send,
    async stats() {
      const id = reqId++;
      await send({ type: 'stats', reqId: id });
      const res = posted.find((m) => m.type === 'stats' && m.reqId === id);
      return (res as Extract<InputRecorderFromWorkerMessage, { type: 'stats' }>).stats;
    },
    async exportIds() {
      const id = reqId++;
      await send({ type: 'export', reqId: id, compress: true, meta: {} as never });
      const res = posted.find((m) => m.type === 'export-result' && m.reqId === id) as Extract<
        InputRecorderFromWorkerMessage,
        { type: 'export-result' }
      >;
      const lines = strFromU8(gunzipSync(Buffer.concat(res.buffers.map((b: ArrayBuffer) => new Uint8Array(b))))).trim().split('\n');
      return lines.slice(1).map((l) => (JSON.parse(l) as { id: number }).id);
    },
  };
}

describe('input recorder worker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    self.onmessage = null;
    delete (navigator as unknown as Record<string, unknown>).storage;
  });

  it('caps the OPFS trace so it cannot eat the quota notes are saved to', async () => {
    // Sparse handle: only the size matters, so 190 MB never has to exist
    let size = MAX_RETAINED_RECORDS * RECORD_BYTES;
    const handle = {
      getSize: () => size,
      truncate: (n: number) => void (size = n),
      write: (v: Uint8Array, o: { at: number }) => {
        size = Math.max(size, o.at + v.byteLength);
        return v.byteLength;
      },
      read: (v: Uint8Array) => v.byteLength,
      flush: () => {},
      close: () => {},
    };
    const w = await startWorker(async () => handle);
    await w.stats();
    await w.send({ type: 'chunk', buffer: makeRecords(10), count: 10 });
    await w.send({ type: 'persist' });
    expect(size).toBeLessThan(MAX_RETAINED_RECORDS * RECORD_BYTES);
    const stats = await w.stats();
    expect(stats.retainedRecords * RECORD_BYTES).toBe(size);
    expect(stats.droppedRecords + stats.retainedRecords).toBe(MAX_RETAINED_RECORDS + 10);
  });

  it('keeps the saved trace exportable and clearable after the disk fills up', async () => {
    const handle = new FakeHandle();
    const w = await startWorker(async () => handle);
    await w.send({ type: 'chunk', buffer: makeRecords(100), count: 100 });
    await w.send({ type: 'persist' });
    handle.quotaBytes = handle.getSize();
    await w.send({ type: 'chunk', buffer: makeRecords(5, 100), count: 5 });
    await w.send({ type: 'persist' });

    // Half of the space goes back to the origin, the newest records survive, and stats agree
    expect(handle.getSize()).toBe(50 * RECORD_BYTES);
    const ids = await w.exportIds();
    expect(ids).toEqual(Array.from({ length: 55 }, (_, i) => 50 + i));
    expect((await w.stats()).retainedRecords).toBe(55);

    await w.send({ type: 'clear' });
    expect(handle.getSize()).toBe(0);
    handle.quotaBytes = Infinity;
    await w.send({ type: 'chunk', buffer: makeRecords(3), count: 3 });
    await w.send({ type: 'persist' });
    expect(handle.getSize()).toBe(3 * RECORD_BYTES);
  });

  it('reopens the trace file when the handle is lost while suspended', async () => {
    const first = new FakeHandle();
    let current = first;
    const w = await startWorker(async () => {
      if (first.broken) current = new FakeHandle(first.bytes);
      return current;
    });
    await w.send({ type: 'chunk', buffer: makeRecords(4), count: 4 });
    await w.send({ type: 'persist' });
    first.broken = true;
    await w.send({ type: 'chunk', buffer: makeRecords(2, 4), count: 2 });
    await w.send({ type: 'persist' });
    expect(await w.exportIds()).toEqual([0, 1, 2, 3, 4, 5]);
    const stats = await w.stats();
    expect(stats.backend).toBe('opfs');
    expect(stats.totalRecorded).toBe(6);
    expect(current.getSize()).toBe(6 * RECORD_BYTES);
  });

  it('exports the saved trace when the handle died since the last write', async () => {
    const first = new FakeHandle();
    const w = await startWorker(async () => (first.broken ? new FakeHandle(first.bytes) : first));
    await w.send({ type: 'chunk', buffer: makeRecords(4), count: 4 });
    await w.send({ type: 'persist' });
    first.broken = true;
    expect(await w.exportIds()).toEqual([0, 1, 2, 3]);
  });

  it('waits for the previous page to release the trace file after a reload', async () => {
    const saved = new FakeHandle(new Uint8Array(makeRecords(CHUNK_CAPACITY)));
    let attempts = 0;
    const w = await startWorker(async () => {
      if (++attempts < 3) throw new DOMException('locked', 'NoModificationAllowedError');
      return saved;
    });
    await w.send({ type: 'chunk', buffer: makeRecords(2), count: 2 });
    const stats = await w.stats();
    expect(stats.backend).toBe('opfs');
    expect(stats.retainedRecords).toBe(CHUNK_CAPACITY + 2);
  });

  it('moves a RAM-only trace to disk once the other tab lets go of the file', async () => {
    vi.useFakeTimers();
    try {
      const file = new FakeHandle();
      let otherTabOpen = true;
      const w = await startWorker(async () => {
        if (otherTabOpen) throw new DOMException('locked', 'NoModificationAllowedError');
        return file;
      });
      await w.send({ type: 'chunk', buffer: makeRecords(3), count: 3 });
      await vi.advanceTimersByTimeAsync(5000);
      expect((await w.stats()).backend).toBe('memory-compressed');
      otherTabOpen = false;
      await vi.advanceTimersByTimeAsync(30_000);
      await w.send({ type: 'persist' });
      expect((await w.stats()).backend).toBe('opfs');
      expect(file.getSize()).toBe(3 * RECORD_BYTES);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the saved trace when the disk is full as staged records are moved into it', async () => {
    const saved = new FakeHandle(new Uint8Array(makeRecords(CHUNK_CAPACITY)));
    saved.quotaBytes = saved.getSize();
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const w = await startWorker(() => opened.then(() => saved));
    // More than one 4,096-record block, so a RAM segment exists before the file opens
    for (let i = 0; i < 9; i++) {
      await w.send({ type: 'chunk', buffer: makeRecords(CHUNK_CAPACITY), count: CHUNK_CAPACITY });
    }
    open();
    expect((await w.stats()).retainedRecords).toBe(10 * CHUNK_CAPACITY);
    expect(await w.exportIds()).toHaveLength(10 * CHUNK_CAPACITY);
  });

  it('answers an export that fails instead of leaving the caller waiting', async () => {
    const handle = new FakeHandle();
    const w = await startWorker(async () => handle);
    await w.send({ type: 'chunk', buffer: makeRecords(4), count: 4 });
    await w.send({ type: 'persist' });
    handle.read = () => {
      throw new Error('read failed');
    };
    await w.send({ type: 'export', reqId: 77, compress: true, meta: {} as never });
    expect(w.posted).toContainEqual({ type: 'export-error', reqId: 77, message: 'read failed' });
  });
});

describe('input recorder main-thread shim', () => {
  class FakeWorker {
    static all: FakeWorker[] = [];
    onmessage: ((ev: { data: InputRecorderFromWorkerMessage }) => void) | null = null;
    onerror: ((ev: { message: string }) => void) | null = null;
    terminated = false;
    sent: InputRecorderToWorkerMessage[] = [];
    constructor() {
      FakeWorker.all.push(this);
    }
    postMessage(msg: InputRecorderToWorkerMessage) {
      this.sent.push(msg);
    }
    terminate() {
      this.terminated = true;
    }
  }

  async function makeRecorder() {
    FakeWorker.all = [];
    vi.stubGlobal('Worker', FakeWorker);
    const { InputTraceRecorder } = await import('../src/engine/inputRecorder');
    return new InputTraceRecorder();
  }

  afterEach(() => vi.unstubAllGlobals());

  it('settles stats and export when the worker script fails to load, then recovers', async () => {
    const rec = await makeRecorder();
    const stats = rec.getStats();
    const trace = rec.exportTrace();
    FakeWorker.all[0].onerror!({ message: 'Load failed' });
    expect(await stats).toBeNull();
    expect(await trace).toBeNull();
    expect(FakeWorker.all[0].terminated).toBe(true);
    void rec.getStats();
    expect(FakeWorker.all).toHaveLength(2);
  });

  it('settles an export the worker reports as failed', async () => {
    const rec = await makeRecorder();
    const trace = rec.exportTrace();
    FakeWorker.all[0].onmessage!({ data: { type: 'export-error', reqId: 1, message: 'nope' } });
    expect(await trace).toBeNull();
  });

  it('keeps chunks valid while the worker is gone', async () => {
    const rec = await makeRecorder();
    rec.attach(document.createElement('div'), () => 0);
    FakeWorker.all[0].onerror!({ message: 'Load failed' });
    for (let i = 0; i < CHUNK_CAPACITY + 3; i++) rec.recordDecision(ArbitrationDecision.UNDO_2F, i);
    void rec.getStats();
    const chunk = FakeWorker.all[1].sent[0] as Extract<
      InputRecorderToWorkerMessage,
      { type: 'chunk' }
    >;
    expect(chunk.count).toBe(3);
    expect(new Float64Array(chunk.buffer)[3]).toBe(CHUNK_CAPACITY);
    rec.detach();
  });

  it('times an undo and any freeze, but not time spent in the background', async () => {
    vi.useFakeTimers();
    const now = vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    try {
      const rec = await makeRecorder();
      rec.attach(document.createElement('div'), () => 0);
      const decisions = () => {
        rec.flush();
        return FakeWorker.all[0].sent.flatMap((m) => {
          if (m.type !== 'chunk') return [];
          const buf = new Float64Array(m.buffer);
          return Array.from({ length: m.count }, (_, r) => ({
            code: buf[r * RECORD_STRIDE + 15],
            ms: buf[r * RECORD_STRIDE + 5],
          }));
        });
      };
      const block = (ms: number) => vi.setSystemTime(Date.now() + ms);
      vi.advanceTimersByTime(500);
      rec.recordHistoryTiming();
      vi.advanceTimersByTime(100);
      expect(decisions().map((d) => d.code)).toEqual([
        ArbitrationDecision.HISTORY_APPLIED,
        ArbitrationDecision.HISTORY_FRAME,
        ArbitrationDecision.HISTORY_PAINTED,
      ]);

      block(5000); // Suspended in the background: the page hears about it before timers resume
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(100);
      expect(decisions()).toHaveLength(3);

      block(500);
      vi.advanceTimersByTime(100);
      const stall = decisions()[3];
      expect(stall.code).toBe(ArbitrationDecision.MAIN_THREAD_STALL);
      expect(stall.ms).toBeGreaterThanOrEqual(500);
      expect(stall.ms).toBeLessThanOrEqual(600);

      rec.detach();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps freezes from before a note was open, and stops watching when tracing is off', async () => {
    vi.useFakeTimers();
    const now = vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    try {
      const rec = await makeRecorder();
      rec.startLaunchWatch();
      const start = Date.now();
      vi.setSystemTime(start + 700);
      vi.advanceTimersByTime(100);
      rec.attach(document.createElement('div'), () => 0);
      rec.flush();
      const chunk = FakeWorker.all[0].sent[0] as Extract<
        InputRecorderToWorkerMessage,
        { type: 'chunk' }
      >;
      const buf = new Float64Array(chunk.buffer);
      expect(chunk.count).toBe(1);
      expect(buf[1]).toBe(start);
      expect(buf[15]).toBe(ArbitrationDecision.MAIN_THREAD_STALL);
      rec.detach();
      expect(vi.getTimerCount()).toBe(0);

      const off = await makeRecorder();
      off.startLaunchWatch();
      off.stopLaunchWatch();
      expect(vi.getTimerCount()).toBe(0);
      expect(FakeWorker.all).toHaveLength(0);
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });
});
