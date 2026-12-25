import type { AudioSegment, AudioSession } from '../types';
import { createId, quireStorage } from './storage';
import { logDiagnostic } from './diagnostics';

/**
 * Crash-Safe Audio Recording & Stroke-Timestamp Clock (FR-AUD-01..04).
 *
 * - Uses hardware AAC (`audio/mp4`) on iPadOS/Safari with WebM/Opus fallback on Chromium/Firefox.
 * - Streams encoded 10-second chunks via `O(1)` OPFS `FileSystemSyncAccessHandle` byte appends
 *   and checkpoints `durationMs` + `segments` to SQLite every 10s so crashes/battery exhaustion
 *   recover playable audio with accurate duration (NFR 6.1).
 * - Holds `navigator.wakeLock.request('screen')` on iPadOS 18.4+ PWAs (with hidden looping
 *   `<video playsinline>` fallback for iPadOS <18.4) and cleanly segments on `visibilitychange`
 *   or unexpected mic track mute.
 */

export type RecordingState = 'idle' | 'recording' | 'paused';

// Minimal 1x1 silent MP4 data URI for iPadOS <18.4 Wake Lock fallback when navigator.wakeLock is absent
const SILENT_FALLBACK_VIDEO =
  'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAu1tZGF0AAACrgYF//+q3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE0OCByMjY0MyA1YzY1NzA0IC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlyaWdodCAyMDAzLTIwMTUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtaWQ9MiBiX2FkYXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj0yNSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgZmlsbGVyPTEgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAAW1lAQAA//8=';

const RECORDER_STOP_TIMEOUT_MS = 4000;
/** Consecutive 10s flush failures tolerated (and buffered) before recording is paused. */
const MAX_FLUSH_FAILURES = 3;

const CAPTURE_LOST_MESSAGE =
  'The microphone was disconnected. Stop the recording to save the audio captured so far.';

/** True while some recorder holds or requests the microphone; a second one would leak a live mic. */
let micInUse = false;

export class AudioSyncRecorder {
  private mediaRecorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private fallbackVideoEl: HTMLVideoElement | null = null;
  private state: RecordingState = 'idle';
  private noteId: string | null = null;
  private sessionId: string | null = null;
  private blobKey: string | null = null;
  private mimeType = 'audio/mp4';
  private accumulatedMs = 0;
  private segmentStartPerf = 0;
  private segments: AudioSegment[] = [];
  private onInterruption?: (reason: string) => void;
  private onCheckpoint?: (durationMs: number, segments: AudioSegment[]) => void;
  private visibilityListener: (() => void) | null = null;
  private pendingFlushChain: Promise<void> = Promise.resolve();
  /** Encoded chunks not yet on disk, oldest first. A chunk leaves only once its append succeeded. */
  private pendingChunks: Blob[] = [];
  private flushFailures = 0;
  /** Settles on the recorder's `stop` event, i.e. after its final `dataavailable` was delivered. */
  private recorderStopped: Promise<void> = Promise.resolve();
  private isStopping = false;
  private stopPromise: Promise<{ durationMs: number; segments: AudioSegment[] }> | null = null;

  constructor(options?: {
    onInterruption?: (reason: string) => void;
    onCheckpoint?: (durationMs: number, segments: AudioSegment[]) => void;
  }) {
    this.onInterruption = options?.onInterruption;
    this.onCheckpoint = options?.onCheckpoint;
  }

  get recordingState(): RecordingState {
    return this.state;
  }

  get activeSessionId(): string | null {
    return this.sessionId;
  }

  get activeNoteId(): string | null {
    return this.noteId;
  }

  getElapsedMs(): number {
    if (this.state === 'recording') {
      return Math.round(this.accumulatedMs + (performance.now() - this.segmentStartPerf));
    }
    return Math.round(this.accumulatedMs);
  }

  private pickSupportedMimeType(): string {
    if (typeof MediaRecorder === 'undefined') return 'audio/mp4';
    const candidates = [
      'audio/mp4;codecs=mp4a.40.2',
      'audio/mp4',
      'audio/webm;codecs=opus',
      'audio/webm',
    ];
    for (const mime of candidates) {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    }
    return '';
  }

