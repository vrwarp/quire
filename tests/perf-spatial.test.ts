import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BBox, NoteDocument, PageDescriptor, VectorStroke } from '../src/types';
import { decodeLatestWalFrame, decodePageQbin, encodePageQbin, encodeWalFrame } from '../src/engine/qbin';
import { PageSpatialIndex, STAGE_SPACING, computePageLayoutOffsets } from '../src/engine/spatialIndex';
import { mergeNoteVersions } from '../src/engine/syncEngine';

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeStroke(id: string, rand: () => number): VectorStroke {
  const minX = rand() * 600 - 20;
  const minY = rand() * 780 - 20;
  const maxX = minX + rand() * 120;
  const maxY = minY + rand() * 90;
  return {
    id,
    pageId: 'pg',
    tool: 'pen',
    color: '#000',
    width: 2,
    points: [],
    bbox: { minX, minY, maxX, maxY },
  };
}

describe('PageSpatialIndex incremental sync', () => {
  const queries = (rand: () => number): BBox[] =>
    Array.from({ length: 12 }, () => {
      const minX = rand() * 600;
      const minY = rand() * 780;
      return { minX, minY, maxX: minX + rand() * 200, maxY: minY + rand() * 200 };
    });

  it('returns the same strokes in the same order as a fresh index after any edit sequence', () => {
    const rand = rng(7);
    let nextId = 0;
    const fresh = () => makeStroke(`s${nextId++}`, rand);
    let strokes = Array.from({ length: 300 }, fresh);
    const index = new PageSpatialIndex(48);
    index.sync(strokes);

    for (let step = 0; step < 400; step++) {
      const before = strokes;
      const at = Math.floor(rand() * strokes.length);
      const op = step % 8;
      if (op === 0) strokes = [...strokes, fresh()];
      else if (op === 1) strokes = strokes.filter((_, i) => i !== at && i !== at + 9);
      else if (op === 2) strokes = strokes.flatMap((s, i) => (i === at ? [fresh(), fresh()] : [s]));
      // Same id, new geometry (lasso move)
      else if (op === 3) strokes = strokes.map((s, i) => (i % 40 === 3 ? makeStroke(s.id, rand) : s));
      else if (op === 4) strokes = [fresh(), fresh(), ...strokes.slice(1)];
      else if (op === 5) strokes = [...strokes.slice(at), ...strokes.slice(0, at)]; // reorder
      else if (op === 6) strokes = [...strokes.slice(0, -2), fresh(), fresh(), fresh(), fresh()];
      else {
        // Undo: go somewhere else, then back to the exact previous snapshot
        index.sync(strokes.filter((_, i) => i % 50 !== 0));
        strokes = before;
      }
      index.sync(strokes);

      const reference = new PageSpatialIndex(48);
      reference.sync(strokes);
      for (const box of queries(rand)) {
        expect(index.queryBBox(box).map((s) => s.id)).toEqual(
          reference.queryBBox(box).map((s) => s.id)
        );
      }
    }
  });

  it('touches only the changed strokes when an eraser drag removes them one by one', () => {
    const rand = rng(11);
    let bboxReads = 0;
    let strokes = Array.from({ length: 2000 }, (_, i) => {
      const stroke = makeStroke(`s${i}`, rand);
      const bbox = stroke.bbox;
      return Object.defineProperty(stroke, 'bbox', {
        get: () => {
          bboxReads++;
          return bbox;
        },
      });
    });
    const index = new PageSpatialIndex(48);
    index.sync(strokes);
    bboxReads = 0;
    for (let k = 0; k < 50; k++) {
      const victim = strokes[Math.floor(rand() * strokes.length)];
      strokes = strokes.filter((s) => s !== victim);
      index.sync(strokes);
    }
    expect(bboxReads).toBeLessThanOrEqual(100);
  });

  it('reports a duplicated stroke id once', () => {
    const rand = rng(3);
    const a = makeStroke('dup', rand);
    const b = { ...a };
    const index = new PageSpatialIndex(48);
    index.sync([a, b]);
    expect(index.queryBBox(a.bbox)).toEqual([a]);
    index.sync([a]);
    expect(index.queryBBox(a.bbox)).toEqual([a]);
  });
});

describe('decodeLatestWalFrame', () => {
  it('falls back to the newest frame whose checksum is valid', () => {
    const frames = ['a', 'b', 'c'].map((pageId) =>
      encodeWalFrame(encodePageQbin({ pageId, strokes: [], textBoxes: [], images: [] }))
    );
    const size = frames[0].length;
    const wal = new Uint8Array(size * 3);
    frames.forEach((f, i) => wal.set(f, i * size));

    expect(decodeLatestWalFrame(wal)!.pageId).toBe('c');
    wal[size * 2 + 20] ^= 0xff;
    expect(decodeLatestWalFrame(wal)!.pageId).toBe('b');
    wal[size + 20] ^= 0xff;
    expect(decodeLatestWalFrame(wal)!.pageId).toBe('a');
    wal[20] ^= 0xff;
    expect(decodeLatestWalFrame(wal)).toBeNull();
  });
});

