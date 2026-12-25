import type {
  AppSettings,
  AudioSession,
  Folder,
  ImageItem,
  NoteDocument,
  PageDescriptor,
  PaperTheme,
  TextBoxItem,
  VectorStroke,
} from '../types';
import { renderDryHighlighterLayer, renderDryPenLayer, resolveStrokeColor } from './canvasRenderer';
import { drawPaperTemplateCanvas } from './paperTemplate';
import { createId, noteToSummary, quireStorage } from './storage';
import { pdfEngine } from './pdfEngine';
import { mergeNoteVersions, tickHLC } from './syncEngine';
import { computeBBox } from './inkMath';
import { logDiagnostic } from './diagnostics';
import type { ExportWorkerRequest, ExportWorkerResponse } from '../workers/export.worker';

export interface PdfExportOptions {
  includeBackground: boolean;
  pageIndices?: number[]; // 0-based; undefined = all pages
  onProgress?: (pct: number, label: string) => void;
}

export interface QuireImportSummary {
  kind: 'single-note' | 'full-library';
  importedNotes: NoteDocument[];
  conflictCopies: NoteDocument[];
  importedFolders: Folder[];
  restoredSettings?: AppSettings;
  /** The archive was cut off: attachments near its end may be missing. */
  truncated?: boolean;
}

let exportWorker: Worker | null = null;
let exportRpcId = 0;
const pendingExportRpc = new Map<
  number,
  {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    onProgress?: (pct: number, label: string) => void;
  }
>();

function getExportWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (!exportWorker) {
    const worker = new Worker(new URL('../workers/export.worker.ts', import.meta.url), {
      type: 'module',
      name: 'quire-export-worker',
    });
    exportWorker = worker;
    worker.onmessage = (ev: MessageEvent<ExportWorkerResponse>) => {
      const { id, ok, progress, result, error } = ev.data;
      const entry = pendingExportRpc.get(id);
      if (!entry) return;
      if (progress) {
        entry.onProgress?.(progress.pct, progress.label);
        return;
      }
      pendingExportRpc.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || 'ExportWorker error'));
    };
    const failWorker = (detail: string): void => {
      logDiagnostic('error', 'export.worker', 'ExportWorker runtime error', detail);
      if (exportWorker !== worker) return;
      // The failed worker will never answer: settle its callers and start fresh next time
      exportWorker = null;
      worker.terminate();
      const stranded = [...pendingExportRpc.values()];
      pendingExportRpc.clear();
      for (const entry of stranded) {
        entry.reject(new Error(`Export worker failed: ${detail || 'could not start'}`));
      }
    };
    worker.onerror = (ev) => failWorker(ev.message);
    worker.onmessageerror = () => failWorker('unreadable response');
  }
  return exportWorker;
}

function callExportWorker<T>(
  method: ExportWorkerRequest['method'],
  params: Record<string, unknown>,
  transfer: Transferable[] = [],
  onProgress?: (pct: number, label: string) => void
): Promise<T> {
  const worker = getExportWorker();
  if (!worker) {
    return Promise.reject(new Error('ExportWorker unavailable'));
  }
  const id = ++exportRpcId;
  return new Promise<T>((resolve, reject) => {
    pendingExportRpc.set(id, {
      resolve: (v) => resolve(v as T),
      reject,
      onProgress,
    });
    try {
      worker.postMessage({ id, method, params } satisfies ExportWorkerRequest, transfer);
    } catch (err) {
      pendingExportRpc.delete(id);
      reject(err as Error);
    }
  });
}

function getUnicodeFontUrl(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const base = import.meta.env.BASE_URL || '/';
  return new URL(`${base}fonts/DejaVuSans.ttf`, window.location.origin).href;
}

async function collectBlobsForNotes(
  notes: NoteDocument[],
  /** Receives the titles of notes with at least one attachment that could not be read. */
  incompleteTitles: string[]
): Promise<Record<string, Uint8Array>> {
  const usedBy = new Map<string, Set<NoteDocument>>();
  for (const note of notes) {
    const use = (key: string) => {
      const users = usedBy.get(key);
      if (users) users.add(note);
      else usedBy.set(key, new Set([note]));
    };
    for (const p of note.pages) {
      if (p.source.kind === 'pdf') use(p.source.blobKey);
    }
    for (const imgs of Object.values(note.imagesByPage)) {
      for (const img of imgs) use(img.blobKey);
    }
    for (const aud of note.audioSessions) use(aud.blobKey);
  }

  const { blobs, missing } = await loadBlobs(usedBy.keys());
  const incomplete = new Set<NoteDocument>();
  for (const key of missing) usedBy.get(key)?.forEach((n) => incomplete.add(n));
  incompleteTitles.push(...[...incomplete].map((n) => n.title));
  return blobs;
}

