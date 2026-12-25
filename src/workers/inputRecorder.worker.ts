/**
 * Dedicated 120 Hz Input Telemetry Recorder Worker (1-Hour+ Capable).
 *
 * Runs completely off the main thread and isolated from `ink.worker.ts` and `storage.worker.ts`.
 *
 * Storage strategy (engineered for 1+ hour of continuous 240 Hz Apple Pencil + touch input
 * without triggering iPadOS Safari Jetsam memory limits):
 * 1. Primary (`opfs`): Streams 512 KB (4,096-record) binary blocks sequentially into a dedicated
 *    OPFS file (`quire-input-trace.bin`) via `FileSystemSyncAccessHandle`. Steady-state worker
 *    RAM stays ~1–2 MB regardless of session duration (1–4+ hours).
 * 2. Fallback (`memory-compressed`): If OPFS sync access is unavailable (e.g., Private Browsing),
 *    gzips each 512 KB binary block via `fflate.gzipSync` (~4–6x compression) into a rolling
 *    segment ring capped at `MAX_RETAINED_RECORDS` (1.5M records ≈ >1 hour continuous).
 *
 * Export streams one 4,096-record block at a time through `CompressionStream` (or `fflate.Gzip`
 * where it is missing) so even a 1-hour trace exports cleanly with minimal peak RAM.
 */

import { Gzip, gunzipSync, gzipSync, strToU8 } from 'fflate';
import {
  ArbitrationDecision,
  DECISION_NAMES,
  MAX_RETAINED_RECORDS,
  OPFS_TRACE_FILENAME,
  RECORD_STRIDE,
  decodeRecordAt,
  type InputRecorderFromWorkerMessage,
  type InputRecorderStats,
  type InputRecorderToWorkerMessage,
} from '../engine/inputRecorderProtocol';

const BLOCK_RECORDS = 4096;
const RECORD_BYTES = RECORD_STRIDE * 8; // 128 bytes
const BLOCK_BYTES = BLOCK_RECORDS * RECORD_BYTES; // 524,288 bytes (512 KB)
// Upper bound on how much staged input a page reload / WebContent process kill can lose
const OPFS_PERSIST_INTERVAL_MS = 2000;
const OPFS_LOCK_ATTEMPTS = 6;
const OPFS_LOCK_RETRY_MS = 200;
// While another tab holds the trace file, how often to look whether it has gone
const OPFS_REOPEN_INTERVAL_MS = 30_000;
// The trace shares the origin's quota with the user's notes, so the file must stay bounded. Trimming
// a quarter at a time keeps the cost of moving the retained records down rare.
const OPFS_TRIM_TO_RECORDS = Math.floor(MAX_RETAINED_RECORDS * 0.75);

interface SyncAccessHandleLike {
  getSize(): number;
  truncate(newSize: number): void;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
}

interface CompressedSegment {
  gz: Uint8Array;
  count: number;
}

// Active staging buffer (4,096 records = 512 KB)
const staging = new Float64Array(BLOCK_RECORDS * RECORD_STRIDE);
let stagingCount = 0;

// OPFS backend state
let backend: 'opfs' | 'memory-compressed' = 'memory-compressed';
let opfsHandle: SyncAccessHandleLike | null = null;
// False once the disk is full: the handle stays open so the saved trace can be exported and cleared
let opfsWritable = false;
let opfsRecords = 0;
let opfsReadyPromise: Promise<void> | null = null;
let lastOpfsPersistAt = 0;
let lastOpfsOpenAt = 0;
let opfsUnsynced = false; // bytes written since the last flush() to the device
let exportingHandle: SyncAccessHandleLike | null = null; // being read by an export
let writeFailedDuringExport = false;

// Compressed memory fallback state
const compressedSegments: CompressedSegment[] = [];
let compressedRecords = 0;
let compressedBytes = 0;

// Telemetry counters
let totalRecorded = 0;
let droppedRecords = 0;
const decisionCounts: Record<string, number> = {};

function postBack(msg: InputRecorderFromWorkerMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer);
  } else {
    (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg);
  }
}