  async start(existingSessionCount: number, noteId?: string): Promise<AudioSession> {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      throw new Error('Microphone access is unavailable in this browser context.');
    }
    if (micInUse) throw new Error('A recording is already in progress.');
    micInUse = true;
    try {
      return await this.startCapture(existingSessionCount, noteId);
    } catch (err) {
      micInUse = false;
      // e.g. MediaRecorder rejected the format after the mic was granted: do not leave it live
      if (this.visibilityListener) {
        document.removeEventListener('visibilitychange', this.visibilityListener);
        this.visibilityListener = null;
      }
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = null;
      this.mediaRecorder = null;
      this.state = 'idle';
      throw err;
    }
  }

  private async startCapture(existingSessionCount: number, noteId?: string): Promise<AudioSession> {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.mimeType = this.pickSupportedMimeType();
    this.noteId = noteId ?? null;
    this.sessionId = createId('aud');
    this.blobKey = `audio_${this.sessionId}`;
    this.accumulatedMs = 0;
    this.segments = [];
    this.segmentStartPerf = performance.now();

    const options: MediaRecorderOptions = { audioBitsPerSecond: 48_000 };
    if (this.mimeType) options.mimeType = this.mimeType;

    this.mediaRecorder = new MediaRecorder(this.stream, options);
    // None of our candidates is supported: record in the browser's default format instead
    if (!this.mimeType) this.mimeType = this.mediaRecorder.mimeType || 'audio/webm';
    this.mediaRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        const chunk = ev.data;
        this.enqueueChunkFlush(chunk);
      }
    };

    // The recorder also stops by itself (all tracks ended, encoder error), not only through stop()
    this.isStopping = false;
    const recorder = this.mediaRecorder;
    this.recorderStopped = new Promise<void>((resolve) => {
      recorder.onstop = () => {
        resolve();
        this.handleCaptureLost(recorder);
      };
    });
    recorder.onerror = () => this.handleCaptureLost(recorder);

    this.mediaRecorder.onpause = () => {
      // The event is asynchronous: after a quick pause/resume it arrives while recording again
      if (this.state === 'recording' && recorder.state === 'paused') {
        this.closeActiveSegment();
        this.state = 'paused';
        this.onInterruption?.('Audio input was interrupted. Recording paused safely.');
      }
    };

    const audioTrack = this.stream.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.onmute = () => {
        if (this.state === 'recording') {
          this.pause();
          this.onInterruption?.('Audio input was interrupted. Recording paused safely.');
        }
      };
      audioTrack.onended = () => this.handleCaptureLost(recorder);
    }

    // Listen to visibilitychange for screen-lock / app-switch segmentation & WakeLock re-acquire
    if (typeof document !== 'undefined') {
      this.visibilityListener = () => {
        if (document.visibilityState === 'hidden') {
          if (this.state === 'recording') {
            this.pause();
            this.onInterruption?.('Screen locked or app backgrounded — recording paused safely.');
          }
        } else if (document.visibilityState === 'visible') {
          if (this.state === 'recording') {
            void this.acquireWakeLock();
          }
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }

    // 10-second crash-safe streaming flush interval (PRD NFR 6.1)
    this.mediaRecorder.start(10_000);
    this.state = 'recording';
    // Not awaited: recording already runs, and the caller needs the session to be able to stop it
    void this.acquireWakeLock();

    return {
      id: this.sessionId,
      name: `Recording ${existingSessionCount + 1}`,
      createdAt: Date.now(),
      durationMs: 0,
      mimeType: this.mimeType,
      blobKey: this.blobKey,
      segments: [],
    };
  }

  private enqueueChunkFlush(chunk: Blob): void {
    const key = this.blobKey;
    const noteId = this.noteId;
    const sessionId = this.sessionId;
    if (!key) return;

    this.pendingChunks.push(chunk);
    this.pendingFlushChain = this.pendingFlushChain
      .then(async () => {
        await this.drainPendingChunks(key);
        const elapsed = this.getElapsedMs();
        const liveSegments: AudioSegment[] =
          this.state === 'recording'
            ? [...this.segments, { startMs: Math.round(this.accumulatedMs), endMs: elapsed }]
            : [...this.segments];
        if (noteId && sessionId) {
          await quireStorage.updateAudioSessionCheckpoint(noteId, sessionId, elapsed, liveSegments);
        }
        this.onCheckpoint?.(elapsed, liveSegments);
      })
      .catch((err) => {
        logDiagnostic('error', 'audio', 'Failed to flush 10s audio chunk to OPFS', err);
        if (this.pendingChunks.length === 0) return;
        this.flushFailures += 1;
        if (this.flushFailures >= MAX_FLUSH_FAILURES && this.state === 'recording') {
          this.flushFailures = 0;
          this.pause();
          this.onInterruption?.(
            'Recording paused: audio cannot be saved right now. Storage may be full.'
          );
        }
      });
  }

  /** Writes queued chunks strictly in order: a skipped chunk would corrupt everything after it. */
  private async drainPendingChunks(key: string): Promise<void> {
    while (this.pendingChunks.length > 0) {
      await quireStorage.appendBlobChunk(key, this.pendingChunks[0]);
      this.pendingChunks.shift();
    }
    this.flushFailures = 0;
  }

  /** The microphone or encoder died under us: freeze the clock and tell the UI to stop and save. */
  private handleCaptureLost(recorder: MediaRecorder): void {
    if (this.isStopping || this.mediaRecorder !== recorder || this.state !== 'recording') return;
    this.closeActiveSegment();
    this.state = 'paused';
    this.onInterruption?.(CAPTURE_LOST_MESSAGE);
  }

  private closeActiveSegment(): void {
    const segStart = Math.round(this.accumulatedMs);
    this.accumulatedMs += performance.now() - this.segmentStartPerf;
    this.segments.push({ startMs: segStart, endMs: Math.round(this.accumulatedMs) });
  }

  pause(): void {
    if (this.state !== 'recording' || !this.mediaRecorder) return;
    const segStart = Math.round(this.accumulatedMs);
    this.accumulatedMs += performance.now() - this.segmentStartPerf;
    this.segments.push({ startMs: segStart, endMs: Math.round(this.accumulatedMs) });
    if (this.mediaRecorder.state === 'recording') {
      try {
        this.mediaRecorder.requestData();
      } catch {
        // ignore if unsupported
      }
      this.mediaRecorder.pause();
    }
    this.state = 'paused';
  }

  resume(): void {
    if (this.state !== 'paused' || !this.mediaRecorder || this.isStopping) return;
    const track = this.stream?.getAudioTracks()[0];
    if (this.mediaRecorder.state === 'inactive' || track?.readyState === 'ended') {
      // A stopped recorder cannot be restarted into the same file. Deferred so that the caller's
      // own "recording" UI update runs first and this one wins.
      queueMicrotask(() => this.onInterruption?.(CAPTURE_LOST_MESSAGE));
      return;
    }
    if (track?.muted) {
      // `mute` does not fire again, so resuming now would silently record nothing
      queueMicrotask(() =>
        this.onInterruption?.('The microphone is in use elsewhere. Resume when it is free again.')
      );
      return;
    }
    this.segmentStartPerf = performance.now();
    if (this.mediaRecorder.state === 'paused') {
      this.mediaRecorder.resume();
    }
    this.state = 'recording';
    void this.acquireWakeLock();
  }

  stop(): Promise<{ durationMs: number; segments: AudioSegment[] }> {
    // A second Stop tap joins the stop in progress instead of finalizing underneath it
    this.stopPromise ??= this.stopOnce().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  private async stopOnce(): Promise<{ durationMs: number; segments: AudioSegment[] }> {
    if (!this.mediaRecorder) {
      return { durationMs: Math.round(this.accumulatedMs), segments: [...this.segments] };
    }
    if (this.state === 'recording') {
      this.closeActiveSegment();
      // Freeze the clock now: the final chunk's checkpoint, or the app being hidden while we wait
      // for storage, would otherwise count this segment a second time.
      this.state = 'paused';
    }

    const recorder = this.mediaRecorder;
    this.isStopping = true;
    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
    // Even an already inactive recorder may still have its last chunk and `stop` event queued.
    // Bounded, because WebKit can drop the `stop` event after an audio session interruption.
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.recorderStopped,
      new Promise<void>((resolve) => {
        stopTimer = setTimeout(resolve, RECORDER_STOP_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(stopTimer);

    // Release the microphone before touching storage, so a slow or failing disk cannot keep it live
    if (this.visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }

    if (this.stream) micInUse = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    await this.releaseWakeLock();

    const key = this.blobKey;
    if (key) {
      // Drain on the chain: a chunk arriving late (stop event timed out) starts its own drain, and
      // two drains side by side would append one chunk twice and drop the next
      const drained = this.pendingFlushChain.then(() => this.drainPendingChunks(key));
      this.pendingFlushChain = drained.catch(() => {});
      try {
        await drained;
      } catch (err) {
        // Keep the unsaved chunks and stay stoppable, so that tapping Stop again retries them
        this.isStopping = false;
        this.onInterruption?.(
          'The end of the recording could not be saved. Free up storage, then stop again to retry.'
        );
        throw err;
      }
      try {
        await quireStorage.finalizeBlobStream(key);
      } catch (err) {
        // Every chunk was already flushed when it was appended; only closing the handle failed
        logDiagnostic('error', 'audio', 'Failed to close the audio stream', err);
      }
    }
    this.mediaRecorder = null;
    this.state = 'idle';

    const finalDuration = Math.round(this.accumulatedMs);
    const finalSegments = [...this.segments];
    if (this.noteId && this.sessionId) {
      await quireStorage
        .updateAudioSessionCheckpoint(this.noteId, this.sessionId, finalDuration, finalSegments)
        .catch((err) => {
          logDiagnostic('error', 'audio', 'Failed to save the final audio duration', err);
        });
    }

    return {
      durationMs: finalDuration,
      segments: finalSegments,
    };
  }

  private async acquireWakeLock(): Promise<void> {
    // Overwriting a held sentinel would orphan it and keep the screen on after stop()
    if (this.wakeLock && !this.wakeLock.released) return;
    try {
      if ('wakeLock' in navigator && navigator.wakeLock?.request) {
        const lock = await navigator.wakeLock.request('screen');
        const held = this.wakeLock as WakeLockSentinel | null;
        if (!this.stream || (held && !held.released)) {
          // Stopped, or another request won, while this one was pending
          await lock.release().catch(() => {});
          return;
        }
        this.wakeLock = lock;
        this.removeFallbackVideo();
        return;
      }
    } catch {
      // Fall through to hidden video fallback for iPadOS <18.4
    }

    if (!this.stream) return;
    if (this.fallbackVideoEl) {
      // iPadOS pauses the element while the app is in the background
      await this.fallbackVideoEl.play().catch(() => {});
      return;
    }
    if (typeof document !== 'undefined') {
      try {
        const video = document.createElement('video');
        video.setAttribute('playsinline', '');
        video.muted = true;
        video.loop = true;
        video.src = SILENT_FALLBACK_VIDEO;
        video.style.cssText =
          'position:fixed;width:1px;height:1px;opacity:0.001;pointer-events:none;top:0;left:0;';
        document.body.appendChild(video);
        // Tracked before play() settles, so an overlapping acquire or stop() cannot orphan a looping video
        this.fallbackVideoEl = video;
        await video.play().catch(() => {});
      } catch {
        // Non-fatal
      }
    }
  }

  private removeFallbackVideo(): void {
    if (!this.fallbackVideoEl) return;
    try {
      this.fallbackVideoEl.pause();
      this.fallbackVideoEl.remove();
    } catch {
      // ignore
    }
    this.fallbackVideoEl = null;
  }

  private async releaseWakeLock(): Promise<void> {
    try {
      await this.wakeLock?.release();
    } catch {
      // ignore
    }
    this.wakeLock = null;
    this.removeFallbackVideo();
  }
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