async function loadBlobs(
  blobKeys: Iterable<string>
): Promise<{ blobs: Record<string, Uint8Array>; missing: string[] }> {
  const blobs: Record<string, Uint8Array> = {};
  const missing: string[] = [];
  const details: string[] = [];
  for (const key of blobKeys) {
    try {
      const data = await quireStorage.loadBlob(key);
      if (data) {
        blobs[key] = data;
        continue;
      }
      details.push(key);
    } catch (err) {
      // One unreadable attachment must not stop everything else from being exported
      details.push(`${key} (${(err as Error)?.message ?? err})`);
    }
    missing.push(key);
  }
  if (missing.length > 0) {
    logDiagnostic('error', 'export', `${missing.length} attachment(s) could not be read`, details.join(', '));
  }
  return { blobs, missing };
}

function selectPages(note: NoteDocument, pageIndices?: number[]): NoteDocument['pages'] {
  return pageIndices && pageIndices.length > 0
    ? note.pages.filter((_, i) => pageIndices.includes(i))
    : note.pages;
}

/**
 * The note as the PDF builder needs it: `pages` stays whole so indices still match, but ink of
 * unselected pages and the audio timelines are not structured-cloned into the worker.
 */
function slimNoteForPdf(note: NoteDocument, pageIndices?: number[]): NoteDocument {
  const ids = selectPages(note, pageIndices).map((p) => p.pageId);
  const pick = <T,>(byPage: Record<string, T>): Record<string, T> =>
    Object.fromEntries(ids.filter((id) => id in byPage).map((id) => [id, byPage[id]]));
  return {
    ...note,
    audioSessions: [],
    strokesByPage: pick(note.strokesByPage),
    imagesByPage: pick(note.imagesByPage),
    textBoxesByPage: pick(note.textBoxesByPage),
  };
}

/** Only what the exported pages draw: no audio, no assets of pages outside the range. */
async function collectPdfExportBlobs(
  note: NoteDocument,
  pageIndices?: number[]
): Promise<Record<string, Uint8Array>> {
  const blobKeys = new Set<string>();
  for (const p of selectPages(note, pageIndices)) {
    if (p.source.kind === 'pdf') blobKeys.add(p.source.blobKey);
    for (const img of note.imagesByPage[p.pageId] ?? []) blobKeys.add(img.blobKey);
  }
  return (await loadBlobs(blobKeys)).blobs;
}

/**
 * `loadBlob` hands over a fresh copy per call, so its buffers can move to the worker as they are.
 * Copying first held every PDF and recording in memory twice, enough to crash the tab on iPad.
 */
function blobTransferList(blobs: Record<string, Uint8Array>): Transferable[] {
  const buffers = new Set<Transferable>();
  for (const v of Object.values(blobs)) {
    if (v.byteLength > 0) buffers.add(v.buffer);
  }
  return [...buffers];
}

let skippedBackupNotes: string[] = [];
let incompleteArchiveNotes: string[] = [];

/**
 * What the most recent `.quire` export had to leave out, phrased to follow "exported WITHOUT", or
 * null when the archive is complete.
 */
export function describeArchiveOmissions(): string | null {
  const list = (titles: string[]) =>
    titles.slice(0, 5).join(', ') + (titles.length > 5 ? ` and ${titles.length - 5} more` : '');
  const parts: string[] = [];
  if (skippedBackupNotes.length > 0) {
    parts.push(`${skippedBackupNotes.length} unreadable note(s): ${list(skippedBackupNotes)}`);
  }
  if (incompleteArchiveNotes.length > 0) {
    parts.push(`some PDFs, images or recordings in: ${list(incompleteArchiveNotes)}`);
  }
  return parts.length > 0 ? parts.join('; and ') : null;
}

/**
 * Loads every note for a backup. If the bulk read fails (e.g. one corrupt page file), falls back
 * to reading notes one by one so the healthy ones can still be saved off the device.
 */
async function loadNotesForBackup(): Promise<NoteDocument[]> {
  skippedBackupNotes = [];
  try {
    return await quireStorage.loadAllNotes();
  } catch (bulkErr) {
    const notes: NoteDocument[] = [];
    const skipped: string[] = [];
    for (const summary of await quireStorage.loadNoteSummaries()) {
      try {
        const note = await quireStorage.loadNote(summary.id);
        if (note) notes.push(note);
      } catch (err) {
        skipped.push(summary.title);
        logDiagnostic('error', 'backup', `Note ${summary.id} is unreadable and was left out of the backup`, err);
      }
    }
    if (notes.length === 0) throw bulkErr;
    skippedBackupNotes = skipped;
    return notes;
  }
}