async function initOpfs(): Promise<void> {
  // Non-zero only when reopening after the handle was lost: those records are already counted
  const alreadyCounted = opfsRecords;
  opfsRecords = 0;
  lastOpfsOpenAt = performance.now();
  let handle: SyncAccessHandleLike | null = null;
  try {
    const storage = (self as unknown as { navigator?: Navigator }).navigator?.storage;
    if (!storage || typeof storage.getDirectory !== 'function') return;
    const root = await storage.getDirectory();
    const fileHandle = await root.getFileHandle(OPFS_TRACE_FILENAME, { create: true });
    const createSync = (
      fileHandle as FileSystemFileHandle & {
        createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
      }
    ).createSyncAccessHandle;
    if (typeof createSync !== 'function') return;
    // After a reload the old page's worker can still hold the exclusive lock for a moment. Giving up
    // at once would hide the saved trace and keep the whole new session in RAM.
    for (let attempt = 1; !handle; attempt++) {
      try {
        handle = await createSync.call(fileHandle);
      } catch (err) {
        if (attempt >= OPFS_LOCK_ATTEMPTS) throw err;
        await new Promise((resolve) => setTimeout(resolve, OPFS_LOCK_RETRY_MS));
      }
    }
    // Start a clean session file or keep existing records if aligned
    const existingBytes = handle.getSize();
    const existingRecs = Math.floor(existingBytes / RECORD_BYTES);
    if (existingBytes !== existingRecs * RECORD_BYTES) {
      handle.truncate(existingRecs * RECORD_BYTES);
      opfsUnsynced = true;
    }
    opfsHandle = handle;
    opfsRecords = existingRecs;
    totalRecorded += existingRecs - alreadyCounted;
    opfsWritable = true;
    backend = 'opfs';
    if (opfsRecords > MAX_RETAINED_RECORDS) trimOpfsTo(OPFS_TRIM_TO_RECORDS);

    // If any compressed segments accumulated while OPFS was initializing, flush them to OPFS
    try {
      while (compressedSegments.length > 0) {
        const seg = compressedSegments[0];
        writeToOpfs(gunzipSync(seg.gz), seg.count);
        compressedSegments.shift();
        compressedRecords -= seg.count;
        compressedBytes -= seg.gz.byteLength;
      }
    } catch {
      // Disk full: the rest stays in RAM and the saved trace stays readable
      opfsWritable = false;
      backend = 'memory-compressed';
      handle.truncate(opfsRecords * RECORD_BYTES);
    }
    if (opfsRecords > MAX_RETAINED_RECORDS) trimOpfsTo(OPFS_TRIM_TO_RECORDS);
  } catch {
    // Release the exclusive lock, otherwise nothing can open the file until this worker dies
    try {
      handle?.close();
    } catch {
      // ignore
    }
    opfsHandle = null;
    opfsWritable = false;
    opfsRecords = 0;
    backend = 'memory-compressed';
  }
}

/** Appends records, treating a short write (disk full) as a failure. */
function writeToOpfs(view: Uint8Array, count: number): void {
  const written = opfsHandle!.write(view, { at: opfsRecords * RECORD_BYTES });
  if (written !== view.byteLength) throw new Error('Short write to input trace');
  opfsRecords += count;
  opfsUnsynced = true;
}

/**
 * A write failed. Disk full: hand half of the trace's space back to the notes and keep the handle,
 * so the saved part can still be exported and cleared. Handle lost (WebKit can invalidate it while
 * the app is suspended): reopen the file, which also moves the RAM segments back into it.
 */
function handleOpfsWriteFailure(): void {
  opfsWritable = false;
  backend = 'memory-compressed';
  if (exportingHandle) {
    writeFailedDuringExport = true; // the export still reads this file: it repairs it when done
    return;
  }
  try {
    opfsHandle!.truncate(opfsRecords * RECORD_BYTES);
    trimOpfsTo(Math.floor(opfsRecords / 2));
  } catch {
    reopenOpfs();
  }
}

/** Empties the trace file, which also makes a full disk writable again. */
function clearOpfsFile(): boolean {
  try {
    opfsHandle!.truncate(0);
    opfsHandle!.flush();
    opfsUnsynced = false;
    opfsWritable = true;
    backend = 'opfs';
    return true;
  } catch {
    return false;
  }
}

function reopenOpfs(): void {
  try {
    opfsHandle?.close();
  } catch {
    // ignore
  }
  opfsHandle = null;
  opfsWritable = false;
  opfsReadyPromise = initOpfs();
}

