import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { buildVectorPdfBytes } from '../src/engine/pdfVectorBuilder';
import { createNewNote, DEFAULT_SETTINGS } from '../src/engine/storage';
import type { NoteDocument, StrokePoint, VectorStroke } from '../src/types';

const pt = (x: number, y: number): StrokePoint => ({
  x,
  y,
  pressure: 0.5,
  altitude: 1,
  azimuth: 0,
  dtMs: 0,
});

const stroke = (points: StrokePoint[], extra: Partial<VectorStroke> = {}): VectorStroke => ({
  id: 's',
  pageId: 'p',
  tool: 'pen',
  color: '#18181b',
  width: 2,
  points,
  bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
  ...extra,
});

function pdfNote(pageNumbers: number[], w = 200, h = 300): NoteDocument {
  const note = createNewNote(DEFAULT_SETTINGS, null, 'T');
  note.pages = pageNumbers.map((n, i) => ({
    pageId: `p${i}`,
    orderKey: String(i),
    widthPt: w,
    heightPt: h,
    source: { kind: 'pdf', blobKey: 'src', pdfPageNumber: n, rotation: 0, fileName: 'a.pdf' },
  }));
  return note;
}

const build = (note: NoteDocument, blobs: Record<string, Uint8Array> = {}) =>
  buildVectorPdfBytes({ note, blobs, includeBackground: true });

/** Decoded text of every content stream of one page. */
async function pageContent(bytes: Uint8Array, index: number): Promise<string> {
  const doc = await PDFDocument.load(bytes);
  const contents = doc.getPage(index).node.Contents();
  const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
  return refs
    .map((r) => {
      const s = doc.context.lookup(r as never) as unknown;
      return s instanceof PDFRawStream
        ? new TextDecoder('latin1').decode(decodePDFRawStream(s).decode())
        : '';
    })
    .join('\n');
}

describe('pdfVectorBuilder stability', () => {
  it('still exports the note when a source PDF is corrupt or a page number is out of range', async () => {
    const src = await PDFDocument.create();
    src.addPage([200, 300]).drawText('one');
    const good = await src.save();

    const corrupt = await build(pdfNote([1]), { src: new Uint8Array([1, 2, 3, 4]) });
    expect((await PDFDocument.load(corrupt)).getPageCount()).toBe(1);

    const outOfRange = await build(pdfNote([1, 0, 9]), { src: good });
    expect((await PDFDocument.load(outOfRange)).getPageCount()).toBe(3);
  });

  it('does not copy undecryptable streams from an encrypted source PDF', async () => {
    const src = await PDFDocument.create();
    src.addPage([200, 300]).drawText('SECRETMARK');
    src.context.trailerInfo.Encrypt = src.context.register(
      src.context.obj({ Filter: 'Standard', V: 1, R: 2 })
    );
    const out = await build(pdfNote([1]), { src: await src.save({ useObjectStreams: false }) });
    const content = await pageContent(out, 0);
    // Only our own notice is on the page: one text block, not the source's one plus ours.
    expect(content.match(/\bBT\b/g)).toHaveLength(1);
    expect(content).toContain('Tj');
    expect((await PDFDocument.load(out)).getPage(0).node.get(PDFName.of('Contents'))).toBeDefined();
  });

  it('embeds resources shared by many source pages once, without leaking ink between copies', async () => {
    const src = await PDFDocument.create();
    const shared = src.context.register(
      src.context.stream(crypto.getRandomValues(new Uint8Array(50_000)))
    );
    for (let i = 0; i < 12; i++) {
      const page = src.addPage([200, 300]);
      page.drawText(`page ${i}`);
      page.node.set(PDFName.of('Shared'), shared);
    }
    const note = pdfNote([...Array.from({ length: 12 }, (_, i) => i + 1), 1]);
    note.strokesByPage = { p12: [stroke([pt(10, 10), pt(50, 50), pt(90, 10)])] };
    const out = await build(note, { src: await src.save() });
    expect(out.byteLength).toBeLessThan(120_000);
    // Pages 0 and 12 are copies of the same source page; only the second one has ink.
    expect(await pageContent(out, 0)).not.toMatch(/ c\n/);
    expect(await pageContent(out, 12)).toMatch(/ c\n/);
  });
});
