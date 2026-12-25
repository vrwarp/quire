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
  /** performance.now(): with wall time, a clock set back would evict (close) each new tile at once. */
  lastUsed: number;
}

interface WorkerSlot {
  worker: Worker;
  rpcId: number;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  knownBlobs: Set<string>;
  /** PDFs whose bytes are being loaded and sent to this worker; settles without rejecting. */
  opening: Map<string, Promise<void>>;
}

/**
 * Memory-Bounded PDFium-WASM Tile Engine (2-Worker Pool — TDD §2 & §5.1).
 *
 * - Spawns up to 2 dedicated `PDFTileWorker`s running PDFium-WASM for parallel
 *   off-main-thread page rasterization & zoomed viewport sub-tiles.
 * - Unlocks password-protected PDFs via PDFium at import time so reloads & vector
 *   exports work seamlessly without storing plaintext passwords.
 * - Enforces a strict 16-tile `ImageBitmap` LRU (`bitmap.close()` on eviction) and
 *   automatically trims worker & tile caches on `visibilitychange === 'hidden'`.
 */
class PdfEngine {
  private pool: WorkerSlot[] = [];
  private nextWorkerIdx = 0;
  private readonly poolSize = 2;
  private tileCache = new Map<string, CachedTile>();
  private inFlightTiles = new Map<string, Promise<ImageBitmap | null>>();
  private readonly maxCachedTiles = 16;
  /** Poster-sized pages reach 64 MB per tile, so the count limit alone could hold 1 GB. */
  private readonly maxCachedTileBytes = 400 * 1024 * 1024;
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

