/// <reference lib="webworker" />
import { Zip, ZipDeflate, ZipPassThrough, Unzip, UnzipInflate, unzipSync, strToU8, strFromU8 } from 'fflate';
import type { AppSettings, Folder, NoteDocument } from '../types';
import { buildVectorPdfBytes } from '../engine/pdfVectorBuilder';

/**
 * Dedicated ExportWorker (TDD §2 & §7.4):
 * - Off-main-thread Vector PDF synthesis (fontkit Unicode + Knockout Highlighters + Cubic Bézier)
 * - Streaming `fflate` `.quire` Note & Full-Library archive compression/decompression
 * - Zip-bomb & path-traversal safety bounds during import
 */

const MAX_UNZIPPED_BYTES = 512 * 1024 * 1024; // 512 MB safety cap (floor)
const MAX_EXPANSION_RATIO = 16;

export interface ExportWorkerRequest {
  id: number;
  method: 'exportVectorPdf' | 'packArchive' | 'unpackArchive';
  params: Record<string, unknown>;
}

export interface ExportWorkerResponse {
  id: number;
  ok: boolean;
  progress?: { pct: number; label: string };
  result?: unknown;
  error?: string;
}

let cachedFontBytes: Uint8Array | undefined = undefined;

async function loadUnicodeFont(fontUrl?: string): Promise<Uint8Array | null> {
  if (cachedFontBytes !== undefined) return cachedFontBytes;
  if (!fontUrl) return null;
  // Failures are not cached: a momentary network drop must not degrade every later export
  try {
    const resp = await fetch(fontUrl);
    if (!resp.ok) return null;
    cachedFontBytes = new Uint8Array(await resp.arrayBuffer());
    return cachedFontBytes;
  } catch {
    return null;
  }
}

/** Audio and raster images gain nothing from deflate. Blob keys carry no extension, so sniff. */
function isCompressedMedia(d: Uint8Array): boolean {
  if (d.byteLength < 12) return false;
  const tag = (at: number) => String.fromCharCode(d[at], d[at + 1], d[at + 2], d[at + 3]);
  return (
    (d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff) || // JPEG
    (d[0] === 0x1a && d[1] === 0x45 && d[2] === 0xdf && d[3] === 0xa3) || // WebM
    tag(0) === '\x89PNG' ||
    tag(4) === 'ftyp' || // MP4 / M4A / HEIC
    (tag(0) === 'RIFF' && tag(8) === 'WEBP')
  );
}

const isPdf = (d: Uint8Array): boolean =>
  d[0] === 0x25 && d[1] === 0x50 && d[2] === 0x44 && d[3] === 0x46;

/** Compact JSON in one chunk per array item, so a library never becomes a single huge string. */
function* manifestChunks(manifest: Record<string, unknown>): Generator<string> {
  let sep = '{';
  for (const [key, value] of Object.entries(manifest)) {
    if (value === undefined) continue;
    yield `${sep}${JSON.stringify(key)}:`;
    sep = ',';
    if (Array.isArray(value)) {
      yield '[';
      for (let i = 0; i < value.length; i++) {
        yield (i > 0 ? ',' : '') + (JSON.stringify(value[i]) ?? 'null');
      }
      yield ']';
    } else {
      yield JSON.stringify(value);
    }
  }
  yield sep === '{' ? '{}' : '}';
}

/** Text entries are encoded and deflated piece by piece. */
interface ZipEntry {
  path: string;
  data: Uint8Array | Iterable<string>;
}

