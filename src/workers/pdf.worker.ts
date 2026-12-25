/// <reference lib="webworker" />
import { init as initPdfium, type WrappedPdfiumModule } from '@embedpdf/pdfium';
import pdfiumWasmUrl from '@embedpdf/pdfium/pdfium.wasm?url';

/**
 * Dedicated PDFTileWorker (PDFium-WASM Pool — TDD §2 & §5.1).
 *
 * - Renders PDF pages & high-zoom viewport sub-tiles completely off the main thread
 *   into transferred `ImageBitmap`s using `FPDF_REVERSE_BYTE_ORDER` (native RGBA).
 * - Parses 200+ page dimensions via `FPDF_GetPageSizeByIndex` in milliseconds.
 * - Unlocks password-protected PDFs via `PDFiumExt_SaveAsCopy` so reloads & vector
 *   exports never lose access or store plaintext passwords.
 */

const FPDF_ERR_PASSWORD = 4;
const FPDFBitmap_BGRA = 4;
const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10;
const PDFACTION_GOTO = 1;
const PDFACTION_URI = 3;

export interface PdfWorkerLink {
  rectPt: [number, number, number, number];
  destPageNumber?: number;
  url?: string;
}

export interface PdfWorkerSubRect {
  xPx: number;
  yPx: number;
  wPx: number;
  hPx: number;
}

export interface PdfWorkerRequest {
  id: number;
  method: 'inspectAndUnlock' | 'renderTile' | 'getPageLinks' | 'evictAll';
  params?: Record<string, unknown>;
}

export interface PdfWorkerResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface OpenDocEntry {
  docPtr: number;
  dataPtr: number;
  lastUsed: number;
}

let pdfiumPromise: Promise<WrappedPdfiumModule> | null = null;
/** Kept so that replacing the PDFium instance (trap, background trim) needs no download or compile. */
let wasmModule: WebAssembly.Module | null = null;
/** A WASM heap never shrinks, so on background an instance grown past this is discarded. */
const MAX_IDLE_HEAP_BYTES = 64 * 1024 * 1024;
const openDocs = new Map<string, OpenDocEntry>();
const MAX_OPEN_DOCS = 2;
/** PDFium reports the file's own /Count, which a damaged PDF can overstate by orders of magnitude. */
const MAX_IMPORT_PAGES = 20_000;
/** Just under iPadOS's 16,777,216 px canvas limit (leaves room for rounding); larger rasters also risk OOM. */
const MAX_TILE_PIXELS = 16_700_000;

/** Compiles while streaming where possible, so no copy of the 4.6 MB file is pinned per worker. */
async function compilePdfium(): Promise<WebAssembly.Module> {
  const resp = await fetch(pdfiumWasmUrl);
  if (!resp.ok) throw new Error(`Failed to fetch PDFium WASM (${resp.status})`);
  // compileStreaming insists on the MIME type, which not every host sends
  if (
    typeof WebAssembly.compileStreaming === 'function' &&
    resp.headers?.get('Content-Type') === 'application/wasm'
  ) {
    return WebAssembly.compileStreaming(resp);
  }
  return WebAssembly.compile(await resp.arrayBuffer());
}

function instantiatePdfium(): Promise<WrappedPdfiumModule> {
  return new Promise((resolve, reject) => {
    const instantiateWasm = (
      imports: WebAssembly.Imports,
      onInstance: (instance: WebAssembly.Instance) => void
    ) => {
      (async () => {
        wasmModule ??= await compilePdfium();
        onInstance(await WebAssembly.instantiate(wasmModule, imports));
      })().catch(reject); // Emscripten itself would wait forever
      return {};
    };
    initPdfium({ instantiateWasm } as Parameters<typeof initPdfium>[0]).then(resolve, reject);
  });
}

/** After a trap/abort the instance is unusable: the next request starts a fresh one. */
function discardPdfium(): void {
  pdfiumPromise = null;
  openDocs.clear(); // pointers into the dead heap
}

function getPdfium(): Promise<WrappedPdfiumModule> {
  if (!pdfiumPromise) {
    const loading = instantiatePdfium().then((mod) => {
      mod.PDFiumExt_Init();
      return mod;
    });
    pdfiumPromise = loading;
    // A failed load (e.g. offline before the WASM is cached) must not poison later requests
    loading.catch(() => {
      if (pdfiumPromise === loading) pdfiumPromise = null;
    });
  }
  return pdfiumPromise;
}

