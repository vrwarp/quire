import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioSyncRecorder } from '../src/engine/audio';
import { pdfEngine } from '../src/engine/pdfEngine';
import { quireStorage } from '../src/engine/storage';
import {
  generateAndCacheThumbnail,
  getCachedThumbUrl,
  loadThumbUrl,
} from '../src/engine/thumbnails';
import { resolveEffectivePaperTheme } from '../src/engine/theme';
import type { PageDescriptor, PaperTheme } from '../src/types';

class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  muted = false;
  onmute: (() => void) | null = null;
  onended: (() => void) | null = null;
  stop = vi.fn(() => {
    this.readyState = 'ended';
  });
}

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported = (mime: string) => mime === 'audio/mp4';
  static throwOnConstruct = false;
  static emitStop = true;
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/mp4';
  ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  onpause: (() => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    if (FakeRecorder.throwOnConstruct) throw new Error('NotSupportedError');
    FakeRecorder.instances.push(this);
  }
  start() {
    this.state = 'recording';
  }
  requestData() {}
  pause() {
    this.state = 'paused';
  }
  resume() {
    this.state = 'recording';
  }
  emit(text: string) {
    this.ondataavailable?.({ data: new Blob([text]) });
  }
  /** Spec order: state flips first, then `dataavailable` and `stop` arrive in a later task. */
  stop() {
    this.state = 'inactive';
    if (!FakeRecorder.emitStop) return;
    setTimeout(() => {
      this.emit('last');
      this.onstop?.();
    }, 5);
  }
}

let tracks: FakeTrack[] = [];
let written: string[] = [];
const finalize = vi.fn(async () => {});

const lastRecorder = () => FakeRecorder.instances[FakeRecorder.instances.length - 1];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  tracks = [];
  written = [];
  FakeRecorder.instances = [];
  FakeRecorder.throwOnConstruct = false;
  FakeRecorder.emitStop = true;
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const track = new FakeTrack();
        tracks.push(track);
        return { getAudioTracks: () => [track], getTracks: () => [track] };
      }),
    },
  });
  Object.defineProperty(navigator, 'wakeLock', {
    configurable: true,
    value: { request: vi.fn(async () => ({ released: false, release: vi.fn(async () => {}) })) },
  });
  vi.spyOn(quireStorage, 'appendBlobChunk').mockImplementation(async (_key, chunk) => {
    // jsdom's Blob has no arrayBuffer/text, so identify chunks by size
    written.push(String((chunk as Blob).size));
    return 0;
  });
  finalize.mockReset();
  finalize.mockImplementation(async () => {
    written.push('finalize');
  });
  vi.spyOn(quireStorage, 'finalizeBlobStream').mockImplementation(finalize);
  vi.spyOn(quireStorage, 'updateAudioSessionCheckpoint').mockImplementation(async () => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AudioSyncRecorder capture loss', () => {
  it('leaves the recording state and notifies when the microphone track ends', async () => {
    const onInterruption = vi.fn();
    const rec = new AudioSyncRecorder({ onInterruption });
    await rec.start(0, 'n1');
    tracks[0].readyState = 'ended';
    lastRecorder().stop();
    await wait(15);
    expect(rec.recordingState).toBe('paused');
    expect(onInterruption).toHaveBeenCalledTimes(1);
    rec.resume();
    expect(rec.recordingState).toBe('paused');
    await rec.stop();
  });

  it('writes the last chunk before finalizing when the recorder already went inactive', async () => {
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'n1');
    lastRecorder().stop();
    await rec.stop();
    await wait(15);
    expect(written).toEqual(['4', 'finalize']);
  });
});