opfsReadyPromise = initOpfs();

function tallyDecisions(arr: Float64Array, count: number): void {
  for (let i = 0; i < count; i++) {
    const code = arr[i * RECORD_STRIDE + 15];
    if (code !== ArbitrationDecision.NONE) {
      const name = DECISION_NAMES[code] ?? `decision_${code}`;
      decisionCounts[name] = (decisionCounts[name] ?? 0) + 1;
    }
  }
}

/** Drops the oldest records so only the newest `keep` remain, moving them down in place. */
function trimOpfsTo(keep: number): void {
  if (!opfsHandle || opfsRecords <= keep) return;
  const drop = opfsRecords - keep;
  const block = new Uint8Array(BLOCK_BYTES);
  for (let moved = 0; moved < keep; moved += BLOCK_RECORDS) {
    const view = block.subarray(0, Math.min(BLOCK_RECORDS, keep - moved) * RECORD_BYTES);
    opfsHandle.read(view, { at: (drop + moved) * RECORD_BYTES });
    opfsHandle.write(view, { at: moved * RECORD_BYTES });
  }
  opfsHandle.truncate(keep * RECORD_BYTES);
  opfsUnsynced = true;
  opfsRecords = keep;
  droppedRecords += drop;
}

function flushStagingToStorage(): void {
  if (stagingCount === 0) return;
  const byteLen = stagingCount * RECORD_BYTES;
  const view = new Uint8Array(staging.buffer, 0, byteLen);

  if (opfsHandle && opfsWritable) {
    try {
      writeToOpfs(view, stagingCount);
      stagingCount = 0;
      // The records an export still has to read must stay where they are: it trims when done
      if (opfsRecords > MAX_RETAINED_RECORDS && !exportingHandle) {
        try {
          trimOpfsTo(OPFS_TRIM_TO_RECORDS);
        } catch {
          // The next write reports a broken handle
        }
      }
      return;
    } catch {
      // Fall through to compressed memory if OPFS write fails (e.g. quota exceeded)
      handleOpfsWriteFailure();
    }
  }

  const gz = gzipSync(view, { level: 3 });
  compressedSegments.push({ gz, count: stagingCount });
  compressedRecords += stagingCount;
  compressedBytes += gz.byteLength;
  stagingCount = 0;

  while (compressedRecords > MAX_RETAINED_RECORDS && compressedSegments.length > 1) {
    const evicted = compressedSegments.shift()!;
    compressedRecords -= evicted.count;
    compressedBytes -= evicted.gz.byteLength;
    droppedRecords += evicted.count;
  }
}

/**
 * Writes the partially filled staging block through to OPFS. Without this the newest (up to)
 * 4,096 records exist only in worker RAM and vanish when the page reloads or is killed, which
 * truncates a trace right before the moment worth diagnosing. OPFS appends at arbitrary record
 * offsets, so short writes cost nothing; the gzip fallback keeps whole blocks (it dies with the
 * page regardless, and tiny segments would only hurt its compression ratio).
 */
function persistStagingToOpfs(sync: boolean): void {
  if (!opfsHandle || !opfsWritable) return;
  lastOpfsPersistAt = performance.now();
  flushStagingToStorage();
  if (sync) syncOpfs();
}

/** Skipped when nothing was written: a storage sync is the costliest thing this worker does. */
function syncOpfs(): void {
  if (!opfsHandle || !opfsUnsynced) return;
  try {
    opfsHandle.flush();
    opfsUnsynced = false;
  } catch {
    // ignore
  }
}

function ingestChunk(buffer: ArrayBuffer, count: number): void {
  if (count <= 0) {
    postBack({ type: 'recycle', buffer }, [buffer]);
    return;
  }

  const incoming = new Float64Array(buffer);
  const safeCount = Math.min(count, Math.floor(incoming.length / RECORD_STRIDE));
  if (safeCount <= 0) {
    postBack({ type: 'recycle', buffer }, [buffer]);
    return;
  }

  tallyDecisions(incoming, safeCount);
  totalRecorded += safeCount;

  let offsetRec = 0;
  while (offsetRec < safeCount) {
    const space = BLOCK_RECORDS - stagingCount;
    const take = Math.min(space, safeCount - offsetRec);
    staging.set(
      incoming.subarray(offsetRec * RECORD_STRIDE, (offsetRec + take) * RECORD_STRIDE),
      stagingCount * RECORD_STRIDE
    );
    stagingCount += take;
    offsetRec += take;

    if (stagingCount >= BLOCK_RECORDS) {
      flushStagingToStorage();
    }
  }

  if (stagingCount > 0 && performance.now() - lastOpfsPersistAt >= OPFS_PERSIST_INTERVAL_MS) {
    persistStagingToOpfs(false);
  }

  // Always recycle the 64 KB transfer buffer immediately back to the main thread!
  postBack({ type: 'recycle', buffer }, [buffer]);
}

