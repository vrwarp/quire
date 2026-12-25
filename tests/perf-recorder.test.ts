import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/engine/storage', () => ({
  createId: (prefix: string) => `${prefix}_1`,
  quireStorage: {
    appendBlobChunk: vi.fn(async () => 0),
    finalizeBlobStream: vi.fn(async () => {}),
    updateAudioSessionCheckpoint: vi.fn(async () => {}),
  },
}));

import { AudioSyncRecorder } from '../src/engine/audio';

class FakeMediaRecorder {
  static isTypeSupported = () => true;
  static failConstruct = false;
  state = 'inactive';
  ondataavailable: unknown = null;
  onpause: unknown = null;
  onstop: (() => void) | null = null;
  constructor() {
    if (FakeMediaRecorder.failConstruct) throw new Error('NotSupportedError');
  }
  start() {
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

  it('closes the microphone when MediaRecorder cannot be constructed', async () => {
    FakeMediaRecorder.failConstruct = true;
    const rec = new AudioSyncRecorder();
    await expect(rec.start(0, 'note')).rejects.toThrow('NotSupportedError');
    expect(track.stop).toHaveBeenCalledTimes(1);
  });
});