/**
 * Exports a NoteDocument as a crisp Vector PDF (FR-SYN-03) inside ExportWorker.
 */
export async function exportNoteToVectorPdf(
  note: NoteDocument,
  options: PdfExportOptions = { includeBackground: true }
): Promise<Uint8Array> {
  options.onProgress?.(2, 'Loading page assets…');
  const blobs = await collectPdfExportBlobs(note, options.pageIndices);

  if (typeof Worker !== 'undefined') {
    return await callExportWorker<Uint8Array>(
      'exportVectorPdf',
      {
        note: slimNoteForPdf(note, options.pageIndices),
        blobs,
        includeBackground: options.includeBackground,
        pageIndices: options.pageIndices,
        fontUrl: getUnicodeFontUrl(),
      },
      blobTransferList(blobs),
      options.onProgress
    );
  }

  // pdf-lib + fontkit are over 1 MB and already live in ExportWorker: load them only without one.
  const { buildVectorPdfBytes } = await import('./pdfVectorBuilder');
  return await buildVectorPdfBytes({
    note,
    blobs,
    includeBackground: options.includeBackground,
    pageIndices: options.pageIndices,
    unicodeFontBytes: null,
    onProgress: options.onProgress,
  });
}

const MAX_PNG_PIXELS = 16_000_000;

/**
 * Exports a single page as a crisp 2x Retina PNG Blob (FR-SYN-03).
 */
export async function exportPageToPng(
  note: NoteDocument,
  pageIndex: number,
  includeBackground = true
): Promise<Blob> {
  const desc = note.pages[pageIndex];
  if (!desc) throw new Error('Invalid page index');
  // iOS silently draws nothing on canvases above 16.7 MP, so large pages (A0 posters, plans) use < 2x
  const scale = Math.min(2, Math.sqrt(MAX_PNG_PIXELS / (desc.widthPt * desc.heightPt)));
  const w = Math.round(desc.widthPt * scale);
  const h = Math.round(desc.heightPt * scale);

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');

  const paperTheme: PaperTheme = desc.source.kind === 'template' ? desc.source.theme : 'light';
  if (desc.source.kind === 'pdf') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    const tile = await pdfEngine.renderPageTile(
      desc.source.blobKey,
      desc.source.pdfPageNumber,
      // The renderer rounds to quarter steps: round down here so a capped page stays under the cap
      Math.floor(scale * 4) / 4,
      desc.source.rotation
    );
    if (tile) {
      ctx.drawImage(tile, 0, 0, w, h);
    } else if (await quireStorage.loadBlob(desc.source.blobKey).catch(() => null)) {
      // The PDF is there but its renderer failed: a blank page must not pass for a good export
      throw new Error('The PDF page could not be drawn. Please try again.');
    }
  } else if (includeBackground) {
    drawPaperTemplateCanvas(ctx, desc.source.template, paperTheme, desc.widthPt, desc.heightPt, scale, {
      fillBackground: true,
      drawRules: false,
    });
  }

  const images = note.imagesByPage[desc.pageId] ?? [];
  if (typeof createImageBitmap === 'function') {
    for (const img of images) {
      const bytes = await quireStorage.loadBlob(img.blobKey);
      if (!bytes) continue;
      try {
        const bmp = await createImageBitmap(new Blob([bytes as BlobPart]));
        const cropW = Math.max(0.1, img.crop.w);
        const cropH = Math.max(0.1, img.crop.h);
        const sx = img.crop.x * bmp.width;
        const sy = img.crop.y * bmp.height;
        const sw = Math.min(bmp.width - sx, cropW * bmp.width);
        const sh = Math.min(bmp.height - sy, cropH * bmp.height);
        ctx.save();
        ctx.scale(scale, scale);
        ctx.translate(img.x + img.width / 2, img.y + img.height / 2);
        if (img.rotation) {
          ctx.rotate((img.rotation * Math.PI) / 180);
        }
        ctx.drawImage(bmp, sx, sy, sw, sh, -img.width / 2, -img.height / 2, img.width, img.height);
        ctx.restore();
        bmp.close();
      } catch {
        // Ignore unsupported image decode
      }
    }
  }

  const strokes = note.strokesByPage[desc.pageId] ?? [];
  const hlCanvas = document.createElement('canvas');
  renderDryHighlighterLayer(hlCanvas, strokes, desc.widthPt, desc.heightPt, scale, paperTheme);
  if (hlCanvas.width > 1) {
    ctx.save();
    ctx.globalCompositeOperation = desc.source.kind === 'pdf' ? 'multiply' : 'source-over';
    ctx.drawImage(hlCanvas, 0, 0);
    ctx.restore();
  }
  // Safari caps total canvas memory and collects canvases late: free each backing store when done.
  hlCanvas.width = hlCanvas.height = 0;

  if (desc.source.kind === 'template' && includeBackground) {
    drawPaperTemplateCanvas(ctx, desc.source.template, paperTheme, desc.widthPt, desc.heightPt, scale, {
      fillBackground: false,
      drawRules: true,
    });
  }

  const penCanvas = document.createElement('canvas');
  renderDryPenLayer(penCanvas, strokes, desc.widthPt, desc.heightPt, scale, paperTheme);
  if (penCanvas.width > 1) {
    ctx.drawImage(penCanvas, 0, 0);
  }
  penCanvas.width = penCanvas.height = 0;

  const textBoxes = note.textBoxesByPage[desc.pageId] ?? [];
  if (textBoxes.length > 0) {
    ctx.save();
    ctx.scale(scale, scale);
    ctx.textBaseline = 'top';
    for (const box of textBoxes) {
      if (!box.plainText.trim()) continue;
      const family =
        box.fontFamily === 'serif'
          ? 'Georgia, serif'
          : box.fontFamily === 'mono'
          ? 'ui-monospace, Menlo, monospace'
          : '-apple-system, BlinkMacSystemFont, sans-serif';
      ctx.font = `${box.italic ? 'italic ' : ''}${box.bold ? '700 ' : '400 '}${box.fontSize}px ${family}`;
      ctx.fillStyle = resolveStrokeColor(box.color, paperTheme, 'pen');
      const lines = box.plainText.split('\n');
      const lineHeight = box.fontSize * 1.38;
      lines.forEach((line, lineIdx) => {
        const prefix =
          box.listMode === 'bullet'
            ? '• '
            : box.listMode === 'numbered'
            ? `${lineIdx + 1}. `
            : '';
        ctx.fillText(prefix + line, box.x + 6, box.y + 4 + lineIdx * lineHeight);
      });
    }
    ctx.restore();
  }

  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  canvas.width = canvas.height = 0;
  if (!png) throw new Error('PNG export failed');
  return png;
}