describe('AudioSyncRecorder stop()', () => {
  it('joins concurrent stops and does not double count the last segment', async () => {
    const onCheckpoint = vi.fn();
    const rec = new AudioSyncRecorder({ onCheckpoint });
    await rec.start(0, 'n1');
    await wait(20);
    const first = rec.stop();
    const second = rec.stop();
    rec.pause(); // visibilitychange -> hidden while stopping
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.segments).toHaveLength(1);
    expect(written).toEqual(['4', 'finalize']);
    expect(onCheckpoint).toHaveBeenCalledTimes(1);
    expect(onCheckpoint.mock.calls[0][1]).toHaveLength(1);
  });

  it('releases the microphone and settles when closing the file fails', async () => {
    finalize.mockRejectedValue(new Error('disk'));
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'n1');
    await rec.stop();
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(rec.recordingState).toBe('idle');
  });

  it('settles even if the recorder never fires its stop event', async () => {
    FakeRecorder.emitStop = false;
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'n1');
    vi.useFakeTimers();
    try {
      const done = vi.fn();
      void rec.stop().then(done);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(done).toHaveBeenCalled();
      expect(tracks[0].stop).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AudioSyncRecorder chunk persistence', () => {
  const failNextAppends = (count: number) => {
    for (let i = 0; i < count; i++) {
      vi.mocked(quireStorage.appendBlobChunk).mockRejectedValueOnce(new Error('QuotaExceeded'));
    }
  };

  it('retries a failed chunk before writing later ones', async () => {
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'n1');
    failNextAppends(1);
    lastRecorder().emit('a');
    await wait(5);
    lastRecorder().emit('bb');
    await rec.stop();
    expect(written).toEqual(['1', '2', '4', 'finalize']);
  });

  it('pauses and tells the user when chunks keep failing', async () => {
    const onInterruption = vi.fn();
    const rec = new AudioSyncRecorder({ onInterruption });
    await rec.start(0, 'n1');
    failNextAppends(3);
    for (const chunk of ['a', 'bb', 'ccc']) {
      lastRecorder().emit(chunk);
      await wait(2);
    }
    expect(rec.recordingState).toBe('paused');
    expect(onInterruption).toHaveBeenCalledTimes(1);
    await rec.stop();
    expect(written).toEqual(['1', '2', '3', '4', 'finalize']);
  });

  it('keeps unsaved audio when stop() cannot write it, so that a second stop saves it', async () => {
    const onInterruption = vi.fn();
    const rec = new AudioSyncRecorder({ onInterruption });
    await rec.start(0, 'n1');
    failNextAppends(2);
    await expect(rec.stop()).rejects.toThrow('QuotaExceeded');
    expect(onInterruption).toHaveBeenCalledTimes(1);
    expect(tracks[0].stop).toHaveBeenCalled();
    await rec.stop();
    expect(written).toEqual(['4', 'finalize']);
    expect(rec.recordingState).toBe('idle');
  });
});

describe('AudioSyncRecorder late final chunk', () => {
  it('does not append twice when a chunk arrives while stop() is still writing', async () => {
    FakeRecorder.emitStop = false;
    const releases: (() => void)[] = [];
    vi.mocked(quireStorage.appendBlobChunk).mockImplementation(async (_key, chunk) => {
      // The first write fails so that stop() itself has a chunk left to write
      if (releases.length === 0) {
        releases.push(() => {});
        throw new Error('busy');
      }
      await new Promise<void>((resolve) => releases.push(resolve));
      written.push(String((chunk as Blob).size));
      return 0;
    });
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'n1');
    lastRecorder().emit('a');
    await wait(5);
    vi.useFakeTimers();
    try {
      const done = rec.stop();
      await vi.advanceTimersByTimeAsync(5_000); // stop event never fires
      lastRecorder().emit('bb');
      await vi.advanceTimersByTimeAsync(1);
      while (releases.length > 1) {
        releases.splice(1, 1)[0]();
        await vi.advanceTimersByTimeAsync(1);
      }
      await done;
    } finally {
      vi.useRealTimers();
    }
    expect(written.filter((w) => w !== 'finalize')).toEqual(['1', '2']);
  });
});

describe('AudioSyncRecorder start()', () => {
  it('releases the microphone when the recorder cannot be created', async () => {
    FakeRecorder.throwOnConstruct = true;
    const rec = new AudioSyncRecorder();
    await expect(rec.start(0, 'n1')).rejects.toThrow('NotSupportedError');
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(rec.recordingState).toBe('idle');
  });

  it('opens the microphone only once when start is tapped twice', async () => {
    const first = new AudioSyncRecorder();
    const second = new AudioSyncRecorder();
    const starting = first.start(0, 'n1');
    await expect(second.start(0, 'n1')).rejects.toThrow('already in progress');
    await starting;
    expect(tracks).toHaveLength(1);
    await first.stop();
    await second.start(0, 'n1');
    await second.stop();
  });
});

describe('AudioSyncRecorder resume()', () => {
  it('stays paused and says so while the system still mutes the microphone', async () => {
    const onInterruption = vi.fn();
    const rec = new AudioSyncRecorder({ onInterruption });
    await rec.start(0, 'n1');
    tracks[0].muted = true;
    tracks[0].onmute?.();
    expect(rec.recordingState).toBe('paused');
    rec.resume();
    await wait(1);
    expect(rec.recordingState).toBe('paused');
    expect(onInterruption).toHaveBeenCalledTimes(2);
    tracks[0].muted = false;
    rec.resume();
    expect(rec.recordingState).toBe('recording');
    await rec.stop();
  });
});

describe('AudioSyncRecorder wake lock', () => {
  it('holds one screen lock across pause/resume and releases it on stop', async () => {
    const locks: { released: boolean; release: () => Promise<void> }[] = [];
    vi.mocked(navigator.wakeLock.request).mockImplementation(async () => {
      const lock = {
        released: false,
        release: async () => {
          lock.released = true;
        },
      };
      locks.push(lock);
      return lock as unknown as WakeLockSentinel;
    });
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'n1');
    await wait(1);
    rec.pause();
    rec.resume();
    await wait(1);
    await rec.stop();
    expect(locks.length).toBeGreaterThan(0);
    expect(locks.every((l) => l.released)).toBe(true);
  });

  it('starts even if the screen lock request never settles, and drops a late lock', async () => {
    const lock = { released: false, release: vi.fn(async () => {}) };
    let grant: (l: WakeLockSentinel) => void = () => {};
    vi.mocked(navigator.wakeLock.request).mockReturnValue(
      new Promise((resolve) => {
        grant = resolve;
      })
    );
    const rec = new AudioSyncRecorder();
    await rec.start(0, 'n1');
    await rec.stop();
    grant(lock as unknown as WakeLockSentinel);
    await wait(1);
    expect(lock.release).toHaveBeenCalled();
  });
});

