import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/engine/storage', () => ({
  createId: (prefix: string) => `${prefix}_1`,
  quireStorage: {
    appendBlobChunk: vi.fn(async () => 0),
    finalizeBlobStream: vi.fn(async () => {}),
    updateAudioSessionCheckpoint: vi.fn(async () => {}),
  },
}));

import { gunzipSync, strFromU8 } from 'fflate';
import { AudioSyncRecorder } from '../src/engine/audio';
import { quireStorage } from '../src/engine/storage';
import { InputTraceRecorder } from '../src/engine/inputRecorder';
import {
  ArbitrationDecision,
  CHUNK_CAPACITY,
  RECORD_STRIDE,
  decodeRecordAt,
  type InputRecorderFromWorkerMessage,
  type InputRecorderToWorkerMessage,
} from '../src/engine/inputRecorderProtocol';

class FakeMediaRecorder {
  static isTypeSupported = () => true;
  static failConstruct = false;
  static failStart = false;
  state = 'inactive';
  ondataavailable: unknown = null;
  onpause: unknown = null;
  onstop: (() => void) | null = null;
  constructor() {
    if (FakeMediaRecorder.failConstruct) throw new Error('NotSupportedError');
  }
  start() {
    if (FakeMediaRecorder.failStart) throw new Error('NotSupportedError');
    this.state = 'recording';
  }
  pause() {
    this.state = 'paused';
  }
  resume() {
    this.state = 'recording';
  }
  requestData() {}
  stop() {
    this.state = 'inactive';
    this.onstop?.();
  }
}

class FakeSentinel {
  released = false;
  async release() {
    this.released = true;
  }
}

describe('AudioSyncRecorder power usage', () => {
  let sentinels: FakeSentinel[];
  let track: { stop: ReturnType<typeof vi.fn>; onmute: unknown };

  beforeEach(() => {
    sentinels = [];
    track = { stop: vi.fn(), onmute: null };
    FakeMediaRecorder.failConstruct = false;
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
      },
    });
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: vi.fn(async () => {
          const s = new FakeSentinel();
          sentinels.push(s);
          return s;
        }),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'mediaDevices');
    Reflect.deleteProperty(navigator, 'wakeLock');
  });

  it('leaves no screen wake lock held after pause/resume cycles and stop', async () => {
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'note');
    rec.pause();
    rec.resume();
    rec.pause();
    rec.resume();
    await rec.stop();
    await Promise.resolve();
    expect(sentinels).toHaveLength(1);
    expect(sentinels.every((s) => s.released)).toBe(true);
  });

  it('re-acquires the wake lock on resume once the system released it', async () => {
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'note');
    rec.pause();
    sentinels[0].released = true;
    rec.resume();
    await Promise.resolve();
    expect(sentinels).toHaveLength(2);
    await rec.stop();
    expect(sentinels[1].released).toBe(true);
  });

  it('releases a wake lock that is granted only after stop()', async () => {
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'note');
    rec.pause();
    sentinels[0].released = true;
    const late = new FakeSentinel();
    let grant: (s: FakeSentinel) => void = () => {};
    vi.mocked(navigator.wakeLock.request).mockImplementationOnce(
      () => new Promise((resolve) => (grant = resolve as unknown as typeof grant))
    );
    rec.resume();
    await rec.stop();
    grant(late);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(late.released).toBe(true);
  });

  it('closes the microphone when MediaRecorder refuses to start', async () => {
    FakeMediaRecorder.failStart = true;
    const rec = new AudioSyncRecorder();
    await expect(rec.start(0, 'note')).rejects.toThrow('NotSupportedError');
    FakeMediaRecorder.failStart = false;
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('closes the microphone when MediaRecorder cannot be constructed', async () => {
    FakeMediaRecorder.failConstruct = true;
    const rec = new AudioSyncRecorder();
    await expect(rec.start(0, 'note')).rejects.toThrow('NotSupportedError');
    expect(track.stop).toHaveBeenCalledTimes(1);
  });
});

describe('AudioSyncRecorder.stop', () => {
  it('releases mic and wake lock even when finalizing storage fails, and can be retried', async () => {
    const stopTrack = vi.fn();
    const track = { stop: stopTrack, onmute: null };
    const lock = new FakeSentinel();
    FakeMediaRecorder.failConstruct = false;
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
      },
    });
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: async () => lock },
    });
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'note');
    vi.mocked(quireStorage.finalizeBlobStream).mockRejectedValueOnce(new Error('disk full'));
    await expect(rec.stop()).rejects.toThrow('disk full');
    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(lock.released).toBe(true);
    await rec.stop();
    expect(rec.recordingState).toBe('idle');
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'mediaDevices');
    Reflect.deleteProperty(navigator, 'wakeLock');
  });
});