/**
 * Exports a single note as a lossless `.quire` archive via ExportWorker.
 */
export async function exportNoteToQuireBundle(
  note: NoteDocument,
  onProgress?: (pct: number, label: string) => void
): Promise<Uint8Array> {
  skippedBackupNotes = [];
  incompleteArchiveNotes = [];
  const blobs = await collectBlobsForNotes([note], incompleteArchiveNotes);
  const manifest = {
    formatVersion: 2,
    kind: 'quire-note',
    exportedAt: Date.now(),
    note,
  };

  if (typeof Worker !== 'undefined') {
    return await callExportWorker<Uint8Array>(
      'packArchive',
      { manifest, blobs },
      blobTransferList(blobs),
      onProgress
    );
  }

  const { zipSync, strToU8 } = await import('fflate');
  const files: Record<string, Uint8Array> = {
    'manifest.json': strToU8(JSON.stringify(manifest)),
  };
  for (const [k, v] of Object.entries(blobs)) files[`blobs/${k}`] = v;
  return zipSync(files, { level: 6 });
}

/**
 * Exports the entire local library (folders, notes, settings, deduplicated blobs)
 * as a single portable `.quire` backup archive.
 */
export async function exportFullLibraryBackup(
  onProgress?: (pct: number, label: string) => void
): Promise<Uint8Array> {
  onProgress?.(5, 'Reading library catalog…');
  const [notes, folders, settings] = await Promise.all([
    loadNotesForBackup(),
    // The notes matter most: broken folder or settings rows must not block the backup
    quireStorage.loadAllFolders().catch((err: unknown): Folder[] => {
      logDiagnostic('error', 'backup', 'Folders are unreadable and were left out of the backup', err);
      return [];
    }),
    quireStorage.loadSettings().catch((err: unknown): undefined => {
      logDiagnostic('error', 'backup', 'Settings are unreadable and were left out of the backup', err);
      return undefined;
    }),
  ]);
  incompleteArchiveNotes = [];
  const blobs = await collectBlobsForNotes(notes, incompleteArchiveNotes);
  const manifest = {
    formatVersion: 2,
    kind: 'quire-library-backup',
    exportedAt: Date.now(),
    notes,
    folders,
    settings,
  };

  if (typeof Worker !== 'undefined') {
    return await callExportWorker<Uint8Array>(
      'packArchive',
      { manifest, blobs },
      blobTransferList(blobs),
      onProgress
    );
  }

  const { zipSync, strToU8 } = await import('fflate');
  const files: Record<string, Uint8Array> = {
    'manifest.json': strToU8(JSON.stringify(manifest)),
  };
  for (const [k, v] of Object.entries(blobs)) files[`blobs/${k}`] = v;
  return zipSync(files, { level: 6 });
}