  private ensurePool(): WorkerSlot[] {
    this.ensureVisibilityTrim();
    if (this.pool.length >= this.poolSize) return this.pool;
    if (typeof Worker === 'undefined') {
      throw new Error('PDFTileWorker requires Web Workers');
    }
    // Also refills slots lost to a crashed worker
    for (let i = this.pool.length; i < this.poolSize; i++) {
      const worker = new Worker(new URL('../workers/pdf.worker.ts', import.meta.url), {
        type: 'module',
        name: `quire-pdf-worker-${i}`,
      });
      const slot: WorkerSlot = {
        worker,
        rpcId: 0,
        pending: new Map(),
        knownBlobs: new Set(),
        opening: new Map(),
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
    }
    return this.pool;
  }

  /** Drops a dead worker, failing its outstanding calls so no import or tile render waits forever. */
  private retireSlot(slot: WorkerSlot): void {
    const idx = this.pool.indexOf(slot);
    if (idx === -1) return;
    this.pool.splice(idx, 1);
    slot.worker.terminate();
    const calls = [...slot.pending.values()];
    slot.pending.clear();
    for (const call of calls) call.reject(new Error('The PDF worker stopped unexpectedly. Please try again.'));
  }

  private pickSlot(blobKey?: string): WorkerSlot {
    const pool = this.ensurePool();
    if (blobKey) {
      // Prefer a worker that already has this PDF open to avoid re-sending bytes
      const existing = pool.find((s) => s.knownBlobs.has(blobKey));
      if (existing) return existing;
    }
    const slot = pool[this.nextWorkerIdx % pool.length];
    this.nextWorkerIdx = (this.nextWorkerIdx + 1) % pool.length;
    return slot;
  }

  private callSlot<T>(
    slot: WorkerSlot,
    method: PdfWorkerRequest['method'],
    params?: Record<string, unknown>,
    transfer: Transferable[] = []
  ): Promise<T> {
    const id = ++slot.rpcId;
    return new Promise<T>((resolve, reject) => {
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

  /**
   * Runs a document call, sending the PDF bytes only when the worker does not have it open.
   * Concurrent calls for the same PDF wait for the first one to deliver the bytes: loading up to
   * 200 MB once per visible page would exhaust memory on iPad.
   */
  private async callWithDoc<T extends object>(
    blobKey: string,
    method: 'renderTile' | 'getPageLinks',
    params: Record<string, unknown>
  ): Promise<T | null> {
    const slot = this.pickSlot(blobKey);
    for (;;) {
      const res = await this.callSlot<(T & { needsBytes?: boolean }) | null>(slot, method, {
        blobKey,
        ...params,
      });
      if (!res?.needsBytes) return res;
      const opening = slot.opening.get(blobKey);
      if (opening) {
        await opening;
        continue;
      }
      const sent = this.sendWithBytes<T>(slot, blobKey, method, params);
      const release = () => {
        slot.opening.delete(blobKey);
      };
      slot.opening.set(blobKey, sent.then(release, release));
      return sent;
    }
  }

  private async sendWithBytes<T>(
    slot: WorkerSlot,
    blobKey: string,
    method: 'renderTile' | 'getPageLinks',
    params: Record<string, unknown>
  ): Promise<T | null> {
    const bytes = await quireStorage.loadBlob(blobKey);
    if (!bytes) return null;
    const copy = new Uint8Array(bytes);
    const res = await this.callSlot<T | null>(slot, method, { blobKey, bytes: copy, ...params }, [
      copy.buffer,
    ]);
    slot.knownBlobs.add(blobKey);
    return res;
  }

  async importPdfBytes(
    bytes: Uint8Array,
    fileName: string,
    password?: string
  ): Promise<PdfImportResult> {
    if (bytes.byteLength > 200 * 1024 * 1024) {
      throw new Error('PDF exceeds 200 MB safety limit. Please split or compress the PDF first.');
    }

    const slot = this.pickSlot();
    const copy = new Uint8Array(bytes);
    const inspected = await this.callSlot<{
      pageCount: number;
      dims: Array<{ widthPt: number; heightPt: number }>;
      unlockedBytes: Uint8Array | null;
    }>(slot, 'inspectAndUnlock', { bytes: copy, password: password ?? '' }, [copy.buffer]);

    const finalBytes = inspected.unlockedBytes ?? bytes;
    const blobKey = `pdf_${createId('blob')}`;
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

  async renderPageTile(
    blobKey: string,
    pdfPageNumber: number,
    scale: number,
    rotation: 0 | 90 | 180 | 270 = 0
  ): Promise<ImageBitmap | null> {
    const quantizedScale = Math.max(0.25, Math.round(scale * 4) / 4);
    const cacheKey = `${blobKey}:${pdfPageNumber}:${quantizedScale}:${rotation}`;
    const existing = this.tileCache.get(cacheKey);
    if (existing) {
      existing.lastUsed = performance.now();
      return existing.bitmap;
    }

    const inFlight = this.inFlightTiles.get(cacheKey);
    if (inFlight) return inFlight;

    const promise = (async (): Promise<ImageBitmap | null> => {
      try {
        const res = await this.callWithDoc<{ bitmap?: ImageBitmap }>(blobKey, 'renderTile', {
          pageNumber: pdfPageNumber,
          scale: quantizedScale,
          rotation,
        });
        const bitmap = res?.bitmap ?? null;
        if (bitmap) {
          this.tileCache.set(cacheKey, { bitmap, lastUsed: performance.now() });
          this.evictTilesIfNeeded();
        }
        return bitmap;
      } catch (err) {
        logDiagnostic('warn', 'pdfEngine', `Tile render failed p.${pdfPageNumber}`, err);
        return null;
      } finally {
        this.inFlightTiles.delete(cacheKey);
      }
    })();

    this.inFlightTiles.set(cacheKey, promise);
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
    subRect: PdfSubRect
  ): Promise<ImageBitmap | null> {
    try {
      const res = await this.callWithDoc<{ bitmap?: ImageBitmap }>(blobKey, 'renderTile', {
        pageNumber: pdfPageNumber,
        scale,
        rotation,
        subRect,
      });
      return res?.bitmap ?? null;
    } catch {
      return null;
    }
  }

  async getPageLinks(blobKey: string, pdfPageNumber: number): Promise<PdfLinkAnnotation[]> {
    try {
      const res = await this.callWithDoc<{ links?: PdfLinkAnnotation[] }>(blobKey, 'getPageLinks', {
        pageNumber: pdfPageNumber,
      });
      return res?.links ?? [];
    } catch {
      return [];
    }
  }

  private evictTilesIfNeeded(): void {
    let bytes = 0;
    for (const { bitmap } of this.tileCache.values()) bytes += bitmap.width * bitmap.height * 4;
    while (
      this.tileCache.size > this.maxCachedTiles ||
      (bytes > this.maxCachedTileBytes && this.tileCache.size > 1)
    ) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of this.tileCache.entries()) {
        if (v.lastUsed < oldestTime) {
          oldestTime = v.lastUsed;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const entry = this.tileCache.get(oldestKey);
      if (entry) {
        bytes -= entry.bitmap.width * entry.bitmap.height * 4;
        entry.bitmap.close();
      }
      this.tileCache.delete(oldestKey);
    }
  }

  trimMemoryForBackground(): void {
    this.clearAllTiles();
    for (const slot of this.pool) {
      slot.knownBlobs.clear();
      void this.callSlot(slot, 'evictAll').catch(() => {});
    }
  }

  clearAllTiles(): void {
    for (const entry of this.tileCache.values()) {
      entry.bitmap.close();
    }
    this.tileCache.clear();
  }
}

export const pdfEngine = new PdfEngine();