describe('input trace worker', () => {
  type SyncHandle = {
    getSize: () => number;
    truncate: (n: number) => void;
    write: (v: Uint8Array, o: { at: number }) => number;
    read: (v: Uint8Array, o: { at: number }) => number;
    flush: ReturnType<typeof vi.fn>;
    close: () => void;
  };

  const makeHandle = (): SyncHandle => {
    let file = new Uint8Array(0);
    return {
      getSize: () => file.length,
      truncate: (n) => {
        file = file.slice(0, n);
      },
      write: (v, { at }) => {
        if (at + v.length > file.length) {
          const grown = new Uint8Array(at + v.length);
          grown.set(file);
          file = grown;
        }
        file.set(v, at);
        return v.length;
      },
      read: (v, { at }) => {
        const src = file.subarray(at, at + v.length);
        v.set(src);
        return src.length;
      },
      flush: vi.fn(),
      close: () => {},
    };
  };

  const bootWorker = async (handle: SyncHandle | null) => {
    vi.resetModules();
    const sent: InputRecorderFromWorkerMessage[] = [];
    vi.stubGlobal('postMessage', (msg: InputRecorderFromWorkerMessage) => sent.push(msg));
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: handle
        ? {
            getDirectory: async () => ({
              getFileHandle: async () => ({ createSyncAccessHandle: async () => handle }),
            }),
          }
        : undefined,
    });
    await import('../src/workers/inputRecorder.worker');
    const onmessage = self.onmessage as unknown as (ev: {
      data: InputRecorderToWorkerMessage;
    }) => Promise<void>;
    return { sent, post: (data: InputRecorderToWorkerMessage) => onmessage({ data }) };
  };

  const makeChunk = (first: number, count = CHUNK_CAPACITY) => {
    const arr = new Float64Array(CHUNK_CAPACITY * RECORD_STRIDE);
    for (let i = 0; i < count; i++) {
      const n = first + i;
      arr.set(
        [n * 4.17, n * 4.16, 2, 7, 1, 100 + n / 3, 200 + n / 7, 0.4, 1, 1, 0.9, 1.2, 1, 2, 3],
        i * RECORD_STRIDE
      );
      if (n % 97 === 0) arr[i * RECORD_STRIDE + 15] = ArbitrationDecision.ACCEPTED_PEN;
    }
    return arr;
  };

  const meta = {
    exportedAt: 'now',
    userAgent: 'ua',
    platform: 'p',
    dpr: 2,
    viewportW: 1,
    viewportH: 1,
    standalone: false,
  };

  const exportText = (sent: InputRecorderFromWorkerMessage[], reqId: number) => {
    const msg = sent.find((m) => m.type === 'export-result' && m.reqId === reqId);
    if (msg?.type !== 'export-result') throw new Error('no export');
    const joined = new Uint8Array(msg.buffers.reduce((sum, b) => sum + b.byteLength, 0));
    let at = 0;
    for (const b of msg.buffers) {
      joined.set(new Uint8Array(b), at);
      at += b.byteLength;
    }
    return { text: strFromU8(msg.compressed ? gunzipSync(joined) : joined), msg };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'storage');
    self.onmessage = null;
  });

  for (const storage of ['opfs', 'memory'] as const) {
    for (const codec of ['native', 'fflate', 'none'] as const) {
      it(`exports every record in order (${storage}, ${codec})`, async () => {
        if (codec === 'fflate') vi.stubGlobal('CompressionStream', undefined);
        const { sent, post } = await bootWorker(storage === 'opfs' ? makeHandle() : null);
        const expected: string[] = [];
        for (let c = 0; c < 10; c++) {
          const arr = makeChunk(c * CHUNK_CAPACITY);
          for (let i = 0; i < CHUNK_CAPACITY; i++) {
            expected.push(JSON.stringify(decodeRecordAt(arr, i)));
          }
          await post({ type: 'chunk', buffer: arr.buffer as ArrayBuffer, count: CHUNK_CAPACITY });
        }
        const done = post({ type: 'export', reqId: 1, compress: codec !== 'none', meta });
        // Arrives while the export is in flight: must neither join nor disturb it
        await post({
          type: 'chunk',
          buffer: makeChunk(90_000).buffer as ArrayBuffer,
          count: codec === 'native' ? CHUNK_CAPACITY : 0,
        });
        await done;
        const { text, msg } = exportText(sent, 1);
        const lines = text.trimEnd().split('\n');
        const header = JSON.parse(lines[0]);
        expect(header.schema).toBe('quire-input-trace-v1');
        expect(header.stats.retainedRecords).toBe(msg.recordCount);
        const body = lines.slice(1);
        expect(body).toHaveLength(msg.recordCount);
        expect(body.slice(0, expected.length)).toEqual(expected);
      });
    }
  }

  it('finishes an export intact when a capture write fails while it is running', async () => {
    const handle = makeHandle();
    let closed = false;
    const read = handle.read;
    let duringRead: (() => void) | null = null;
    handle.read = (v, o) => {
      if (closed) throw new Error('InvalidStateError');
      duringRead?.();
      duringRead = null;
      return read(v, o);
    };
    handle.close = () => {
      closed = true;
    };
    const { sent, post } = await bootWorker(handle);
    for (let c = 0; c < 10; c++) {
      const buffer = makeChunk(c * CHUNK_CAPACITY).buffer as ArrayBuffer;
      await post({ type: 'chunk', buffer, count: CHUNK_CAPACITY });
    }
    // While the export reads: the disk fills up and enough chunks arrive to force a write
    duringRead = () => {
      handle.write = () => {
        throw new Error('QuotaExceededError');
      };
      for (let c = 10; c < 18; c++) {
        const buffer = makeChunk(c * CHUNK_CAPACITY).buffer as ArrayBuffer;
        void post({ type: 'chunk', buffer, count: CHUNK_CAPACITY });
      }
    };
    await post({ type: 'export', reqId: 1, compress: true, meta });
    const { text, msg } = exportText(sent, 1);
    expect(msg.recordCount).toBe(10 * CHUNK_CAPACITY);
    expect(text.trimEnd().split('\n')).toHaveLength(msg.recordCount + 1);
    expect(closed).toBe(true);
  });

  it('syncs storage only when records were written since the last sync', async () => {
    const handle = makeHandle();
    const { post } = await bootWorker(handle);
    await post({ type: 'persist' });
    expect(handle.flush).toHaveBeenCalledTimes(0);
    await post({ type: 'chunk', buffer: makeChunk(0).buffer as ArrayBuffer, count: 3 });
    await post({ type: 'persist' });
    await post({ type: 'persist' });
    expect(handle.flush).toHaveBeenCalledTimes(1);
    expect(handle.getSize()).toBe(3 * RECORD_STRIDE * 8);
  });
});

