/**
 * Zero-Allocation Main-Thread Capture Shim for the Dedicated Input Telemetry Recorder Worker.
 *
 * - Strictly `{ capture: true, passive: true }` listeners: never blocks WebKit's compositor
 *   scrolling or 120 Hz ProMotion ink path.
 * - Zero heap allocations on the hot path: writes 16 numeric Float64 values directly into a
 *   pre-allocated 64 KB `Float64Array` chunk and transfers the `ArrayBuffer` in O(1) zero-copy
 *   to `inputRecorder.worker.ts` (which recycles buffers back into `pool`).
 * - Completely dormant (zero listeners, zero worker) unless enabled via `settings.recordInputTrace`.
 */

import {
  ArbitrationDecision,
  CHUNK_CAPACITY,
  InputEventKind,
  InputFlagBits,
  InputTypeCode,
  OPFS_TRACE_FILENAME,
  RECORD_STRIDE,
  encodePointerType,
  type ArbitrationDecisionCode,
  type InputEventKindCode,
  type InputRecorderFromWorkerMessage,
  type InputRecorderStats,
  type InputRecorderToWorkerMessage,
  type InputTraceMeta,
  type InputTypeCodeValue,
} from './inputRecorderProtocol';
import { logDiagnostic } from './diagnostics';

type SafariGestureEvent = Event & { scale?: number; clientX?: number; clientY?: number };

const NO_BUFFER = new Float64Array(0);

const HEARTBEAT_MS = 50;
/** Shorter gaps between heartbeats are ordinary frames and timer jitter. */
const STALL_MIN_MS = 150;
/** Two frames at 60 Hz: anything longer is visible while writing. */
const LATE_FRAME_MS = 32;
const MAX_LAUNCH_STALLS = 100;

export class InputTraceRecorder {
  private worker: Worker | null = null;
  private active = false;
  private target: HTMLElement | null = null;
  private getContextFlags: (() => number) | null = null;

  // Chunks are allocated by attach() and dropped by detach(): tracing is off for nearly everyone
  private activeBuf: Float64Array = NO_BUFFER;
  private writeCount = 0;
  private pool: Float64Array[] = [];
  private idleFlushTimer = 0;
  private heartbeatTimer = 0;
  private lastBeat = 0;
  private frameId = 0;
  private lastFrame = 0;
  /** Freezes seen before a note was open, as start/end pairs: attach() moves them into the trace. */
  private launchStalls: number[] = [];

  private reqSeq = 1;
  private pendingStats = new Map<number, (stats: InputRecorderStats | null) => void>();
  private pendingExport = new Map<
    number,
    (res: { blob: Blob; filename: string; recordCount: number } | null) => void
  >();
  private workerFailureLogged = false;