describe('decodePageQbin', () => {
  const point = (x: number) => ({ x, y: 1, pressure: 1, altitude: 1, azimuth: 1, dtMs: 4 });
  const stroke = (id: string, count: number): VectorStroke => ({
    ...makeStroke(id, rng(1)),
    points: Array.from({ length: count }, (_, i) => point(i)),
  });
  const qbin = encodePageQbin({
    pageId: 'pg',
    strokes: [stroke('a', 3), stroke('empty', 0), stroke('b', 4)],
    textBoxes: [],
    images: [],
  });

  it('keeps every whole point of a snapshot cut off mid-stroke', () => {
    const xs = (bytes: Uint8Array) =>
      decodePageQbin(bytes).strokes.map((s) => s.points.map((p) => p.x));
    expect(xs(qbin)).toEqual([[0, 1, 2], [], [0, 1, 2, 3]]);
    expect(xs(qbin.subarray(0, qbin.length - 20))).toEqual([[0, 1, 2], [], [0, 1]]);
    expect(xs(qbin.subarray(0, qbin.length - 5 * 16))).toEqual([[0, 1], []]);
  });
});

describe('encodeWalFrame', () => {
  it('frames a fresh snapshot without copying it, byte-identical to the copying path', () => {
    const qbin = encodePageQbin({
      pageId: 'pg',
      strokes: [makeStroke('a', rng(1))],
      textBoxes: [],
      images: [],
    });
    const snapshot = qbin.slice();
    const frame = encodeWalFrame(qbin);
    expect(frame.buffer).toBe(qbin.buffer);
    expect(qbin).toEqual(snapshot);
    expect(frame).toEqual(encodeWalFrame(snapshot));
    expect(decodeLatestWalFrame(frame)!.strokes.map((s) => s.id)).toEqual(['a']);
  });
});

describe('mergeNoteVersions conflict detection', () => {
  const note = (deviceId: string, ts: number, pages: Record<string, string[]>) =>
    ({
      id: 'n',
      title: 'Note',
      updatedAt: ts,
      hlc: { ts, counter: 0, deviceId },
      pages: Object.keys(pages).map((pageId) => ({ pageId })),
      strokesByPage: Object.fromEntries(
        Object.entries(pages).map(([k, ids]) => [k, ids.map((id) => makeStroke(id, rng(1)))])
      ),
    }) as unknown as NoteDocument;

  it.each([
    ['unchanged', ['a', 'b'], ['a', 'b'], false],
    ['remote appended', ['a'], ['a', 'b'], false],
    ['local erased from the middle', ['a', 'c'], ['a', 'b', 'c'], false],
    ['reordered only', ['a', 'b'], ['b', 'a'], false],
    ['both appended', ['a', 'b'], ['a', 'c'], true],
    ['erased here, appended there', ['a', 'b', 'c'], ['a', 'c', 'd'], true],
  ])('%s', (_label, localIds, remoteIds, conflict) => {
    const local = note('A', 1, { p0: ['z'], p1: localIds });
    const remote = note('B', 2, { p0: ['z'], p1: remoteIds, onlyRemote: ['y'] });
    const { merged, conflictCopy } = mergeNoteVersions(local, remote);
    expect(conflictCopy !== null).toBe(conflict);
    expect(merged).toBe(conflict ? local : remote);
    // Even on the same device, a newer version never silently drops ink that only local has
    const sameDevice = { ...remote, hlc: { ...remote.hlc, deviceId: 'A' } };
    expect(mergeNoteVersions(local, sameDevice).conflictCopy !== null).toBe(conflict);
  });
});

describe('computePageLayoutOffsets', () => {
  it('reuses the previous result only while every input is unchanged', () => {
    const pages = [
      { widthPt: 100, heightPt: 200 },
      { widthPt: 300, heightPt: 400 },
    ] as PageDescriptor[];
    const first = computePageLayoutOffsets(pages, 1, 'vertical');
    expect(computePageLayoutOffsets(pages, 1, 'vertical')).toBe(first);
    expect([...first.starts]).toEqual([80, 304]);

    expect([...computePageLayoutOffsets(pages, 2, 'vertical').starts]).toEqual([80, 504]);
    expect([...computePageLayoutOffsets(pages, 2, 'horizontal').starts]).toEqual([36, 264]);
    expect([...computePageLayoutOffsets(pages, 2, 'horizontal', 0).starts]).toEqual([36, 236]);
    expect([...computePageLayoutOffsets(pages, 2, 'horizontal', 0, 0).starts]).toEqual([0, 200]);
    expect([...computePageLayoutOffsets([pages[1]], 2, 'horizontal', 0, 0).ends]).toEqual([600]);
  });

  it('uses the padding and gap the stylesheet lays pages out with', () => {
    const css = readFileSync('src/styles/index.css', 'utf8');
    const rule = (selector: string) => {
      const start = css.indexOf(`\n${selector} {`);
      expect(start).toBeGreaterThan(-1);
      return css.slice(start, css.indexOf('}', start));
    };
    const [top] = /padding: (.+);/.exec(rule('.stage-scroller'))![1].split(' ');
    const left = /padding: (.+);/.exec(rule('.stage-scroller.dir-horizontal'))![1].split(' ')[3];
    const gap = (dir: string) => /gap: (.+);/.exec(rule(`.stage-pages-track.dir-${dir}`))![1];
    expect([top, gap('vertical')]).toEqual([
      `${STAGE_SPACING.vertical.leadingPadPx}px`,
      `${STAGE_SPACING.vertical.gapPx}px`,
    ]);
    expect([left, gap('horizontal')]).toEqual([
      `${STAGE_SPACING.horizontal.leadingPadPx}px`,
      `${STAGE_SPACING.horizontal.gapPx}px`,
    ]);
  });
});