/**
 * Storage keys page ink by `pageId` alone (not by note), so two notes must never share one:
 * saving the second would overwrite the first note's ink. Gives every page `mustRename`
 * selects a fresh id and re-points its strokes, text boxes and images.
 */
function withFreshPageIds(note: NoteDocument, mustRename: (pageId: string) => boolean): NoteDocument {
  if (!note.pages.some((p) => mustRename(p.pageId))) return note;
  const strokesByPage = { ...note.strokesByPage };
  const textBoxesByPage = { ...note.textBoxesByPage };
  const imagesByPage = { ...note.imagesByPage };
  const pages = note.pages.map((p) => {
    if (!mustRename(p.pageId)) return p;
    const pageId = createId('pg');
    strokesByPage[pageId] = (note.strokesByPage[p.pageId] ?? []).map((s) => ({ ...s, pageId }));
    textBoxesByPage[pageId] = (note.textBoxesByPage[p.pageId] ?? []).map((b) => ({ ...b, pageId }));
    imagesByPage[pageId] = (note.imagesByPage[p.pageId] ?? []).map((i) => ({ ...i, pageId }));
    delete strokesByPage[p.pageId];
    delete textBoxesByPage[p.pageId];
    delete imagesByPage[p.pageId];
    return { ...p, pageId };
  });
  return { ...note, pages, strokesByPage, textBoxesByPage, imagesByPage };
}

/** True when `local` holds strokes, text or images that do not exist in `winner`. */
function hasContentMissingFrom(local: NoteDocument, winner: NoteDocument): boolean {
  const itemIds = (n: NoteDocument): string[] =>
    [n.strokesByPage, n.textBoxesByPage, n.imagesByPage].flatMap((byPage) =>
      Object.values(byPage as Record<string, Array<{ id: string }>>).flatMap((items) => items.map((i) => i.id))
    );
  const kept = new Set(itemIds(winner));
  return itemIds(local).some((id) => !kept.has(id));
}

type Loose = Record<string, unknown>;
const isObj = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v);
const objs = (v: unknown): Loose[] => (Array.isArray(v) ? v.filter(isObj) : []);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const num = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);
const oneOf = <T>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;

/**
 * Archives come from other devices, older versions and damaged files. A malformed note that
 * reaches the database breaks the library on every launch, so fill in or drop bad parts here.
 * Returns null when the entry is not recognizable as a note.
 */
