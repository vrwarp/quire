import type { PageDescriptor } from '../types';
import { createId, quireStorage } from './storage';
import { generateOrderKey } from './inkMath';
import { logDiagnostic } from './diagnostics';
import type {
  PdfWorkerLink,
  PdfWorkerRequest,
  PdfWorkerResponse,
  PdfWorkerSubRect,
} from '../workers/pdf.worker';

export type PdfLinkAnnotation = PdfWorkerLink;
export type PdfSubRect = PdfWorkerSubRect;

export interface PdfImportResult {
  blobKey: string;
  pages: PageDescriptor[];
  pageCount: number;
  wasEncryptedUnlocked: boolean;
}

interface CachedTile {
  bitmap: ImageBitmap;
  bytes: number;
}

interface WorkerSlot {
  worker: Worker;
  rpcId: number;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  knownBlobs: Set<string>;
  busy: boolean;
}

/** A tile or link request waiting for a free worker. */
interface DocJob {
  method: 'renderTile' | 'getPageLinks';
  blobKey: string;
  params: Record<string, unknown>;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  /** Checked when a worker frees up; a true result drops the job (it resolves null). */
  isStale?: () => boolean;
}

interface InFlightTile {
  promise: Promise<ImageBitmap | null>;
  signals: Array<AbortSignal | undefined>;
}

// 16 zoomed-in tiles alone could pin ~290 MB; the newest tiles always stay, visible pages use them
const MAX_CACHED_TILE_BYTES = 192 * 1024 * 1024;
const MIN_CACHED_TILES = 8;

// A second worker opens its own copy of a PDF only up to this size
const MAX_REPLICATED_PDF_BYTES = 32 * 1024 * 1024;

/**
 * Memory-Bounded PDFium-WASM Tile Engine (2-Worker Pool — TDD §2 & §5.1).
 *
 * - Spawns up to 2 dedicated `PDFTileWorker`s running PDFium-WASM for parallel
 *   off-main-thread page rasterization & zoomed viewport sub-tiles.
 * - Unlocks password-protected PDFs via PDFium at import time so reloads & vector
 *   exports work seamlessly without storing plaintext passwords.
 * - Enforces a strict 16-tile / 192 MB `ImageBitmap` LRU (`bitmap.close()` on eviction) and
 *   automatically trims worker & tile caches on `visibilitychange === 'hidden'`.
 */
class PdfEngine {
  private pool: WorkerSlot[] = [];
  private queue: DocJob[] = [];
  private blobSizes = new Map<string, number>();
  private readonly poolSize = 2;
  private tileCache = new Map<string, CachedTile>(); // least recently used first
  private tileCacheBytes = 0;
  private inFlightTiles = new Map<string, InFlightTile>();
  private readonly maxCachedTiles = 16;
  /** Poster-sized pages reach 64 MB per tile, so even MIN_CACHED_TILES of them need a limit. */
  private readonly maxPosterTileBytes = 400 * 1024 * 1024;
  // Links of a stored PDF page never change (each import gets a fresh blob key), while callers ask
  // again on every zoom step.
  private linkCache = new Map<string, PdfLinkAnnotation[]>();
  private inFlightLinks = new Map<string, Promise<PdfLinkAnnotation[]>>();
  private inFlightTileByPage = new Map<string, Promise<ImageBitmap | null>>();
  private readonly maxCachedLinkPages = 1000;
  private visibilityAttached = false;

  get cachedTileCount(): number {
    return this.tileCache.size;
  }

