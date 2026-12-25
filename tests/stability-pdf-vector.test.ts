import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFArray, PDFContentStream, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream, degrees } from 'pdf-lib';
import { buildVectorPdfBytes, readJpegOrientation } from '../src/engine/pdfVectorBuilder';
import { createNewNote, DEFAULT_SETTINGS } from '../src/engine/storage';
import { getPaperTemplateGeometry, getPaperTemplateSvgDataUri } from '../src/engine/paperTemplate';
import type { NoteDocument, PaperTheme, StrokePoint, VectorStroke } from '../src/types';

const PNG_1PX = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  ),
  (c) => c.charCodeAt(0)
);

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

  it('still exports when a source page has malformed annotations, and keeps blank source pages', async () => {
    const src = await PDFDocument.create();
    const malformed = src.addPage([200, 300]);
    malformed.drawText('one');
    malformed.node.set(PDFName.of('Annots'), src.context.obj({ Bad: true }));
    const blank = src.addPage([200, 300]);
    blank.node.delete(PDFName.of('Contents'));
    const note = pdfNote([1, 2]);
    note.strokesByPage = {
      p0: [stroke([pt(10, 10), pt(50, 50)])],
      p1: [stroke([pt(10, 10), pt(50, 50)])],
    };
    const out = await build(note, { src: await src.save() });
    expect(await pageContent(out, 0)).toMatch(/ c\n/);
    expect(await pageContent(out, 1)).toMatch(/ c\n/);
    expect(await pageContent(out, 1)).not.toContain('Tj');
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

  it('places ink in the displayed area of rotated and cropped source pages', async () => {
    const src = await PDFDocument.create();
    const rotated = src.addPage([200, 300]);
    rotated.drawText('r');
    rotated.setRotation(degrees(90));
    const cropped = src.addPage([400, 500]);
    cropped.drawText('c');
    cropped.setCropBox(50, 60, 200, 300);
    // Displayed sizes: 300x200 (turned) and 200x300 (cropped).
    const note = pdfNote([1, 2]);
    note.strokesByPage = {
      p0: [stroke([pt(10, 20)])],
      p1: [stroke([pt(10, 20)])],
    };
    const out = await build(note, { src: await src.save() });
    // 10 right / 20 down from the displayed top-left corner, in the page's own user space.
    const at = async (page: number) => {
      const content = await pageContent(out, page);
      const cms = [...content.matchAll(/^([-\d. ]+) cm$/gm)].map((m) => m[1].split(' ').map(Number));
      const [a, b, c, d, e, f] = cms[0];
      const h = page === 0 ? 200 : 300;
      expect(content).toContain(`9.1 ${h - 20} m`); // left edge of the r=0.9 dot
      return [a * 10 + c * (h - 20) + e, b * 10 + d * (h - 20) + f];
    };
    // Turned clockwise: the displayed top-left is the page's bottom-left.
    expect(await at(0)).toEqual([20, 10]);
    expect(await at(1)).toEqual([60, 340]);
  });

  it('does not hold the drawing operators of finished pages in memory until save', async () => {
    const note = createNewNote({ ...DEFAULT_SETTINGS, defaultTemplate: 'dotted' }, null, 'T');
    note.pages = [0, 1, 2].map((i) => ({ ...note.pages[0], pageId: `p${i}` }));
    note.strokesByPage = { p1: [stroke([pt(10, 10), pt(50, 50), pt(90, 10)])] };
    let liveStreams = -1;
    const save = vi.spyOn(PDFDocument.prototype, 'save').mockImplementationOnce(function (
      this: PDFDocument
    ) {
      liveStreams = this.context
        .enumerateIndirectObjects()
        .filter(([, o]) => o instanceof PDFContentStream).length;
      save.mockRestore();
      return this.save();
    });
    const out = await build(note);
    expect(liveStreams).toBe(0);
    expect(await pageContent(out, 1)).toMatch(/ c\n/);
  });

  it('embeds an image reused on several pages once and releases its decoded pixels', async () => {
    const note = createNewNote(DEFAULT_SETTINGS, null, 'T');
    note.pages = [0, 1, 2].map((i) => ({ ...note.pages[0], pageId: `p${i}` }));
    const image = {
      id: 'i',
      pageId: 'p',
      blobKey: 'img',
      x: 0,
      y: 0,
      width: 50,
      height: 50,
      rotation: 0,
      crop: { x: 0, y: 0, w: 1, h: 1 },
    };
    note.imagesByPage = { p0: [image], p1: [image], p2: [image] };
    const embedPng = vi.spyOn(PDFDocument.prototype, 'embedPng');
    const out = await build(note, { img: PNG_1PX });
    expect(embedPng).toHaveBeenCalledTimes(1);
    embedPng.mockRestore();
    for (const i of [0, 1, 2]) expect(await pageContent(out, i)).toMatch(/ Do\n/);
  });

  it('exports the rest of the note when it contains non-finite coordinates or sizes', async () => {
    const note = createNewNote(DEFAULT_SETTINGS, null, 'T');
    note.pages = [note.pages[0], { ...note.pages[0], pageId: 'bad', widthPt: NaN }];
    const bad = pt(NaN, 20);
    note.strokesByPage = {
      [note.pages[0].pageId]: [
        stroke([pt(10, 10), bad, pt(90, 10)]),
        stroke([bad]),
        stroke([pt(10, 10), pt(50, 50)], { width: undefined as unknown as number }),
        stroke([pt(10, 40), bad, pt(90, 40)], { tool: 'highlighter', color: '#facc15' }),
        stroke([bad, bad], { tool: 'highlighter', color: '#00ff00' }),
        stroke([pt(1, 1), pt(5, 5)], { color: undefined as unknown as string }),
      ],
    };
    note.textBoxesByPage = {
      bad: [
        {
          id: 't',
          pageId: 'bad',
          x: null as unknown as number,
          y: 10,
          width: 100,
          height: 20,
          plainText: 'hello',
          fontFamily: 'sans',
          fontSize: null as unknown as number,
          color: '#000',
          bold: false,
          italic: false,
          underline: false,
          listMode: 'none',
        },
      ],
    };
    const out = await build(note);
    const ink = await pageContent(out, 0);
    expect(ink).toMatch(/ c\n/);
    expect(ink).not.toContain('NaN');
    expect(await pageContent(out, 1)).toContain('Tj');
  });

  it('keeps the crop of photos larger than the iOS canvas limit and frees each canvas', async () => {
    const canvases: Array<{ width: number; height: number; drawnTo?: number[] }> = [];
    vi.stubGlobal('createImageBitmap', async () => ({ width: 8064, height: 6048, close() {} }));
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        drawnTo?: number[];
        constructor(
          public width: number,
          public height: number
        ) {
          if (width * height > 4096 * 4096) throw new Error('canvas too large');
          canvases.push(this);
        }
        getContext() {
          return { drawImage: (...a: unknown[]) => (this.drawnTo = a.slice(5) as number[]) };
        }
        async convertToBlob() {
          return { arrayBuffer: async () => PNG_1PX.slice().buffer };
        }
      }
    );
    try {
      const note = createNewNote(DEFAULT_SETTINGS, null, 'T');
      const pageId = note.pages[0].pageId;
      const crop = { x: 0, y: 0, w: 1, h: 0.9 };
      const box = { x: 0, y: 0, width: 50, height: 50, rotation: 0 };
      note.imagesByPage = { [pageId]: [{ id: 'i', pageId, blobKey: 'img', crop, ...box }] };
      await build(note, { img: PNG_1PX });
      expect(canvases).toHaveLength(1);
      expect(canvases[0].drawnTo).toEqual([0, 0, 4096, 2765]);
      expect(canvases[0].width).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('text the fonts cannot encode', () => {
    const textNote = (plainText: string): NoteDocument => {
      const note = createNewNote(DEFAULT_SETTINGS, null, 'T');
      const pageId = note.pages[0].pageId;
      note.textBoxesByPage = {
        [pageId]: [
          {
            id: 't',
            pageId,
            x: 40,
            y: 40,
            width: 212,
            height: 100,
            plainText,
            fontFamily: 'sans',
            fontSize: 20,
            color: '#000000',
            bold: false,
            italic: false,
            underline: false,
            listMode: 'none',
          },
        ],
      };
      return note;
    };
    const buildWithFont = (note: NoteDocument) =>
      buildVectorPdfBytes({
        note,
        blobs: {},
        includeBackground: true,
        unicodeFontBytes: new Uint8Array(readFileSync('public/fonts/DejaVuSans.ttf')),
      });

    afterEach(() => vi.unstubAllGlobals());

    it('rasterizes CJK lines on canvases iOS can allocate instead of printing empty boxes', async () => {
      const drawn: string[] = [];
      class FakeCanvas {
        constructor(
          public width: number,
          public height: number
        ) {
          if (width > 4096 || height > 4096) throw new Error('canvas too large');
        }
        getContext() {
          return {
            font: '',
            measureText(t: string) {
              return { width: Array.from(t).length * parseFloat(/([\d.]+)px/.exec(this.font)![1]) };
            },
            fillText: (t: string) => drawn.push(t),
          };
        }
        async convertToBlob() {
          return { arrayBuffer: async () => PNG_1PX.slice().buffer };
        }
      }
      vi.stubGlobal('OffscreenCanvas', FakeCanvas);
      const text = '漢字'.repeat(1000);
      const out = await buildWithFont(textNote(text));
      expect(drawn.join('')).toBe(text);
      expect(drawn[0]).toHaveLength(10); // 200pt wide box, 20pt glyphs
      expect(await pageContent(out, 0)).toMatch(/ Do\n/);
    });

    it('still exports when the text canvas fails', async () => {
      vi.stubGlobal(
        'OffscreenCanvas',
        class {
          getContext() {
            throw new Error('out of canvas memory');
          }
        }
      );
      const out = await buildWithFont(textNote('漢 ∑'));
      expect(await pageContent(out, 0)).toMatch(/ Tj\n/);
    });

    it('starts the next line below all rows of a wrapped line', async () => {
      const out = await buildWithFont(textNote('word '.repeat(12).trim() + '\nnext'));
      const ys = [...(await pageContent(out, 0)).matchAll(/1 0 0 1 46 ([\d.]+) Tm/g)].map((m) => +m[1]);
      expect(ys).toHaveLength(2);
      expect(ys[0] - ys[1]).toBeGreaterThan(20 * 1.35 * 1.5);
    });
  });
});

describe('paperTemplate stability', () => {
  it('terminates for infinite or absurd page sizes from a damaged archive', () => {
    for (const template of ['lined', 'grid', 'dotted'] as const) {
      const geom = getPaperTemplateGeometry(template, JSON.parse('1e999'), 1e12);
      const count =
        geom.kind === 'lined'
          ? geom.ruleYsPt.length
          : geom.kind === 'grid'
          ? geom.horizontalYsPt.length + geom.verticalXsPt.length
          : geom.kind === 'dotted'
          ? geom.xsPt.length + geom.ysPt.length
          : 0;
      expect(count).toBeGreaterThan(10);
      expect(count).toBeLessThan(2000);
    }
  });

  it('falls back to light paper for an unknown theme instead of throwing', async () => {
    const theme = 'sepia' as unknown as PaperTheme;
    expect(getPaperTemplateSvgDataUri('lined', theme)).toContain('data:image/svg+xml');
    const note = createNewNote(DEFAULT_SETTINGS, null, 'T');
    note.pages[0].source = { kind: 'template', template: 'lined', theme };
    expect((await build(note)).byteLength).toBeGreaterThan(500);
  });
});

describe('pdfVectorBuilder damaged input', () => {
  it('exports ink over a source page with a zero-area MediaBox', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([200, 300]);
    page.drawText('one');
    page.setMediaBox(0, 0, 0, 0);
    const note = pdfNote([1]);
    note.strokesByPage = { p0: [stroke([pt(1, 1), pt(50, 50)], { tool: 'highlighter' })] };

    const out = await build(note, { src: await src.save() });

    const [exported] = (await PDFDocument.load(out)).getPages();
    expect(exported.getWidth()).toBe(200);
  });

  it('exports the note when a stroke has no points array or holds a null point', async () => {
    const note = createNewNote(DEFAULT_SETTINGS, null, 'T');
    note.strokesByPage = {
      [note.pages[0].pageId]: [
        stroke(undefined as unknown as StrokePoint[]),
        stroke([null as unknown as StrokePoint, pt(1, 1), pt(9, 9)]),
      ],
    };

    const out = await build(note);

    expect((await PDFDocument.load(out)).getPageCount()).toBe(note.pages.length);
  });
});