  get isActive(): boolean {
    return this.active;
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    if (typeof Worker === 'undefined') return null;
    try {
      const worker = new Worker(
        new URL('../workers/inputRecorder.worker.ts', import.meta.url),
        { type: 'module', name: 'quire-input-recorder' }
      );
      worker.onmessage = (ev: MessageEvent<InputRecorderFromWorkerMessage>) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === 'recycle') {
          if (this.active && this.pool.length < 4 && msg.buffer.byteLength === CHUNK_CAPACITY * RECORD_STRIDE * 8) {
            this.pool.push(new Float64Array(msg.buffer));
          }
        } else if (msg.type === 'stats') {
          const cb = this.pendingStats.get(msg.reqId);
          if (cb) {
            this.pendingStats.delete(msg.reqId);
            cb(msg.stats);
          }
        } else if (msg.type === 'export-result') {
          const cb = this.pendingExport.get(msg.reqId);
          if (cb) {
            this.pendingExport.delete(msg.reqId);
            const mime = msg.compressed ? 'application/gzip' : 'application/x-ndjson';
            const ext = msg.compressed ? 'jsonl.gz' : 'jsonl';
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const blob = new Blob(msg.buffers, { type: mime });
            cb({
              blob,
              filename: `quire-input-trace-${stamp}.${ext}`,
              recordCount: msg.recordCount,
            });
          }
        } else if (msg.type === 'export-error') {
          logDiagnostic('error', 'inputRecorder', 'Input trace export failed', msg.message);
          const cb = this.pendingExport.get(msg.reqId);
          this.pendingExport.delete(msg.reqId);
          cb?.(null);
        }
      };
      // Fires when the worker script cannot load (offline with a stale cache) or start
      worker.onerror = (ev) => {
        if (this.worker === worker) this.dropFailedWorker(worker, ev.message);
      };
      this.worker = worker;
      return worker;
    } catch {
      return null;
    }
  }

  /** Nothing will ever answer from this worker: settle its callers and let the next use start anew. */
  private dropFailedWorker(worker: Worker, message: string | undefined): void {
    if (!this.workerFailureLogged) {
      // Once only: the settings dialog polls, and repeats would push real entries out of the log
      this.workerFailureLogged = true;
      logDiagnostic('error', 'inputRecorder', 'Input recorder worker failed', message);
    }
    worker.terminate();
    this.worker = null;
    const waiting = [...this.pendingStats.values(), ...this.pendingExport.values()];
    this.pendingStats.clear();
    this.pendingExport.clear();
    for (const settle of waiting) settle(null);
  }

  attach(target: HTMLElement, getContextFlags: () => number): void {
    if (this.active) this.detach();
    if (!this.ensureWorker()) return;

    this.target = target;
    this.getContextFlags = getContextFlags;
    this.activeBuf = new Float64Array(CHUNK_CAPACITY * RECORD_STRIDE);
    this.pool.push(new Float64Array(CHUNK_CAPACITY * RECORD_STRIDE));
    this.active = true;

    const opts: AddEventListenerOptions = { capture: true, passive: true };
    target.addEventListener('pointerdown', this.onPointerDown, opts);
    target.addEventListener('pointermove', this.onPointerMove, opts);
    target.addEventListener('pointerup', this.onPointerUp, opts);
    target.addEventListener('pointercancel', this.onPointerCancel, opts);
    target.addEventListener('touchstart', this.onTouchStart, opts);
    target.addEventListener('touchmove', this.onTouchMove, opts);
    target.addEventListener('touchend', this.onTouchEnd, opts);
    target.addEventListener('touchcancel', this.onTouchCancel, opts);
    target.addEventListener('gesturestart', this.onGestureStart, opts);
    target.addEventListener('gesturechange', this.onGestureChange, opts);
    target.addEventListener('gestureend', this.onGestureEnd, opts);
    // A reload, app switch or process kill would otherwise take the newest records (the ones
    // leading up to whatever went wrong) with it: push them to durable storage on the way out.
    window.addEventListener('pagehide', this.onPageHidden);
    document.addEventListener('visibilitychange', this.onPageHidden);
    // Attaching runs at the end of opening a note: catch a freeze that is still in progress
    if (this.heartbeatTimer) this.onHeartbeat();
    else this.startHeartbeat();
    const early = this.launchStalls;
    this.launchStalls = [];
    for (let i = 0; i < early.length; i += 2) this.recordStall(early[i], early[i + 1]);
  }

  /**
   * Watches for freezes from the moment the app loads, before settings or a note are available.
   * attach() keeps the result; stopLaunchWatch() drops it when tracing turns out to be off.
   */
  startLaunchWatch(): void {
    if (this.heartbeatTimer) return;
    document.addEventListener('visibilitychange', this.onLaunchVisibility);
    this.startHeartbeat();
  }

  stopLaunchWatch(): void {
    if (this.active) return;
    this.stopHeartbeat();
    this.launchStalls = [];
  }

  private startHeartbeat(): void {
    this.lastBeat = performance.now();
    this.heartbeatTimer = window.setInterval(this.onHeartbeat, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = 0;
    document.removeEventListener('visibilitychange', this.onLaunchVisibility);
  }

  private onLaunchVisibility = () => {
    this.lastBeat = performance.now();
  };

  detach(): void {
    if (this.target) {
      const target = this.target;
      target.removeEventListener('pointerdown', this.onPointerDown, true);
      target.removeEventListener('pointermove', this.onPointerMove, true);
      target.removeEventListener('pointerup', this.onPointerUp, true);
      target.removeEventListener('pointercancel', this.onPointerCancel, true);
      target.removeEventListener('touchstart', this.onTouchStart, true);
      target.removeEventListener('touchmove', this.onTouchMove, true);
      target.removeEventListener('touchend', this.onTouchEnd, true);
      target.removeEventListener('touchcancel', this.onTouchCancel, true);
      target.removeEventListener('gesturestart', this.onGestureStart, true);
      target.removeEventListener('gesturechange', this.onGestureChange, true);
      target.removeEventListener('gestureend', this.onGestureEnd, true);
      window.removeEventListener('pagehide', this.onPageHidden);
      document.removeEventListener('visibilitychange', this.onPageHidden);
    }
    this.persist();
    window.clearTimeout(this.idleFlushTimer);
    if (this.active) this.stopHeartbeat();
    this.stopFrameWatch();
    this.target = null;
    this.getContextFlags = null;
    this.active = false;
    this.activeBuf = NO_BUFFER;
    this.writeCount = 0;
    this.pool.length = 0;
  }

  /** Zero-allocation arbitration decision marker correlated with raw Safari events. */
  recordDecision(
    decision: ArbitrationDecisionCode,
    pointerId = 0,
    x = 0,
    y = 0,
    inputType: InputTypeCodeValue = InputTypeCode.UNKNOWN
  ): void {
    if (!this.active) return;
    const now = performance.now();
    const ctxFlags = this.getContextFlags ? this.getContextFlags() : 0;
    this.pushRaw(
      now,
      now,
      InputEventKind.DECISION,
      pointerId,
      inputType,
      x,
      y,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ctxFlags,
      decision
    );
  }

  /** Call right after an undo/redo ran: marks when it was applied, rendered and painted. */
  recordHistoryTiming(): void {
    if (!this.active) return;
    this.recordDecision(ArbitrationDecision.HISTORY_APPLIED);
    requestAnimationFrame(() => {
      this.recordDecision(ArbitrationDecision.HISTORY_FRAME);
      window.setTimeout(() => this.recordDecision(ArbitrationDecision.HISTORY_PAINTED), 0);
    });
  }

  private onFrame = () => {
    const now = performance.now();
    const gap = now - this.lastFrame;
    this.lastFrame = now;
    if (gap > LATE_FRAME_MS) this.recordDecision(ArbitrationDecision.FRAME_LATE, 0, Math.round(gap));
    this.frameId = requestAnimationFrame(this.onFrame);
  };

  private startFrameWatch(): void {
    this.stopFrameWatch();
    this.lastFrame = performance.now();
    this.frameId = requestAnimationFrame(this.onFrame);
  }

  private stopFrameWatch(): void {
    if (this.frameId) cancelAnimationFrame(this.frameId);
    this.frameId = 0;
  }

  private onHeartbeat = () => {
    const now = performance.now();
    const since = this.lastBeat;
    this.lastBeat = now;
    // Browsers slow or stop timers in the background: that is not a freeze
    if (now - since < STALL_MIN_MS || document.visibilityState === 'hidden') return;
    if (this.active) this.recordStall(since, now);
    else if (this.launchStalls.length < MAX_LAUNCH_STALLS * 2) this.launchStalls.push(since, now);
  };

  private recordStall(start: number, end: number): void {
    this.pushRaw(
      end,
      start,
      InputEventKind.DECISION,
      0,
      InputTypeCode.UNKNOWN,
      Math.round(end - start),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      this.getContextFlags ? this.getContextFlags() : 0,
      ArbitrationDecision.MAIN_THREAD_STALL
    );
  }

  flush(): void {
    if (this.writeCount === 0) return;
    if (!this.worker) {
      // The worker failed: start the chunk over instead of counting past the end of the buffer
      if (this.writeCount >= CHUNK_CAPACITY) this.writeCount = 0;
      return;
    }
    const count = this.writeCount;
    const bufToSend = this.activeBuf;
    this.activeBuf =
      this.pool.pop() ?? new Float64Array(CHUNK_CAPACITY * RECORD_STRIDE);
    this.writeCount = 0;

    const msg: InputRecorderToWorkerMessage = {
      type: 'chunk',
      buffer: bufToSend.buffer as ArrayBuffer,
      count,
    };
    this.worker.postMessage(msg, [bufToSend.buffer]);
  }

  /** Flush the partial chunk AND have the worker write its staged block through to storage. */
  persist(): void {
    this.flush();
    this.worker?.postMessage({ type: 'persist' } satisfies InputRecorderToWorkerMessage);
  }

  /** True only when the trace file is known to be missing or empty; any doubt goes to the worker. */
  private async hasNoStoredTrace(): Promise<boolean> {
    try {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(OPFS_TRACE_FILENAME);
      return (await handle.getFile()).size === 0;
    } catch (err) {
      return (err as DOMException | null)?.name === 'NotFoundError';
    }
  }

  async getStats(): Promise<InputRecorderStats | null> {
    // Settings asks for stats every time it opens. Without a trace there is nothing to report, so
    // do not leave a worker (thread, JS heap, open file handle) running for the rest of the session.
    // While recording, a missing worker is one that failed: start it again instead.
    if (
      !this.worker &&
      !this.active &&
      typeof Worker !== 'undefined' &&
      typeof navigator.storage?.getDirectory === 'function' &&
      (await this.hasNoStoredTrace())
    ) {
      if (!this.worker) {
        return {
          backend: 'opfs',
          totalRecorded: 0,
          retainedRecords: 0,
          droppedRecords: 0,
          retainedBytes: 0,
          decisionCounts: {},
        };
      }
    }
    const worker = this.ensureWorker();
    if (!worker) return null;
    this.flush();
    const reqId = this.reqSeq++;
    return new Promise((resolve) => {
      this.pendingStats.set(reqId, resolve);
      worker.postMessage({ type: 'stats', reqId } satisfies InputRecorderToWorkerMessage);
    });
  }

  async exportTrace(
    extraMeta?: Partial<InputTraceMeta>,
    compress = true
  ): Promise<{ blob: Blob; filename: string; recordCount: number } | null> {
    const worker = this.ensureWorker();
    if (!worker) return null;
    this.flush();
    const reqId = this.reqSeq++;
    const meta: InputTraceMeta = {
      exportedAt: new Date().toISOString(),
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
      platform: typeof navigator !== 'undefined' ? navigator.platform : 'unknown',
      dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      viewportW: typeof window !== 'undefined' ? window.innerWidth : 0,
      viewportH: typeof window !== 'undefined' ? window.innerHeight : 0,
      standalone:
        typeof window !== 'undefined' &&
        (window.matchMedia?.('(display-mode: standalone)').matches ||
          Boolean((navigator as Navigator & { standalone?: boolean }).standalone)),
      ...extraMeta,
    };
    return new Promise((resolve) => {
      this.pendingExport.set(reqId, resolve);
      worker.postMessage({
        type: 'export',
        reqId,
        compress,
        meta,
      } satisfies InputRecorderToWorkerMessage);
    });
  }

  clear(): void {
    this.writeCount = 0;
    const worker = this.ensureWorker();
    worker?.postMessage({ type: 'clear' } satisfies InputRecorderToWorkerMessage);
  }

  private scheduleIdleFlush(): void {
    window.clearTimeout(this.idleFlushTimer);
    this.idleFlushTimer = window.setTimeout(() => {
      this.persist();
    }, 750);
  }

  private onPageHidden = (e: Event) => {
    this.stopFrameWatch();
    this.lastBeat = performance.now(); // Time spent in the background is not a freeze
    if (e.type === 'visibilitychange' && document.visibilityState !== 'hidden') return;
    this.persist();
  };

  private pushRaw(
    perfNow: number,
    eventTs: number,
    kind: InputEventKindCode,
    id: number,
    inputType: InputTypeCodeValue,
    x: number,
    y: number,
    pressure: number,
    width: number,
    height: number,
    altitude: number,
    azimuth: number,
    buttons: number,
    countOrScale: number,
    flags: number,
    decision: ArbitrationDecisionCode
  ): void {
    const buf = this.activeBuf;
    const o = this.writeCount * RECORD_STRIDE;
    buf[o] = perfNow;
    buf[o + 1] = eventTs;
    buf[o + 2] = kind;
    buf[o + 3] = id;
    buf[o + 4] = inputType;
    buf[o + 5] = x;
    buf[o + 6] = y;
    buf[o + 7] = pressure;
    buf[o + 8] = width;
    buf[o + 9] = height;
    buf[o + 10] = altitude;
    buf[o + 11] = azimuth;
    buf[o + 12] = buttons;
    buf[o + 13] = countOrScale;
    buf[o + 14] = flags;
    buf[o + 15] = decision;
    this.writeCount += 1;

    if (this.writeCount >= CHUNK_CAPACITY) {
      this.flush();
    }
  }

  private recordPointerEvent(e: PointerEvent, kind: InputEventKindCode): void {
    const now = performance.now();
    const ctxFlags = this.getContextFlags ? this.getContextFlags() : 0;
    const baseFlags =
      ctxFlags |
      (e.isPrimary ? InputFlagBits.IS_PRIMARY : 0) |
      (e.defaultPrevented ? InputFlagBits.DEFAULT_PREVENTED : 0);
    const pType = encodePointerType(e.pointerType);

    if (kind === InputEventKind.POINTER_MOVE && typeof e.getCoalescedEvents === 'function') {
      const coalesced = e.getCoalescedEvents();
      if (coalesced && coalesced.length > 0) {
        const len = coalesced.length;
        const cFlags = baseFlags | InputFlagBits.IS_COALESCED;
        for (let i = 0; i < len; i++) {
          const pe = coalesced[i] as PointerEvent & {
            altitudeAngle?: number;
            azimuthAngle?: number;
          };
          this.pushRaw(
            now,
            pe.timeStamp || e.timeStamp || 0,
            kind,
            pe.pointerId ?? e.pointerId,
            pType,
            pe.clientX,
            pe.clientY,
            pe.pressure || 0,
            pe.width || 0,
            pe.height || 0,
            pe.altitudeAngle ?? 0,
            pe.azimuthAngle ?? 0,
            pe.buttons ?? e.buttons,
            len,
            cFlags,
            ArbitrationDecision.NONE
          );
        }
        return;
      }
    }

    const anyE = e as PointerEvent & { altitudeAngle?: number; azimuthAngle?: number };
    this.pushRaw(
      now,
      e.timeStamp || 0,
      kind,
      e.pointerId,
      pType,
      e.clientX,
      e.clientY,
      e.pressure || 0,
      e.width || 0,
      e.height || 0,
      anyE.altitudeAngle ?? 0,
      anyE.azimuthAngle ?? 0,
      e.buttons,
      1,
      baseFlags,
      ArbitrationDecision.NONE
    );
  }

  private recordTouchEvent(e: TouchEvent, kind: InputEventKindCode): void {
    const now = performance.now();
    const ctxFlags =
      (this.getContextFlags ? this.getContextFlags() : 0) |
      (e.defaultPrevented ? InputFlagBits.DEFAULT_PREVENTED : 0);
    const totalTouches = e.touches.length;
    const changed = e.changedTouches;
    for (let i = 0; i < changed.length; i++) {
      const t = changed[i] as Touch & {
        touchType?: string;
        altitudeAngle?: number;
        azimuthAngle?: number;
      };
      const tType =
        t.touchType === 'stylus' ? InputTypeCode.STYLUS_TOUCH : InputTypeCode.TOUCH;
      this.pushRaw(
        now,
        e.timeStamp || 0,
        kind,
        t.identifier,
        tType,
        t.clientX,
        t.clientY,
        t.force || 0,
        (t.radiusX || 0) * 2,
        (t.radiusY || 0) * 2,
        t.altitudeAngle ?? 0,
        t.azimuthAngle ?? 0,
        0,
        totalTouches,
        ctxFlags,
        ArbitrationDecision.NONE
      );
    }
  }

  private recordGestureEvent(ev: Event, kind: InputEventKindCode): void {
    const e = ev as SafariGestureEvent;
    const now = performance.now();
    const ctxFlags =
      (this.getContextFlags ? this.getContextFlags() : 0) |
      (e.defaultPrevented ? InputFlagBits.DEFAULT_PREVENTED : 0);
    this.pushRaw(
      now,
      e.timeStamp || 0,
      kind,
      0,
      InputTypeCode.TOUCH,
      e.clientX ?? 0,
      e.clientY ?? 0,
      0,
      0,
      0,
      0,
      0,
      e.scale ?? 1,
      2,
      ctxFlags,
      ArbitrationDecision.NONE
    );
  }

  private onPointerDown = (e: PointerEvent) => {
    this.recordPointerEvent(e, InputEventKind.POINTER_DOWN);
    if (e.pointerType === 'pen') this.startFrameWatch();
  };
  private onPointerMove = (e: PointerEvent) =>
    this.recordPointerEvent(e, InputEventKind.POINTER_MOVE);
  private onPointerUp = (e: PointerEvent) => {
    this.recordPointerEvent(e, InputEventKind.POINTER_UP);
    if (e.pointerType === 'pen') this.stopFrameWatch();
    this.scheduleIdleFlush();
  };
  private onPointerCancel = (e: PointerEvent) => {
    this.recordPointerEvent(e, InputEventKind.POINTER_CANCEL);
    if (e.pointerType === 'pen') this.stopFrameWatch();
    this.scheduleIdleFlush();
  };
  private onTouchStart = (e: TouchEvent) =>
    this.recordTouchEvent(e, InputEventKind.TOUCH_START);
  private onTouchMove = (e: TouchEvent) =>
    this.recordTouchEvent(e, InputEventKind.TOUCH_MOVE);
  private onTouchEnd = (e: TouchEvent) => {
    this.recordTouchEvent(e, InputEventKind.TOUCH_END);
    if (e.touches.length === 0) this.scheduleIdleFlush();
  };
  private onTouchCancel = (e: TouchEvent) => {
    this.recordTouchEvent(e, InputEventKind.TOUCH_CANCEL);
    if (e.touches.length === 0) this.scheduleIdleFlush();
  };
  private onGestureStart = (e: Event) =>
    this.recordGestureEvent(e, InputEventKind.GESTURE_START);
  private onGestureChange = (e: Event) =>
    this.recordGestureEvent(e, InputEventKind.GESTURE_CHANGE);
  private onGestureEnd = (e: Event) => {
    this.recordGestureEvent(e, InputEventKind.GESTURE_END);
    this.scheduleIdleFlush();
  };
}

export const inputTraceRecorder = new InputTraceRecorder();