describe('AudioSyncRecorder pause events', () => {
  it('ignores a late pause event after resuming, but reports a pause by the browser', async () => {
    const onInterruption = vi.fn();
    const rec = new AudioSyncRecorder({ onInterruption });
    await rec.start(0, 'n1');
    rec.pause();
    rec.resume();
    lastRecorder().onpause?.();
    expect(rec.recordingState).toBe('recording');
    expect(onInterruption).not.toHaveBeenCalled();
    lastRecorder().pause();
    lastRecorder().onpause?.();
    expect(rec.recordingState).toBe('paused');
    expect(onInterruption).toHaveBeenCalledTimes(1);
    await rec.stop();
  });
});

describe('thumbnails', () => {
  let live: Set<string>;
  let created: { width: number; height: number }[];

  const page = (pageId: string, widthPt = 600, heightPt = 800): PageDescriptor => ({
    pageId,
    orderKey: 'a0',
    widthPt,
    heightPt,
    source: { kind: 'template', template: 'blank', theme: 'light' },
  });

  beforeEach(() => {
    live = new Set();
    created = [];
    let n = 0;
    URL.createObjectURL = () => {
      const url = `blob:${++n}`;
      live.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => void live.delete(url);
    const ctx = new Proxy({}, { get: () => () => {}, set: () => true });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
      this: HTMLCanvasElement,
      cb
    ) {
      created.push({ width: this.width, height: this.height });
      cb({ arrayBuffer: async () => new ArrayBuffer(4) } as Blob);
    });
    vi.spyOn(quireStorage, 'saveThumbnail').mockImplementation(async () => {});
  });

  it('does not reject and still shows the new preview when storing it fails', async () => {
    vi.mocked(quireStorage.saveThumbnail).mockRejectedValue(new Error('QuotaExceeded'));
    const url = await generateAndCacheThumbnail(page('t1'), [], []);
    expect(url).not.toBeNull();
    expect(getCachedThumbUrl('t1')).toBe(url);
  });

  it('keeps the URL a mounted view may still show, without accumulating old ones', async () => {
    const first = (await generateAndCacheThumbnail(page('t2'), [], []))!;
    await generateAndCacheThumbnail(page('t2'), [], []);
    expect(live.has(first)).toBe(true);
    await generateAndCacheThumbnail(page('t2'), [], []);
    expect(live.has(first)).toBe(false);
    expect(live.size).toBe(2);
  });

  it('bounds and releases canvas memory for extremely tall pages', async () => {
    const canvases: HTMLCanvasElement[] = [];
    const create = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = create(tag);
      if (tag === 'canvas') canvases.push(el as HTMLCanvasElement);
      return el;
    });
    await generateAndCacheThumbnail(page('t4', 20, 14_400), [], []);
    expect(created[0].height).toBeLessThanOrEqual(2560);
    expect(canvases.map((c) => c.width * c.height)).toEqual([0]);
  });

  it('does not overwrite a stored PDF preview when the page cannot be rendered', async () => {
    vi.spyOn(pdfEngine, 'renderPageTile').mockResolvedValue(null);
    const pdfPage: PageDescriptor = {
      ...page('t5'),
      source: { kind: 'pdf', blobKey: 'b', pdfPageNumber: 1, rotation: 0, fileName: 'x.pdf' },
    };
    expect(await generateAndCacheThumbnail(pdfPage, [], [])).toBeNull();
    expect(quireStorage.saveThumbnail).not.toHaveBeenCalled();
  });

  it('does not let a slow cache read replace a newer thumbnail', async () => {
    let finish: (bytes: Uint8Array) => void = () => {};
    vi.spyOn(quireStorage, 'loadThumbnail').mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const loading = loadThumbUrl('t3');
    const fresh = await generateAndCacheThumbnail(page('t3'), [], []);
    finish(new Uint8Array([1]));
    expect(await loading).toBe(fresh);
    expect(getCachedThumbUrl('t3')).toBe(fresh);
  });
});

describe('resolveEffectivePaperTheme', () => {
  it('falls back to light for a theme this version does not know', () => {
    const source = { kind: 'template', template: 'lined', theme: 'sepia' as PaperTheme } as const;
    expect(resolveEffectivePaperTheme(source, 'light', 'off')).toBe('light');
    expect(resolveEffectivePaperTheme({ ...source, theme: 'cream' }, 'light', 'off')).toBe('cream');
  });
});