function closeDocEntry(mod: WrappedPdfiumModule, entry: OpenDocEntry): void {
  try {
    mod.FPDF_CloseDocument(entry.docPtr);
  } catch {
    // ignore
  }
  try {
    mod.pdfium.wasmExports.free(entry.dataPtr);
  } catch {
    // ignore
  }
}

/** Closes the least recently used documents until one more fits. */
function makeRoomForDoc(mod: WrappedPdfiumModule): void {
  while (openDocs.size >= MAX_OPEN_DOCS) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, v] of openDocs.entries()) {
      if (v.lastUsed < oldestTime) {
        oldestTime = v.lastUsed;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    const entry = openDocs.get(oldestKey);
    if (entry) closeDocEntry(mod, entry);
    openDocs.delete(oldestKey);
  }
}

function getHeapU8(mod: WrappedPdfiumModule): Uint8Array {
  const m = mod.pdfium as unknown as {
    HEAPU8?: Uint8Array;
    wasmExports?: { memory?: WebAssembly.Memory };
  };
  if (m.HEAPU8) return m.HEAPU8;
  if (m.wasmExports?.memory) return new Uint8Array(m.wasmExports.memory.buffer);
  throw new Error('PDFium WASM memory buffer unavailable');
}

function openMemDoc(
  mod: WrappedPdfiumModule,
  bytes: Uint8Array,
  password = ''
): { docPtr: number; dataPtr: number } {
  const dataPtr = mod.pdfium.wasmExports.malloc(bytes.byteLength);
  if (!dataPtr) {
    // RuntimeError: onmessage then discards this instance, whose heap is full or fragmented
    throw new WebAssembly.RuntimeError('PDFium WASM out of memory while allocating PDF buffer');
  }
  getHeapU8(mod).set(bytes, dataPtr);
  const docPtr = mod.FPDF_LoadMemDocument(dataPtr, bytes.byteLength, password);
  if (!docPtr) {
    const errCode = mod.FPDF_GetLastError();
    mod.pdfium.wasmExports.free(dataPtr);
    if (errCode === FPDF_ERR_PASSWORD) {
      throw new Error('PDF is password-protected (invalid or missing password).');
    }
    throw new Error(`Failed to load PDF document (PDFium error ${errCode}).`);
  }
  return { docPtr, dataPtr };
}

function ensureOpenDoc(
  mod: WrappedPdfiumModule,
  blobKey: string,
  bytes?: Uint8Array
): OpenDocEntry | null {
  const existing = openDocs.get(blobKey);
  if (existing) {
    existing.lastUsed = Date.now();
    return existing;
  }
  if (!bytes) return null;
  // Close first: otherwise the heap peaks at one file more than is kept, and it never shrinks
  makeRoomForDoc(mod);
  const opened = openMemDoc(mod, bytes, '');
  const entry: OpenDocEntry = { ...opened, lastUsed: Date.now() };
  openDocs.set(blobKey, entry);
  return entry;
}

function saveUnlockedCopy(mod: WrappedPdfiumModule, docPtr: number): Uint8Array | null {
  // SaveAsCopy keeps the original security handler unless encryption is removed first
  if (!mod.EPDF_RemoveEncryption(docPtr)) return null;
  const writerPtr = mod.PDFiumExt_OpenFileWriter();
  if (!writerPtr) return null;
  try {
    const ok = mod.PDFiumExt_SaveAsCopy(docPtr, writerPtr);
    if (!ok) return null;
    const size = mod.PDFiumExt_GetFileWriterSize(writerPtr);
    if (size <= 0) return null;
    const outPtr = mod.pdfium.wasmExports.malloc(size);
    if (!outPtr) return null;
    try {
      mod.PDFiumExt_GetFileWriterData(writerPtr, outPtr, size);
      // Only trust the copy if it really opens without the password
      const checkPtr = mod.FPDF_LoadMemDocument(outPtr, size, '');
      if (!checkPtr) return null;
      mod.FPDF_CloseDocument(checkPtr);
      return new Uint8Array(getHeapU8(mod).subarray(outPtr, outPtr + size));
    } finally {
      mod.pdfium.wasmExports.free(outPtr);
    }
  } finally {
    mod.PDFiumExt_CloseFileWriter(writerPtr);
  }
}