export function streamZipFiles(
  entries: ZipEntry[],
  onProgress?: (pct: number, label: string) => void
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let totalLen = 0;

    const zip = new Zip((err, chunk, final) => {
      if (err) {
        reject(err);
        return;
      }
      if (chunk && chunk.byteLength > 0) {
        chunks.push(chunk);
        totalLen += chunk.byteLength;
      }
      if (final) {
        const merged = new Uint8Array(totalLen);
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.byteLength;
        }
        resolve(merged);
      }
    });

    entries.forEach((entry, i) => {
      const { path, data } = entry;
      onProgress?.(Math.round(((i + 0.5) / entries.length) * 95), `Packing ${path}…`);
      if (!(data instanceof Uint8Array)) {
        const stream = new ZipDeflate(path, { level: 6 });
        zip.add(stream);
        for (const text of data) stream.push(strToU8(text));
        stream.push(new Uint8Array(0), true);
        return;
      }
      const stream = isCompressedMedia(data)
        ? new ZipPassThrough(path)
        : new ZipDeflate(path, { level: isPdf(data) ? 1 : 6 });
      zip.add(stream);
      stream.push(data, true);
      entry.data = new Uint8Array(0); // a deflated source can go now; stored ones live on as chunks
    });

    zip.end();
    onProgress?.(100, 'Archive ready');
  });
}

function isUnsafeEntryPath(name: string): boolean {
  return !name || name.includes('..') || name.includes('\\');
}

/** Scale the bomb guard with the archive: large libraries must restore from their own backups. */
function maxUnzippedBytes(archive: Uint8Array): number {
  return Math.max(MAX_UNZIPPED_BYTES, archive.byteLength * MAX_EXPANSION_RATIO);
}

function sizeLimitError(maxBytes: number): Error {
  return new Error(`Archive exceeds ${Math.round(maxBytes / (1024 * 1024))} MB safety limit`);
}

const DAMAGED = 'Archive is damaged or incomplete';

/** The archive has no readable central directory, which means its end is missing. */
class NoZipDirectoryError extends Error {}

/**
 * Reads entries through the ZIP central directory, at the sizes it declares. The streaming `Unzip`
 * reader has to guess where each entry ends by scanning the compressed bytes for a `PK` signature
 * (our writer emits data descriptors), so a large PDF/audio blob containing those 4 bytes made a
 * perfectly good backup impossible to restore.
 */
export function unzipArchive(bytes: Uint8Array): Record<string, Uint8Array> {
  const maxBytes = maxUnzippedBytes(bytes);
  let totalExtracted = 0;
  const expectedSizes = new Map<string, number>();
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter: (file) => {
        if (isUnsafeEntryPath(file.name.replace(/^\/+/, ''))) {
          throw new Error(`Unsafe archive entry path: ${file.name}`);
        }
        // Stored entries are copied by `size`, deflated ones allocated by `originalSize`
        totalExtracted += Math.max(file.size, file.originalSize);
        if (totalExtracted > maxBytes) throw sizeLimitError(maxBytes);
        expectedSizes.set(file.name, file.originalSize);
        return true;
      },
    });
  } catch (err) {
    if ((err as { code?: number }).code === undefined) throw err;
    if (expectedSizes.size === 0) throw new NoZipDirectoryError(DAMAGED, { cause: err });
    throw new Error(DAMAGED, { cause: err });
  }
  const files: Record<string, Uint8Array> = {};
  for (const [name, data] of Object.entries(entries)) {
    if (data.byteLength !== expectedSizes.get(name)) throw new Error(DAMAGED);
    files[name.replace(/^\/+/, '')] = data;
  }
  return files;
}