function sanitizeImportedNote(raw: unknown): NoteDocument | null {
  if (!isObj(raw) || !isId(raw.id)) return null;
  const now = Date.now();
  const seenPages = new Set<string>();
  const pages: PageDescriptor[] = [];
  for (const p of objs(raw.pages)) {
    if (!isId(p.pageId) || seenPages.has(p.pageId)) continue;
    seenPages.add(p.pageId);
    const src: Loose = isObj(p.source) ? p.source : {};
    pages.push({
      ...(p as unknown as PageDescriptor),
      orderKey: str(p.orderKey, String(1000 + pages.length)),
      widthPt: num(p.widthPt, 0) > 0 ? (p.widthPt as number) : 612,
      heightPt: num(p.heightPt, 0) > 0 ? (p.heightPt as number) : 792,
      source:
        src.kind === 'pdf' && isId(src.blobKey)
          ? {
              kind: 'pdf',
              blobKey: src.blobKey,
              pdfPageNumber: Math.max(1, Math.round(num(src.pdfPageNumber, 1))),
              rotation: oneOf(src.rotation, [0, 90, 180, 270] as const, 0),
              fileName: str(src.fileName, 'Document.pdf'),
            }
          : {
              kind: 'template',
              template: oneOf(src.template, ['blank', 'lined', 'grid', 'dotted'] as const, 'blank'),
              theme: oneOf(src.theme, ['light', 'cream', 'dark'] as const, 'light'),
            },
    });
  }
  if (pages.length === 0) return null;

  const strokesByPage: NoteDocument['strokesByPage'] = {};
  const textBoxesByPage: NoteDocument['textBoxesByPage'] = {};
  const imagesByPage: NoteDocument['imagesByPage'] = {};
  const rawStrokes: Loose = isObj(raw.strokesByPage) ? raw.strokesByPage : {};
  const rawBoxes: Loose = isObj(raw.textBoxesByPage) ? raw.textBoxesByPage : {};
  const rawImages: Loose = isObj(raw.imagesByPage) ? raw.imagesByPage : {};
  for (const { pageId } of pages) {
    strokesByPage[pageId] = objs(rawStrokes[pageId]).flatMap((s) => {
      const points = (objs(s.points) as unknown as VectorStroke['points']).filter(
        (pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y)
      );
      if (!isId(s.id) || points.length === 0) return [];
      const b = s.bbox as Partial<VectorStroke['bbox']> | undefined;
      const bboxOk = [b?.minX, b?.minY, b?.maxX, b?.maxY].every((n) => Number.isFinite(n));
      return [
        {
          ...(s as unknown as VectorStroke),
          pageId,
          tool: oneOf(s.tool, ['pen', 'highlighter'] as const, 'pen'),
          color: str(s.color, '#1a1a1a'),
          width: num(s.width, 0) > 0 ? (s.width as number) : 2,
          points,
          bbox: bboxOk ? (b as VectorStroke['bbox']) : computeBBox(points),
        },
      ];
    });
    textBoxesByPage[pageId] = objs(rawBoxes[pageId])
      .filter((b) => isId(b.id) && typeof b.plainText === 'string')
      .map((b) => ({
        ...(b as unknown as TextBoxItem),
        pageId,
        x: num(b.x, 0),
        y: num(b.y, 0),
        width: num(b.width, 240),
        height: num(b.height, 40),
        fontSize: num(b.fontSize, 0) > 0 ? (b.fontSize as number) : 16,
        color: str(b.color, '#1a1a1a'),
      }));
    imagesByPage[pageId] = objs(rawImages[pageId])
      .filter((i) => isId(i.id) && isId(i.blobKey))
      .map((i) => {
        const crop: Loose = isObj(i.crop) ? i.crop : {};
        return {
          ...(i as unknown as ImageItem),
          pageId,
          x: num(i.x, 0),
          y: num(i.y, 0),
          width: num(i.width, 0) > 0 ? (i.width as number) : 200,
          height: num(i.height, 0) > 0 ? (i.height as number) : 200,
          rotation: num(i.rotation, 0),
          crop: { x: num(crop.x, 0), y: num(crop.y, 0), w: num(crop.w, 1), h: num(crop.h, 1) },
        };
      });
  }

  const hlc: Loose = isObj(raw.hlc) ? raw.hlc : {};
  const updatedAt = num(raw.updatedAt, now);
  return {
    ...(raw as unknown as NoteDocument),
    title: str(raw.title, 'Untitled'),
    folderId: isId(raw.folderId) ? raw.folderId : null,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [],
    isFavorite: Boolean(raw.isFavorite),
    scrollDirection: oneOf(raw.scrollDirection, ['vertical', 'horizontal'] as const, 'vertical'),
    createdAt: num(raw.createdAt, updatedAt),
    updatedAt,
    // Restart the 30-day trash retention: an old timestamp would purge the note right after import
    deletedAt: num(raw.deletedAt, 0) > 0 ? now : null,
    pages,
    strokesByPage,
    textBoxesByPage,
    imagesByPage,
    audioSessions: objs(raw.audioSessions)
      .filter((a) => isId(a.id) && isId(a.blobKey))
      .map((a) => ({
        ...(a as unknown as AudioSession),
        name: str(a.name, 'Recording'),
        createdAt: num(a.createdAt, updatedAt),
        durationMs: num(a.durationMs, 0),
        mimeType: str(a.mimeType, 'audio/mp4'),
        segments: objs(a.segments) as unknown as AudioSession['segments'],
      })),
    hlc: {
      ts: num(hlc.ts, updatedAt),
      counter: num(hlc.counter, 0),
      deviceId: str(hlc.deviceId, 'unknown'),
    },
  };
}

/**
 * Restores either a single-note `.quire` or Full-Library `.quire` archive with HLC
 * conflict-safe merging (never silently overwriting divergent local ink).
 */