function extractPageLinks(
  mod: WrappedPdfiumModule,
  docPtr: number,
  pagePtr: number
): PdfWorkerLink[] {
  const links: PdfWorkerLink[] = [];
  const startPosPtr = mod.pdfium.wasmExports.malloc(4);
  const linkAnnotPtr = mod.pdfium.wasmExports.malloc(4);
  const rectPtr = mod.pdfium.wasmExports.malloc(16); // FS_RECTF: left, top, right, bottom (4 floats)

  try {
    const pageH = mod.FPDF_GetPageHeightF(pagePtr) || 792;
    mod.pdfium.setValue(startPosPtr, 0, 'i32');

    while (mod.FPDFLink_Enumerate(pagePtr, startPosPtr, linkAnnotPtr)) {
      const annot = mod.pdfium.getValue(linkAnnotPtr, 'i32');
      if (!annot) continue;
      if (!mod.FPDFLink_GetAnnotRect(annot, rectPtr)) continue;

      const left = mod.pdfium.getValue(rectPtr, 'float');
      const topPdf = mod.pdfium.getValue(rectPtr + 4, 'float');
      const right = mod.pdfium.getValue(rectPtr + 8, 'float');
      const bottomPdf = mod.pdfium.getValue(rectPtr + 12, 'float');

      // Convert PDF bottom-left coordinates to viewport top-left
      const x = Math.min(left, right);
      const yTop = pageH - Math.max(topPdf, bottomPdf);
      const w = Math.abs(right - left);
      const h = Math.abs(topPdf - bottomPdf);

      const destPtr = mod.FPDFLink_GetDest(docPtr, annot);
      if (destPtr) {
        const destIdx = mod.FPDFDest_GetDestPageIndex(docPtr, destPtr);
        if (destIdx >= 0) {
          links.push({ rectPt: [x, yTop, w, h], destPageNumber: destIdx + 1 });
          continue;
        }
      }

      const actionPtr = mod.FPDFLink_GetAction(annot);
      if (actionPtr) {
        const actionType = mod.FPDFAction_GetType(actionPtr);
        if (actionType === PDFACTION_GOTO) {
          const actDest = mod.FPDFAction_GetDest(docPtr, actionPtr);
          if (actDest) {
            const destIdx = mod.FPDFDest_GetDestPageIndex(docPtr, actDest);
            if (destIdx >= 0) {
              links.push({ rectPt: [x, yTop, w, h], destPageNumber: destIdx + 1 });
            }
          }
        } else if (actionType === PDFACTION_URI) {
          const uriLen = mod.FPDFAction_GetURIPath(docPtr, actionPtr, 0, 0);
          if (uriLen > 1) {
            const uriBuf = mod.pdfium.wasmExports.malloc(uriLen);
            if (uriBuf) {
              try {
                mod.FPDFAction_GetURIPath(docPtr, actionPtr, uriBuf, uriLen);
                const url = mod.pdfium.UTF8ToString(uriBuf);
                if (url) {
                  links.push({ rectPt: [x, yTop, w, h], url });
                }
              } finally {
                mod.pdfium.wasmExports.free(uriBuf);
              }
            }
          }
        }
      }
    }
    return links;
  } finally {
    mod.pdfium.wasmExports.free(startPosPtr);
    mod.pdfium.wasmExports.free(linkAnnotPtr);
    mod.pdfium.wasmExports.free(rectPtr);
  }
}