function getRetainedRecords(): number {
  return opfsRecords + compressedRecords + stagingCount;
}

function getStats(): InputRecorderStats {
  const retainedBytes =
    opfsRecords * RECORD_BYTES + compressedBytes + stagingCount * RECORD_BYTES;
  return {
    backend,
    totalRecorded,
    retainedRecords: getRetainedRecords(),
    droppedRecords,
    retainedBytes,
    decisionCounts: { ...decisionCounts },
  };
}

function encodeBlockNdjson(arr: Float64Array, count: number): Uint8Array {
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    lines.push(JSON.stringify(decodeRecordAt(arr, i)));
  }
  return strToU8(lines.join('\n') + '\n');
}

interface ExportSink {
  push(bytes: Uint8Array): void | Promise<void>;
  finish(): void | Promise<void>;
}

/** Native gzip runs off this thread (so capture chunks keep flowing) and costs less CPU. */
function createNativeGzipSink(out: Uint8Array[]): ExportSink {
  const stream = new CompressionStream('gzip');
  const writer = stream.writable.getWriter();
  const drained = (async () => {
    const reader = stream.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      out.push(value);
    }
  })();
  // A codec failure also rejects write()/close(), which is where it gets handled
  drained.catch(() => {});
  return {
    push: (bytes) => writer.write(bytes as Uint8Array<ArrayBuffer>),
    finish: async () => {
      await writer.close();
      await drained;
    },
  };
}

function createFflateGzipSink(out: Uint8Array[]): ExportSink {
  const gzipper = new Gzip({ level: 6 });
  gzipper.ondata = (chunk) => {
    out.push(chunk);
  };
  return {
    push: (bytes) => gzipper.push(bytes, false),
    finish: () => gzipper.push(new Uint8Array(0), true),
  };
}

async function buildStreamingExport(
  meta: Record<string, unknown>,
  compress: boolean
): Promise<{ parts: Uint8Array[]; recordCount: number }> {
  if (opfsReadyPromise) await opfsReadyPromise;
  if (compress && typeof CompressionStream === 'function') {
    try {
      const parts: Uint8Array[] = [];
      return { parts, recordCount: await writeExport(meta, createNativeGzipSink(parts)) };
    } catch {
      // Start over with the JS encoder
    }
  }
  const parts: Uint8Array[] = [];
  const sink: ExportSink = compress
    ? createFflateGzipSink(parts)
    : { push: (bytes) => void parts.push(bytes), finish: () => {} };
  return { parts, recordCount: await writeExport(meta, sink) };
}

async function writeExport(meta: Record<string, unknown>, sink: ExportSink): Promise<number> {
  await settleForExport();

  const handle = opfsHandle;
  exportingHandle = handle;
  try {
    return await writeSnapshot(meta, sink, handle);
  } finally {
    exportingHandle = null;
    if (writeFailedDuringExport) {
      writeFailedDuringExport = false;
      handleOpfsWriteFailure();
    } else if (opfsRecords > MAX_RETAINED_RECORDS) {
      try {
        trimOpfsTo(OPFS_TRIM_TO_RECORDS);
      } catch {
        // The next write reports a broken handle
      }
    }
  }
}

/** Moves staged records to storage and reopens the trace file if its handle turns out to be dead. */
async function settleForExport(): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    flushStagingToStorage();
    try {
      opfsHandle?.flush();
      opfsUnsynced = false;
    } catch {
      reopenOpfs();
    }
    // Reopening takes a while, and capture chunks may land meanwhile
    const ready = opfsReadyPromise;
    await ready;
    if (stagingCount === 0 && ready === opfsReadyPromise) return;
  }
}