describe('JPEG orientation', () => {
  /** SOI, a JFIF segment, then an Exif segment holding only the orientation tag. */
  const jpeg = (orientation: number, little: boolean): Uint8Array => {
    const u16 = (n: number) => (little ? [n & 255, n >> 8] : [n >> 8, n & 255]);
    const u32 = (n: number) => (little ? [...u16(n), 0, 0] : [0, 0, ...u16(n)]);
    const tiff = [
      ...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8), ...u16(1),
      ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0, ...u32(0),
    ];
    const exif = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
    return new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xe1, 0, exif.length + 2, ...exif, 0xff, 0xda, 0, 2,
    ]);
  };

  it('is read in both byte orders', () => {
    expect(readJpegOrientation(jpeg(6, true))).toBe(6);
    expect(readJpegOrientation(jpeg(8, false))).toBe(8);
  });

  it('defaults to upright for missing, invalid or truncated metadata', () => {
    expect(readJpegOrientation(new Uint8Array())).toBe(1);
    expect(readJpegOrientation(PNG_1PX)).toBe(1);
    expect(readJpegOrientation(jpeg(99, true))).toBe(1);
    const full = jpeg(6, true);
    for (let n = 0; n < full.length; n++) {
      expect([1, 6]).toContain(readJpegOrientation(full.subarray(0, n)));
    }
  });
});