export async function importQuireArchive(
  bytes: Uint8Array,
  onProgress?: (pct: number, label: string) => void
): Promise<QuireImportSummary> {
  let manifest: {
    formatVersion?: number;
    kind?: 'quire-note' | 'quire-library-backup';
    note?: NoteDocument;
    notes?: NoteDocument[];
    folders?: Folder[];
    settings?: AppSettings;
  };
  let blobs: Record<string, Uint8Array> = {};
  let truncated = false;

  if (typeof Worker !== 'undefined') {
    const copy = new Uint8Array(bytes);
    const unpacked = await callExportWorker<{
      manifest: typeof manifest;
      blobs: Record<string, Uint8Array>;
      salvaged: boolean;
    }>('unpackArchive', { bytes: copy }, [copy.buffer], onProgress);
    manifest = unpacked.manifest;
    blobs = unpacked.blobs;
    truncated = unpacked.salvaged;
    if (truncated) {
      logDiagnostic('error', 'import', 'The .quire archive is cut off: attachments near its end may be missing');
    }
  } else {
    const { unzipSync, strFromU8 } = await import('fflate');
    const entries = unzipSync(bytes);
    const manifestBytes = entries['manifest.json'];
    if (!manifestBytes) throw new Error('Invalid .quire archive: missing manifest.json');
    manifest = JSON.parse(strFromU8(manifestBytes)) as typeof manifest;
    for (const [path, data] of Object.entries(entries)) {
      if (path.startsWith('blobs/')) {
        blobs[path.slice('blobs/'.length)] = data;
      }
    }
  }

  // Validate everything before the first write so a bad archive never half-imports
  if (!isObj(manifest)) throw new Error('Invalid .quire archive: unreadable manifest.json');
  const isLibrary = manifest.kind === 'quire-library-backup';
  const rawNotes: unknown[] =
    isLibrary && Array.isArray(manifest.notes) ? manifest.notes : manifest.note ? [manifest.note] : [];
  const incomingNotes = rawNotes
    .map(sanitizeImportedNote)
    .filter((n): n is NoteDocument => n !== null);
  if (incomingNotes.length < rawNotes.length) {
    logDiagnostic(
      'error',
      'import',
      `Skipped ${rawNotes.length - incomingNotes.length} unreadable note(s) in .quire archive`
    );
  }
  const incomingFolders: Folder[] = objs(manifest.folders)
    .filter((f) => isId(f.id))
    .map((f) => ({
      id: f.id as string,
      name: str(f.name, 'Folder'),
      parentId: isId(f.parentId) ? f.parentId : null,
      color: str(f.color, '#c85a32'),
      createdAt: num(f.createdAt, Date.now()),
      deletedAt: num(f.deletedAt, 0) || null,
    }));
  if (incomingNotes.length === 0 && !(isLibrary && rawNotes.length === 0 && incomingFolders.length > 0)) {
    throw new Error('Invalid .quire archive: contains no notes');
  }

  // Read the catalog before writing blobs: loading it purges expired trash, and the blob GC that
  // follows would delete archive attachments no note references yet
  const pageOwner = new Map<string, string>();
  for (const summary of await quireStorage.loadNoteSummaries()) {
    for (const p of summary.pages) pageOwner.set(p.pageId, summary.id);
  }

  for (const [key, data] of Object.entries(blobs)) {
    if (!key) continue;
    // Blob keys are unique and blobs only ever grow (audio), so a local copy at least this
    // large is the same or newer: overwriting could cut a recording short (or fail while it runs)
    // An unreadable local copy is overwritten: that is the repair a restore is meant to do
    const local = await quireStorage.loadBlob(key).catch(() => null);
    if (local && local.byteLength > 0 && local.byteLength >= data.byteLength) continue;
    await quireStorage.saveBlob(key, data);
  }

  const importedFolders: Folder[] = [];
  if (incomingFolders.length > 0) {
    const existingFolders = await quireStorage.loadAllFolders();
    const existingIds = new Set(existingFolders.map((f) => f.id));
    for (const f of incomingFolders) {
      if (!existingIds.has(f.id)) {
        await quireStorage.saveFolder(f);
        importedFolders.push(f);
      }
    }
  }

  const importedNotes: NoteDocument[] = [];
  const conflictCopies: NoteDocument[] = [];
  for (const archived of incomingNotes) {
    const incoming = withFreshPageIds(
      archived,
      (pageId) => (pageOwner.get(pageId) ?? archived.id) !== archived.id
    );
    for (const p of incoming.pages) pageOwner.set(p.pageId, incoming.id);
    let existing: NoteDocument | null;
    try {
      existing = await quireStorage.loadNote(incoming.id);
    } catch (err) {
      // The local note is damaged, probably why this backup is being restored: bring the archived
      // version in next to it instead of failing the import or overwriting what is still there
      logDiagnostic('error', 'import', `Local note ${incoming.id} is unreadable; restoring a copy`, err);
      const copy = withFreshPageIds(
        { ...incoming, id: createId('note'), title: `${incoming.title} — Restored Copy` },
        () => true
      );
      await quireStorage.saveNote(copy);
      importedNotes.push(copy);
      continue;
    }
    if (!existing) {
      await quireStorage.saveNote(incoming);
      importedNotes.push(incoming);
    } else {
      const result = mergeNoteVersions(existing, incoming);
      let merged = result.merged;
      let divergent = result.conflictCopy;
      if (
        !divergent &&
        merged !== existing &&
        merged.hlc.deviceId !== existing.hlc.deviceId &&
        hasContentMissingFrom(existing, merged)
      ) {
        // Another device's newer version replaces ours. Ink or pages it lacks may have been added
        // here offline (indistinguishable from erased there), so keep the local version as a copy
        divergent = {
          ...existing,
          id: createId('note'),
          title: `${existing.title} — Conflict Copy [this device]`,
          hlc: tickHLC(existing.hlc),
        };
      }
      const conflictCopy = divergent && withFreshPageIds(divergent, () => true);
      if (conflictCopy) {
        await quireStorage.saveNote(conflictCopy);
        conflictCopies.push(conflictCopy);
      }
      if (merged !== existing) {
        await quireStorage.saveNote(merged);
        // saveNote only writes non-empty pages: clear ink the newer version erased
        for (const { pageId } of merged.pages) {
          const isEmpty = (n: NoteDocument): boolean =>
            !n.strokesByPage[pageId]?.length &&
            !n.textBoxesByPage[pageId]?.length &&
            !n.imagesByPage[pageId]?.length;
          if (isEmpty(merged) && !isEmpty(existing)) {
            await quireStorage.savePage(
              merged.id,
              { pageId, strokes: [], textBoxes: [], images: [] },
              true
            );
          }
        }
      }
      if (!isLibrary && merged.deletedAt && !incoming.deletedAt) {
        // Opening a single note's archive is a request to have it back, so take it out of the trash
        merged = { ...merged, deletedAt: null, updatedAt: Date.now(), hlc: tickHLC(merged.hlc) };
        await quireStorage.saveNoteMetadata(noteToSummary(merged));
      }
      // Otherwise the local version won and is already stored: writing this snapshot back
      // could overwrite an autosave that landed since it was loaded.
      importedNotes.push(merged);
    }
  }

  return {
    kind: isLibrary ? 'full-library' : 'single-note',
    importedNotes,
    conflictCopies,
    importedFolders,
    restoredSettings: manifest.settings,
    truncated,
  };
}