  private ensureVisibilityTrim(): void {
    if (this.visibilityAttached || typeof document === 'undefined') return;
    this.visibilityAttached = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.trimMemoryForBackground();
      }
    });
  }

  private spawnSlot(): WorkerSlot {
    this.ensureVisibilityTrim();
    if (typeof Worker === 'undefined') {
      throw new Error('PDFTileWorker requires Web Workers');
    }
    const i = this.pool.length;
    const worker = new Worker(new URL('../workers/pdf.worker.ts', import.meta.url), {
      type: 'module',
      name: `quire-pdf-worker-${i}`,
    });
    const slot: WorkerSlot = {
      worker,
      rpcId: 0,
      pending: new Map(),
      knownBlobs: new Set(),
      busy: false,
    };
    worker.onmessage = (ev: MessageEvent<PdfWorkerResponse>) => {
      const { id, ok, result, error } = ev.data;
      const entry = slot.pending.get(id);
      if (!entry) return;
      slot.pending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || 'PDFTileWorker RPC failed'));
    };
    worker.onerror = (ev) => {
      logDiagnostic('error', 'pdf.worker', `PDFTileWorker ${i} error`, ev.message);
      this.retireSlot(slot);
    };
    worker.onmessageerror = () => this.retireSlot(slot);
    this.pool.push(slot);
    return slot;
  }

  private removeSlot(slot: WorkerSlot): void {
    const at = this.pool.indexOf(slot);
    if (at < 0) return;
    this.pool.splice(at, 1);
    slot.worker.terminate();
  }

  /** Drops a dead worker, failing its outstanding calls so no import or tile render waits forever. */
  private retireSlot(slot: WorkerSlot): void {
    this.removeSlot(slot);
    const calls = [...slot.pending.values()];
    slot.pending.clear();
    for (const call of calls) call.reject(new Error('The PDF worker stopped unexpectedly. Please try again.'));
  }

  /** An idle worker, spawning the second one only once the first is occupied. */
  private idleSlot(): WorkerSlot | null {
    const idle = this.pool.find((s) => !s.busy);
    if (idle) return idle;
    return this.pool.length < this.poolSize ? this.spawnSlot() : null;
  }

  private slotForJob({ blobKey, method }: DocJob): WorkerSlot | null {
    const known = this.pool.filter((s) => s.knownBlobs.has(blobKey));
    const ready = known.find((s) => !s.busy);
    if (ready) return ready;
    // Open a second copy only for a tile, and only when known to be cheap; else wait for the first
    const size = this.blobSizes.get(blobKey) ?? Infinity;
    const mayReplicate = method === 'renderTile' && size <= MAX_REPLICATED_PDF_BYTES;
    if (known.length > 0 && !mayReplicate) return null;
    return this.idleSlot();
  }

  /**
   * Runs a document request on a free worker, one at a time per worker. Keeping the backlog here
   * lets both workers share it, sends each worker a PDF at most once, and puts tiles before links.
   */
  private callDoc<T>(
    method: DocJob['method'],
    blobKey: string,
    params: Record<string, unknown>,
    isStale?: () => boolean
  ): Promise<T | null> {
    return new Promise<T | null>((resolve, reject) => {
      const job: DocJob = {
        method,
        blobKey,
        params: { ...params, blobKey },
        resolve: (v) => resolve(v as T | null),
        reject,
        isStale,
      };
      const firstLinkJob =
        method === 'renderTile' ? this.queue.findIndex((j) => j.method === 'getPageLinks') : -1;
      if (firstLinkJob >= 0) this.queue.splice(firstLinkJob, 0, job);
      else this.queue.push(job);
      this.pumpQueue();
    });
  }

  private pumpQueue(): void {
    let i = 0;
    while (i < this.queue.length) {
      const job = this.queue[i];
      if (job.isStale?.()) {
        this.queue.splice(i, 1);
        job.resolve(null);
        continue;
      }
      let slot: WorkerSlot | null;
      try {
        slot = this.slotForJob(job);
      } catch (err) {
        this.queue.splice(i, 1);
        job.reject(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      if (!slot) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      void this.runDocJob(slot, job);
    }
  }

  private async runDocJob(slot: WorkerSlot, job: DocJob): Promise<void> {
    slot.busy = true;
    slot.knownBlobs.add(job.blobKey);
    try {
      let res = await this.callSlot<{ needsBytes?: boolean } | null>(slot, job.method, job.params);
      if (res?.needsBytes) {
        const bytes = await quireStorage.loadBlob(job.blobKey);
        if (bytes) {
          this.blobSizes.set(job.blobKey, bytes.byteLength);
          // loadBlob returns a private buffer, so it can move to the worker as it is
          const owned =
            bytes.byteLength === bytes.buffer.byteLength ? bytes : new Uint8Array(bytes);
          const opening = this.callSlot<{ needsBytes?: boolean } | null>(
            slot,
            job.method,
            { ...job.params, bytes: owned },
            [owned.buffer]
          );
          this.pumpQueue(); // the size is known now: the other worker may join in
          res = await opening;
        } else {
          slot.knownBlobs.delete(job.blobKey);
          res = null;
        }
      }
      job.resolve(res);
    } catch (err) {
      slot.knownBlobs.delete(job.blobKey);
      job.reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      slot.busy = false;
      this.pumpQueue();
    }
  }

  private callSlot<T>(
    slot: WorkerSlot,
    method: PdfWorkerRequest['method'],
    params?: Record<string, unknown>,
    transfer: Transferable[] = []
  ): Promise<T> {
    const id = ++slot.rpcId;
    return new Promise<T>((resolve, reject) => {
      // The worker may have died while the caller was reading the PDF
      if (!this.pool.includes(slot)) {
        reject(new Error('The PDF worker stopped unexpectedly. Please try again.'));
        return;
      }
      slot.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      slot.worker.postMessage({ id, method, params } satisfies PdfWorkerRequest, transfer);
    });
  }

  async importPdfBytes(
    bytes: Uint8Array,
    fileName: string,
    password?: string
  ): Promise<PdfImportResult> {
    if (bytes.byteLength > 200 * 1024 * 1024) {
      throw new Error('PDF exceeds 200 MB safety limit. Please split or compress the PDF first.');
    }

    const blobKey = `pdf_${createId('blob')}`;
    const slot = this.idleSlot() ?? this.pool[0];
    const wasIdle = !slot.busy;
    slot.busy = true; // renders for the open note go to the other worker meanwhile
    const copy = new Uint8Array(bytes);
    const inspected = await this.callSlot<{
      pageCount: number;
      dims: Array<{ widthPt: number; heightPt: number }>;
      unlockedBytes: Uint8Array | null;
      keptOpen?: boolean;
    }>(
      slot,
      'inspectAndUnlock',
      { bytes: copy, password: password ?? '', keepOpenAs: blobKey },
      [copy.buffer]
    ).finally(() => {
      if (!wasIdle) return;
      slot.busy = false;
      this.pumpQueue();
    });
    if (inspected.keptOpen) {
      slot.knownBlobs.add(blobKey);
      this.blobSizes.set(blobKey, bytes.byteLength);
    }

    const finalBytes = inspected.unlockedBytes ?? bytes;
    await quireStorage.saveBlob(blobKey, finalBytes);

    const pages: PageDescriptor[] = [];
    let prevOrder: string | null = null;
    for (let i = 0; i < inspected.pageCount; i++) {
      const d = inspected.dims[i] ?? { widthPt: 612, heightPt: 792 };
      const orderKey = generateOrderKey(prevOrder, null);
      prevOrder = orderKey;
      pages.push({
        pageId: createId('pg'),
        orderKey,
        widthPt: d.widthPt,
        heightPt: d.heightPt,
        source: {
          kind: 'pdf',
          blobKey,
          pdfPageNumber: i + 1,
          rotation: 0,
          fileName,
        },
      });
    }

    return {
      blobKey,
      pages,
      pageCount: inspected.pageCount,
      wasEncryptedUnlocked: Boolean(inspected.unlockedBytes),
    };
  }

  /**
   * Resolves null without rendering if every caller's `signal` aborts while the request is queued.
   */
  async renderPageTile(
    blobKey: string,
    pdfPageNumber: number,
    scale: number,
    rotation: 0 | 90 | 180 | 270 = 0,
    options: { signal?: AbortSignal } = {}
  ): Promise<ImageBitmap | null> {
    const quantizedScale = Math.max(0.25, Math.round(scale * 4) / 4);
    const cacheKey = `${blobKey}:${pdfPageNumber}:${quantizedScale}:${rotation}`;
    const existing = this.tileCache.get(cacheKey);
    if (existing) {
      this.tileCache.delete(cacheKey);
      this.tileCache.set(cacheKey, existing);
      return existing.bitmap;
    }

    const inFlight = this.inFlightTiles.get(cacheKey);
    if (inFlight) {
      inFlight.signals.push(options.signal);
      return inFlight.promise;
    }
    const signals = [options.signal];

    const pageKey = `${blobKey}:${pdfPageNumber}`;
    const includeLinks = !this.linkCache.has(pageKey);
    const promise = (async (): Promise<ImageBitmap | null> => {
      try {
        const res = await this.callDoc<{ bitmap?: ImageBitmap; links?: PdfLinkAnnotation[] }>(
          'renderTile',
          blobKey,
          { pageNumber: pdfPageNumber, scale: quantizedScale, rotation, includeLinks },
          () => {
            if (!signals.every((s) => s?.aborted)) return false;
            // Unregister right away so that a new caller cannot join a dropped render
            this.inFlightTiles.delete(cacheKey);
            this.inFlightTileByPage.delete(pageKey);
            return true;
          }
        );
        if (res?.links) this.rememberLinks(pageKey, res.links);
        const bitmap = res?.bitmap ?? null;
        if (bitmap) {
          const tileBytes = bitmap.width * bitmap.height * 4;
          this.tileCache.set(cacheKey, { bitmap, bytes: tileBytes });
          this.tileCacheBytes += tileBytes;
          this.evictTilesIfNeeded();
        }
        return bitmap;
      } catch (err) {
        logDiagnostic('warn', 'pdfEngine', `Tile render failed p.${pdfPageNumber}`, err);
        return null;
      }
    })();

    const entry: InFlightTile = { promise, signals };
    this.inFlightTiles.set(cacheKey, entry);
    if (includeLinks) this.inFlightTileByPage.set(pageKey, promise);
    void promise.then(() => {
      if (this.inFlightTiles.get(cacheKey) === entry) this.inFlightTiles.delete(cacheKey);
      if (this.inFlightTileByPage.get(pageKey) === promise) this.inFlightTileByPage.delete(pageKey);
    });
    return promise;
  }

  /**
   * Renders a crisp high-DPI viewport sub-tile when zoomed in (>2x), avoiding the 2400px full-page blur cap.
   */
  async renderPageSubTile(
    blobKey: string,
    pdfPageNumber: number,
    scale: number,
    rotation: 0 | 90 | 180 | 270,
    subRect: PdfSubRect,
    options: { signal?: AbortSignal } = {}
  ): Promise<ImageBitmap | null> {
    try {
      const res = await this.callDoc<{ bitmap?: ImageBitmap }>(
        'renderTile',
        blobKey,
        { pageNumber: pdfPageNumber, scale, rotation, subRect },
        () => options.signal?.aborted === true
      );
      return res?.bitmap ?? null;
    } catch {
      return null;
    }
  }

  private rememberLinks(pageKey: string, links: PdfLinkAnnotation[]): void {
    this.linkCache.set(pageKey, links);
    if (this.linkCache.size > this.maxCachedLinkPages) {
      const oldest = this.linkCache.keys().next().value;
      if (oldest !== undefined) this.linkCache.delete(oldest);
    }
  }

  async getPageLinks(
    blobKey: string,
    pdfPageNumber: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<PdfLinkAnnotation[]> {
    const pageKey = `${blobKey}:${pdfPageNumber}`;
    // A tile render in flight for this page brings the links along
    const tile = this.inFlightTileByPage.get(pageKey);
    if (tile && !this.linkCache.has(pageKey)) await tile;
    const cached = this.linkCache.get(pageKey);
    if (cached) return cached;
    if (options.signal?.aborted) return [];

    let request = this.inFlightLinks.get(pageKey);
    if (!request) {
      request = this.requestPageLinks(blobKey, pdfPageNumber).finally(() => {
        this.inFlightLinks.delete(pageKey);
      });
      this.inFlightLinks.set(pageKey, request);
    }
    return request;
  }

  private async requestPageLinks(
    blobKey: string,
    pdfPageNumber: number
  ): Promise<PdfLinkAnnotation[]> {
    try {
      const res = await this.callDoc<{ links?: PdfLinkAnnotation[] }>('getPageLinks', blobKey, {
        pageNumber: pdfPageNumber,
      });
      if (!res) return [];
      const links = res.links ?? [];
      this.rememberLinks(`${blobKey}:${pdfPageNumber}`, links);
      return links;
    } catch {
      return [];
    }
  }

  private evictTilesIfNeeded(): void {
    for (const [key, entry] of this.tileCache) {
      const overBudget =
        (this.tileCacheBytes > MAX_CACHED_TILE_BYTES && this.tileCache.size > MIN_CACHED_TILES) ||
        (this.tileCacheBytes > this.maxPosterTileBytes && this.tileCache.size > 1);
      if (this.tileCache.size <= this.maxCachedTiles && !overBudget) break;
      entry.bitmap.close();
      this.tileCacheBytes -= entry.bytes;
      this.tileCache.delete(key);
    }
  }

  trimMemoryForBackground(): void {
    this.clearAllTiles();
    for (const slot of this.pool.slice()) {
      slot.knownBlobs.clear();
      // A WASM heap never shrinks: only terminating the extra worker gives its memory back
      if (slot !== this.pool[0] && !slot.busy && slot.pending.size === 0) this.removeSlot(slot);
      else void this.callSlot(slot, 'evictAll').catch(() => {});
    }
  }

  clearAllTiles(): void {
    for (const entry of this.tileCache.values()) {
      entry.bitmap.close();
    }
    this.tileCache.clear();
    this.tileCacheBytes = 0;
  }
}

export const pdfEngine = new PdfEngine();
