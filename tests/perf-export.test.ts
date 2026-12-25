import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildVectorPdfBytes } from '../src/engine/pdfVectorBuilder';
import { createNewNote, DEFAULT_SETTINGS } from '../src/engine/storage';

type Reply = { ok: boolean; result?: unknown; error?: string; progress?: unknown };

async function callWorker(method: string, params: Record<string, unknown>): Promise<unknown> {
  const post = vi.fn<(msg: Reply, transfer?: Transferable[]) => void>();
  vi.stubGlobal('postMessage', post);
  const handler = self.onmessage as unknown as (ev: { data: unknown }) => Promise<void>;
  await handler({ data: { id: 1, method, params } });
  vi.unstubAllGlobals();
  const last = post.mock.calls[post.mock.calls.length - 1][0];
  if (!last.ok) throw new Error(last.error);
  return last.result;
}

describe('export performance paths', () => {
  beforeAll(async () => {
    await import('../src/workers/export.worker');
  });

  it('round-trips a .quire archive with stored media and a chunked manifest', async () => {
    const audio = new Uint8Array(4096).map((_, i) => (i * 31) & 255);
    audio.set([0x1a, 0x45, 0xdf, 0xa3]);
    const other = new Uint8Array(4096).fill(7);
    const manifest = {
      formatVersion: 2,
      kind: 'quire-library-backup',
      notes: [{ id: 'a', deletedAt: undefined, t: 'é "q"' }, { id: 'b', pts: [1.5, -2] }],
      folders: [],
      settings: { nested: { x: null } },
      skipped: undefined,
    };
    const zipped = (await callWorker('packArchive', {
      manifest,
      blobs: { audio_1: audio.slice(), other: other.slice() },
    })) as Uint8Array;

    expect(zipped.byteLength).toBeGreaterThan(4096); // audio stored
    expect(zipped.byteLength).toBeLessThan(4096 + 1500); // the rest deflated
    const files = unzipSync(zipped);
    expect(strFromU8(files['manifest.json'])).toBe(JSON.stringify(manifest));

    const back = (await callWorker('unpackArchive', { bytes: zipped })) as {
      manifest: unknown;
      blobs: Record<string, Uint8Array>;
    };
    expect(back.manifest).toEqual(JSON.parse(JSON.stringify(manifest)));
    expect([...back.blobs.audio_1]).toEqual([...audio]);
    expect([...back.blobs.other]).toEqual([...other]);
  });

  it('reads by central directory, salvages truncated archives and rejects unsafe paths', async () => {
    const manifest = { formatVersion: 2, kind: 'quire-note' };
    // Stored media containing a local-header signature must not be cut at it.
    const audio = new Uint8Array(2048).fill(9);
    audio.set([0x1a, 0x45, 0xdf, 0xa3]);
    audio.set([0x50, 0x4b, 0x03, 0x04], 1000);
    const zipped = (await callWorker('packArchive', {
      manifest,
      blobs: { audio_1: audio.slice() },
    })) as Uint8Array;
    type Unpacked = { blobs: Record<string, Uint8Array> };
    const back = (await callWorker('unpackArchive', { bytes: zipped })) as Unpacked;
    expect([...back.blobs.audio_1]).toEqual([...audio]);

    const plain = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      'blobs/a': new Uint8Array(64).fill(3),
    });
    const cut = plain.slice(0, plain.length - 30); // loses the central directory's tail
    const salvaged = (await callWorker('unpackArchive', { bytes: cut })) as Unpacked;
    expect([...salvaged.blobs.a]).toEqual(Array(64).fill(3));

    const evil = zipSync({ '../x': new Uint8Array(1) });
    await expect(callWorker('unpackArchive', { bytes: evil })).rejects.toThrow('Unsafe archive');
  });

  it('fetches the Unicode font only when a line needs it', async () => {
    const note = createNewNote(DEFAULT_SETTINGS, null, 'Text');
    const box = {
      id: 't',
      x: 10,
      y: 10,
      width: 200,
      height: 40,
      plainText: 'plain ascii',
      fontSize: 14,
      fontFamily: 'sans' as const,
      bold: false,
      italic: false,
      color: '#000000',
      listMode: 'none' as const,
    };
    note.textBoxesByPage = { [note.pages[0].pageId]: [box] };
    const loadUnicodeFont = vi.fn(async () => null);
    await buildVectorPdfBytes({ note, blobs: {}, includeBackground: true, loadUnicodeFont });
    expect(loadUnicodeFont).not.toHaveBeenCalled();

    note.textBoxesByPage[note.pages[0].pageId] = [{ ...box, plainText: '漢\n字' }];
    await buildVectorPdfBytes({ note, blobs: {}, includeBackground: true, loadUnicodeFont });
    expect(loadUnicodeFont).toHaveBeenCalledTimes(1);
  });

  it('copies shared source PDF resources once and keeps repeated pages independent', async () => {
    const src = await PDFDocument.create();
    const font = await src.embedFont(StandardFonts.Helvetica);
    const shared = src.context.register(src.context.stream(new Uint8Array(50_000).fill(65), {}));
    for (let i = 0; i < 6; i++) {
      const page = src.addPage([300 + i, 400]);
      page.drawText(`p${i}`, { font });
      page.node.set((await import('pdf-lib')).PDFName.of('Shared'), shared);
    }
    const note = createNewNote(DEFAULT_SETTINGS, null, 'PDF');
    note.pages = [1, 2, 3, 3, 6, 9].map((n, i) => ({
      ...note.pages[0],
      pageId: `p_${i}`,
      source: { kind: 'pdf' as const, blobKey: 'pdf_x', pdfPageNumber: n, rotation: 0 as const },
    }));
    const out = await buildVectorPdfBytes({
      note,
      blobs: { pdf_x: await src.save() },
      includeBackground: true,
    });
    expect(out.byteLength).toBeLessThan(100_000);
    const pages = (await PDFDocument.load(out)).getPages();
    expect(pages.map((p) => p.getWidth())).toEqual([300, 301, 302, 302, 305, note.pages[5].widthPt]);
  });
});