describe('InputTraceRecorder while disabled', () => {
  const spawned = vi.fn();

  const stubStorage = (getFileHandle: () => Promise<unknown>) => {
    spawned.mockClear();
    vi.stubGlobal(
      'Worker',
      class {
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        constructor() {
          spawned();
        }
        postMessage(msg: { type: string; reqId: number }) {
          if (msg.type === 'stats') {
            this.onmessage?.({ data: { type: 'stats', reqId: msg.reqId, stats: { retainedRecords: 9 } } });
          }
        }
      }
    );
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => ({ getFileHandle }) },
    });
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'storage');
  });

  it('reports empty stats without spawning a worker when no trace is stored', async () => {
    stubStorage(async () => {
      throw new DOMException('missing', 'NotFoundError');
    });
    expect((await new InputTraceRecorder().getStats())?.retainedRecords).toBe(0);
    stubStorage(async () => ({ getFile: async () => ({ size: 0 }) }));
    expect((await new InputTraceRecorder().getStats())?.retainedRecords).toBe(0);
    expect(spawned).not.toHaveBeenCalled();
  });

  it('asks the worker when a trace is stored or its presence is unknown', async () => {
    stubStorage(async () => ({ getFile: async () => ({ size: 128 }) }));
    expect((await new InputTraceRecorder().getStats())?.retainedRecords).toBe(9);
    stubStorage(async () => {
      throw new DOMException('private browsing', 'SecurityError');
    });
    expect((await new InputTraceRecorder().getStats())?.retainedRecords).toBe(9);
    expect(spawned).toHaveBeenCalledTimes(1);
  });
});

describe('InputTraceRecorder capture buffers', () => {
  it('keeps every record across chunk boundaries and re-attachment', () => {
    const received: number[] = [];
    vi.stubGlobal(
      'Worker',
      class {
        postMessage(msg: InputRecorderToWorkerMessage) {
          if (msg.type !== 'chunk') return;
          const arr = new Float64Array(msg.buffer);
          for (let i = 0; i < msg.count; i++) received.push(arr[i * RECORD_STRIDE + 3]);
        }
      }
    );
    const rec = new InputTraceRecorder();
    const el = document.createElement('div');
    let id = 0;
    for (let round = 0; round < 2; round++) {
      rec.attach(el, () => 0);
      for (let i = 0; i < CHUNK_CAPACITY * 3 + 5; i++) {
        rec.recordDecision(ArbitrationDecision.ACCEPTED_PEN, id++);
      }
      rec.detach();
      rec.recordDecision(ArbitrationDecision.ACCEPTED_PEN, -1);
    }
    vi.unstubAllGlobals();
    expect(received).toEqual(Array.from({ length: id }, (_, i) => i));
  });
});