/** Salvages whole entries from the local headers when there is no central directory. */
function salvageArchive(bytes: Uint8Array): Record<string, Uint8Array> {
  const maxBytes = maxUnzippedBytes(bytes);
  const files: Record<string, Uint8Array> = {};
  let totalExtracted = 0;
  const unzip = new Unzip((file) => {
    const safeName = file.name.replace(/^\/+/, '');
    if (isUnsafeEntryPath(safeName)) throw new Error(`Unsafe archive entry path: ${file.name}`);
    const chunks: Uint8Array[] = [];
    let fileLen = 0;
    file.ondata = (err, data, final) => {
      if (err) throw err;
      if (data && data.byteLength > 0) {
        totalExtracted += data.byteLength;
        if (totalExtracted > maxBytes) throw sizeLimitError(maxBytes);
        chunks.push(data);
        fileLen += data.byteLength;
      }
      if (final) {
        const merged = new Uint8Array(fileLen);
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.byteLength;
        }
        files[safeName] = merged;
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  try {
    unzip.push(bytes, true);
  } catch (err) {
    if ((err as { code?: number }).code === undefined) throw err;
    // The cut-off tail cannot be read. What came before it is whole.
  }
  // Without the notes there is nothing to rescue
  if (!files['manifest.json']) throw new Error(DAMAGED);
  return files;
}

self.onmessage = async (ev: MessageEvent<ExportWorkerRequest>) => {
  const { id, method, params } = ev.data;
  const emitProgress = (pct: number, label: string) => {
    self.postMessage({ id, ok: true, progress: { pct, label } } satisfies ExportWorkerResponse);
  };

  try {
    if (method === 'exportVectorPdf') {
      const note = params.note as NoteDocument;
      const blobs = params.blobs as Record<string, Uint8Array>;
      const includeBackground = Boolean(params.includeBackground);
      const pageIndices = params.pageIndices as number[] | undefined;
      const fontUrl = params.fontUrl as string | undefined;

      const pdfBytes = await buildVectorPdfBytes({
        note,
        blobs,
        includeBackground,
        pageIndices,
        loadUnicodeFont: () => loadUnicodeFont(fontUrl),
        onProgress: emitProgress,
      });
      self.postMessage({ id, ok: true, result: pdfBytes } satisfies ExportWorkerResponse, [
        pdfBytes.buffer,
      ]);
      return;
    }

    if (method === 'packArchive') {
      const manifest = params.manifest as Record<string, unknown>;
      const blobs = params.blobs as Record<string, Uint8Array>;
      const entries: ZipEntry[] = [{ path: 'manifest.json', data: manifestChunks(manifest) }];
      for (const [key, data] of Object.entries(blobs)) {
        entries.push({ path: `blobs/${key}`, data });
        delete blobs[key];
      }
      const archiveBytes = await streamZipFiles(entries, emitProgress);
      self.postMessage({ id, ok: true, result: archiveBytes } satisfies ExportWorkerResponse, [
        archiveBytes.buffer,
      ]);
      return;
    }

    if (method === 'unpackArchive') {
      const bytes = params.bytes as Uint8Array;
      emitProgress(35, 'Decompressing .quire archive…');
      let entries: Record<string, Uint8Array>;
      let salvaged = false;
      try {
        entries = unzipArchive(bytes);
      } catch (err) {
        if (!(err instanceof NoZipDirectoryError)) throw err;
        entries = salvageArchive(bytes);
        salvaged = true;
      }
      emitProgress(100, 'Archive unpacked');
      const manifestBytes = entries['manifest.json'];
      if (!manifestBytes) {
        throw new Error('Invalid .quire archive: missing manifest.json');
      }
      const manifest = JSON.parse(strFromU8(manifestBytes)) as {
        formatVersion?: number;
        kind?: 'quire-note' | 'quire-library-backup';
        note?: NoteDocument;
        notes?: NoteDocument[];
        folders?: Folder[];
        settings?: AppSettings;
      };
      const blobs: Record<string, Uint8Array> = {};
      const transfer: Transferable[] = [];
      for (const [path, data] of Object.entries(entries)) {
        if (path.startsWith('blobs/')) {
          const key = path.slice('blobs/'.length);
          blobs[key] = data;
          if (data.byteLength > 0) transfer.push(data.buffer);
        }
      }
      self.postMessage(
        { id, ok: true, result: { manifest, blobs, salvaged } } satisfies ExportWorkerResponse,
        transfer
      );
      return;
    }

    throw new Error(`Unknown ExportWorker method: ${method}`);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies ExportWorkerResponse);
  }
};