async function writeSnapshot(
  meta: Record<string, unknown>,
  sink: ExportSink,
  handle: SyncAccessHandleLike | null
): Promise<number> {
  // Capture chunks may land between awaits below: export exactly what the header describes.
  const opfsTotal = handle ? opfsRecords : 0;
  const segments = compressedSegments.slice();

  const headerLine =
    JSON.stringify({
      schema: 'quire-input-trace-v1',
      ...meta,
      stats: getStats(),
    }) + '\n';
  await sink.push(strToU8(headerLine));

  let recordCount = 0;

  // 1. Stream OPFS blocks (4,096 records = 512 KB at a time -> tiny peak RAM even for 1+ hour!)
  if (handle && opfsTotal > 0) {
    const readBuf = new Float64Array(BLOCK_RECORDS * RECORD_STRIDE);
    const readView = new Uint8Array(readBuf.buffer);
    let recCursor = 0;
    while (recCursor < opfsTotal) {
      const batchRecs = Math.min(BLOCK_RECORDS, opfsTotal - recCursor);
      const bytesToRead = batchRecs * RECORD_BYTES;
      const sliceView =
        bytesToRead === BLOCK_BYTES ? readView : readView.subarray(0, bytesToRead);
      handle.read(sliceView, { at: recCursor * RECORD_BYTES });
      await sink.push(encodeBlockNdjson(readBuf, batchRecs));
      recCursor += batchRecs;
      recordCount += batchRecs;
    }
  }

  // 2. Stream any compressed in-memory segments
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    const raw = gunzipSync(seg.gz);
    const floats = new Float64Array(raw.buffer, raw.byteOffset, seg.count * RECORD_STRIDE);
    await sink.push(encodeBlockNdjson(floats, seg.count));
    recordCount += seg.count;
  }

  await sink.finish();
  return recordCount;
}

async function clearTrace(): Promise<void> {
  if (opfsReadyPromise) await opfsReadyPromise;
  stagingCount = 0;
  compressedSegments.length = 0;
  compressedRecords = 0;
  compressedBytes = 0;
  if (opfsHandle && !clearOpfsFile()) {
    reopenOpfs();
    await opfsReadyPromise;
    if (opfsHandle) clearOpfsFile();
  }
  opfsRecords = 0;
  totalRecorded = 0;
  droppedRecords = 0;
  for (const k of Object.keys(decisionCounts)) {
    delete decisionCounts[k];
  }
}

// An export yields between blocks; clear, stats and further exports queue behind it as before.
let exportGate: Promise<void> = Promise.resolve();

self.onmessage = async (ev: MessageEvent<InputRecorderToWorkerMessage>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'chunk') {
    ingestChunk(msg.buffer, msg.count);
  } else if (msg.type === 'persist') {
    if (opfsReadyPromise) await opfsReadyPromise;
    if (!opfsHandle && performance.now() - lastOpfsOpenAt >= OPFS_REOPEN_INTERVAL_MS) {
      reopenOpfs();
      await opfsReadyPromise;
    }
    persistStagingToOpfs(true);
  } else if (msg.type === 'clear') {
    exportGate = exportGate.then(clearTrace);
    await exportGate;
  } else if (msg.type === 'stats') {
    if (opfsReadyPromise) await opfsReadyPromise;
    await exportGate;
    postBack({ type: 'stats', reqId: msg.reqId, stats: getStats() });
  } else if (msg.type === 'export') {
    const run = exportGate.then(async () => {
      try {
        const { parts, recordCount } = await buildStreamingExport(
          msg.meta as unknown as Record<string, unknown>,
          msg.compress
        );
        // Parts are handed over as they are: joining them first would double peak memory
        const buffers = parts.map((part) =>
          part.byteLength === part.buffer.byteLength
            ? (part.buffer as ArrayBuffer)
            : (part.slice().buffer as ArrayBuffer)
        );
        postBack(
          {
            type: 'export-result',
            reqId: msg.reqId,
            buffers,
            compressed: msg.compress,
            recordCount,
          },
          buffers
        );
      } catch (err) {
        // Always answer, or the caller waits forever
        postBack({
          type: 'export-error',
          reqId: msg.reqId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });
    exportGate = run;
    await run;
  }
};