/**
 * Legacy helper alias returning the first imported note (kept for test compatibility).
 */
export async function importQuireBundle(bytes: Uint8Array): Promise<NoteDocument> {
  const res = await importQuireArchive(bytes);
  return res.importedNotes[0];
}

export function triggerFileDownload(data: Uint8Array | Blob, fileName: string, mimeType: string): void {
  const blob = data instanceof Blob ? data : new Blob([data as BlobPart], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // iOS asks "Do you want to download…?" first and only reads the URL once the user confirms
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Uses the native iPadOS / iOS / Android Share Sheet when supported (`navigator.share({ files })`),
 * falling back cleanly to a browser file download.
 */
export async function shareOrDownloadFile(
  data: Uint8Array | Blob,
  fileName: string,
  mimeType: string,
  preferShareSheet = false
): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const blob = data instanceof Blob ? data : new Blob([data as BlobPart], { type: mimeType });
  if (preferShareSheet && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      const file = new File([blob], fileName, { type: mimeType });
      if (!navigator.canShare || navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: fileName });
        return 'shared';
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        return 'cancelled';
      }
      // Fall through to download
    }
  }
  triggerFileDownload(blob, fileName, mimeType);
  return 'downloaded';
}

/**
 * Optional Chromium Local-Folder Auto-Backup via File System Access API (`showDirectoryPicker`).
 */
export function supportsLocalFolderPicker(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

export async function writeBytesToDirectoryHandle(
  dirHandle: FileSystemDirectoryHandle,
  fileName: string,
  bytes: Uint8Array
): Promise<void> {
  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(bytes as Uint8Array<ArrayBuffer>);
    await writable.close();
  } catch (err) {
    // Release the file lock and discard the partial swap file (disk full, permission revoked)
    await writable.abort().catch(() => {});
    throw err;
  }
}