async function handleRequest(
  method: PdfWorkerRequest['method'],
  params: Record<string, unknown> = {}
): Promise<{ result: unknown; transfer: Transferable[] }> {
  if (method === 'evictAll' && !pdfiumPromise) return { result: true, transfer: [] };

  let source = getPdfium();
  let mod = await source;
  // The instance may have been discarded while this request was queued behind its startup
  while (source !== pdfiumPromise) {
    source = getPdfium();
    mod = await source;
  }

  if (method === 'evictAll') {
    for (const entry of openDocs.values()) {
      closeDocEntry(mod, entry);
    }
    openDocs.clear();
    if (getHeapU8(mod).byteLength > MAX_IDLE_HEAP_BYTES) pdfiumPromise = null;
    return { result: true, transfer: [] };
  }

  if (method === 'inspectAndUnlock') {
    const bytes = params.bytes as Uint8Array;
    const password = typeof params.password === 'string' ? params.password : '';
    const keepOpenAs = typeof params.keepOpenAs === 'string' ? params.keepOpenAs : '';
    makeRoomForDoc(mod);
    const { docPtr, dataPtr } = openMemDoc(mod, bytes, password);
    let keptOpen = false;
    try {
      const pageCount = mod.FPDF_GetPageCount(docPtr);
      if (pageCount <= 0) throw new Error('This PDF has no pages.');
      if (pageCount > MAX_IMPORT_PAGES) {
        throw new Error(`This PDF is damaged or too large (${pageCount} pages).`);
      }
      const dims: Array<{ widthPt: number; heightPt: number }> = [];
      const wPtr = mod.pdfium.wasmExports.malloc(8);
      const hPtr = mod.pdfium.wasmExports.malloc(8);
      try {
        for (let i = 0; i < pageCount; i++) {
          const ok = mod.FPDF_GetPageSizeByIndex(docPtr, i, wPtr, hPtr);
          if (ok) {
            const w = mod.pdfium.getValue(wPtr, 'double');
            const h = mod.pdfium.getValue(hPtr, 'double');
            dims.push({
              widthPt: Number((w > 0 ? w : 612).toFixed(2)),
              heightPt: Number((h > 0 ? h : 792).toFixed(2)),
            });
          } else {
            dims.push({ widthPt: 612, heightPt: 792 });
          }
        }
      } finally {
        mod.pdfium.wasmExports.free(wPtr);
        mod.pdfium.wasmExports.free(hPtr);
      }

      let unlockedBytes: Uint8Array | null = null;
      if (password) {
        unlockedBytes = saveUnlockedCopy(mod, docPtr);
        // Never fall back to storing the still-encrypted file: it could not be opened again
        if (!unlockedBytes) {
          throw new Error('This protected PDF could not be unlocked for offline use.');
        }
      } else if (mod.EPDF_IsEncrypted(docPtr)) {
        // Owner-restricted PDF: PDFium opens it without a password, but the pdf-lib export copies
        // its still-encrypted streams verbatim, so store a decrypted copy when possible.
        unlockedBytes = saveUnlockedCopy(mod, docPtr);
      }

      const transfer: Transferable[] = [];
      if (unlockedBytes) transfer.push(unlockedBytes.buffer);
      // Not after unlocking: removing the encryption changed the open document
      if (keepOpenAs && !unlockedBytes) {
        // The importer renders this document next: skip re-reading and re-parsing the whole file
        openDocs.set(keepOpenAs, { docPtr, dataPtr, lastUsed: Date.now() });
        keptOpen = true;
      }
      return {
        result: { pageCount, dims, unlockedBytes, keptOpen },
        transfer,
      };
    } finally {
      if (!keptOpen) closeDocEntry(mod, { docPtr, dataPtr, lastUsed: 0 });
    }
  }

  if (method === 'renderTile') {
    const blobKey = String(params.blobKey);
    const bytes = params.bytes as Uint8Array | undefined;
    const pageNumber = Number(params.pageNumber);
    const scale = Number(params.scale);
    const rotationDeg = Number(params.rotation ?? 0);
    const subRect = params.subRect as PdfWorkerSubRect | undefined;

    const entry = ensureOpenDoc(mod, blobKey, bytes);
    if (!entry) {
      return { result: { needsBytes: true }, transfer: [] };
    }

    const pagePtr = mod.FPDF_LoadPage(entry.docPtr, pageNumber - 1);
    if (!pagePtr) return { result: null, transfer: [] };

    // Copy the pixels out and release every PDFium handle before awaiting createImageBitmap:
    // another request (evictAll on background, or opening a third PDF) can run during that
    // await and close this document, after which FPDF_ClosePage would be a use-after-free. Each
    // queued render would also stack another multi-MB buffer on a heap that never shrinks.
    let imageData: ImageData;
    let links: PdfWorkerLink[] | undefined;
    let trapped = false;
    try {
      const pageW = mod.FPDF_GetPageWidthF(pagePtr) || 612;
      const pageH = mod.FPDF_GetPageHeightF(pagePtr) || 792;
      const rotSteps = (((rotationDeg % 360) + 360) % 360) / 90; // 0, 1, 2, 3
      const swapped = rotSteps === 1 || rotSteps === 3;
      // Poster/CAD-sized pages: lower the full-page scale instead of allocating gigabytes (callers
      // stretch the bitmap to the page box). Sub-tiles keep `scale`; their output is viewport-sized.
      const fitScale = subRect ? scale : Math.min(scale, Math.sqrt(MAX_TILE_PIXELS / (pageW * pageH)));
      const fullW = Math.max(1, Math.round((swapped ? pageH : pageW) * fitScale));
      const fullH = Math.max(1, Math.round((swapped ? pageW : pageH) * fitScale));

      const outW = subRect ? Math.max(1, Math.round(subRect.wPx)) : fullW;
      const outH = subRect ? Math.max(1, Math.round(subRect.hPx)) : fullH;
      const startX = subRect ? -Math.round(subRect.xPx) : 0;
      const startY = subRect ? -Math.round(subRect.yPx) : 0;

      const stride = outW * 4;
      const bufSize = stride * outH;
      const bufPtr = mod.pdfium.wasmExports.malloc(bufSize);
      if (!bufPtr) {
        throw new WebAssembly.RuntimeError('PDFium WASM out of memory allocating bitmap');
      }

      try {
        const bitmapPtr = mod.FPDFBitmap_CreateEx(outW, outH, FPDFBitmap_BGRA, bufPtr, stride);
        if (!bitmapPtr) {
          throw new Error('FPDFBitmap_CreateEx returned null');
        }
        try {
          mod.FPDFBitmap_FillRect(bitmapPtr, 0, 0, outW, outH, 0xffffffff);
          mod.FPDF_RenderPageBitmap(
            bitmapPtr,
            pagePtr,
            startX,
            startY,
            fullW,
            fullH,
            rotSteps,
            FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER
          );
          // slice() copies straight into a fresh buffer without zero-filling it first
          const rgba = getHeapU8(mod).slice(bufPtr, bufPtr + bufSize);
          imageData = new ImageData(new Uint8ClampedArray(rgba.buffer), outW, outH);
        } finally {
          mod.FPDFBitmap_Destroy(bitmapPtr);
        }
      } finally {
        mod.pdfium.wasmExports.free(bufPtr);
      }
      if (params.includeLinks) {
        // The parsed page is at hand; a separate getPageLinks would load it all over again
        try {
          links = extractPageLinks(mod, entry.docPtr, pagePtr);
        } catch (err) {
          // The tile must not fail because of its links; getPageLinks can still be asked for them
          if (err instanceof WebAssembly.RuntimeError) {
            trapped = true;
            links = []; // asking again would only trap again
            discardPdfium();
          }
        }
      }
    } finally {
      if (!trapped) mod.FPDF_ClosePage(pagePtr);
    }

    const bitmap = await createImageBitmap(imageData);
    return {
      result: { bitmap, width: imageData.width, height: imageData.height, links },
      transfer: [bitmap],
    };
  }

  if (method === 'getPageLinks') {
    const blobKey = String(params.blobKey);
    const bytes = params.bytes as Uint8Array | undefined;
    const pageNumber = Number(params.pageNumber);

    const entry = ensureOpenDoc(mod, blobKey, bytes);
    if (!entry) {
      return { result: { needsBytes: true }, transfer: [] };
    }

    const pagePtr = mod.FPDF_LoadPage(entry.docPtr, pageNumber - 1);
    if (!pagePtr) return { result: { links: [] }, transfer: [] };

    try {
      return {
        result: { links: extractPageLinks(mod, entry.docPtr, pagePtr) },
        transfer: [],
      };
    } finally {
      mod.FPDF_ClosePage(pagePtr);
    }
  }

  throw new Error(`Unknown PDFTileWorker method: ${method}`);
}

self.onmessage = async (ev: MessageEvent<PdfWorkerRequest>) => {
  const { id, method, params } = ev.data;
  try {
    const { result, transfer } = await handleRequest(method, params);
    self.postMessage({ id, ok: true, result } satisfies PdfWorkerResponse, transfer);
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError) {
      // Corrupt PDF or WASM OOM
      discardPdfium();
    }
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies PdfWorkerResponse);
  }
};
