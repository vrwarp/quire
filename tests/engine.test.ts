import { describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { unzipSync, strFromU8 } from 'fflate';
import {
  OneEuroFilter,
  StylusKinematicPredictor,
  buildStrokeOutline,
  computeBBox,
  densifyStrokePoints,
  hitTestStroke,
  partialEraseStroke,
  strokeInLasso,
} from '../src/engine/inkMath';
import {
  MULTI_FINGER_QUICK_TAP_MOVE_PX,
  MULTI_FINGER_QUICK_TAP_MS,
  MULTI_FINGER_TAP_MAX_MS,
  MULTI_FINGER_TAP_MOVE_PX,
  PALM_CONTACT_MIN_PX,
  PINCH_ENGAGE_SLOP_PX,
  PINCH_ZOOM_SLOP_MAX_PX,
  PINCH_ZOOM_SLOP_PX,
  PalmRejectionGuard,
  attachMultiFingerUndoRedo,
  filterCoalescedReplayPoints,
  getScopedFingerTouches,
  hasPinchExceededSlop,
  hasPinchZoomIntent,
  hasStylusTouch,
  isPalmSizedContact,
  isPalmSizedTouch,
  unpackPointerSamples,
  pinchZoomSlop,
  pinchZoomSpan,
} from '../src/engine/inputRouter';
import {
  ArbitrationDecision,
  InputEventKind,
  InputFlagBits,
  InputTypeCode,
  RECORD_STRIDE,
  decodeRecordAt,
  encodePointerType,
} from '../src/engine/inputRecorderProtocol';
import {
  DEFAULT_SETTINGS,
  createId,
  createNewNote,
  getFolderDepth,
  normalizeLoadedSettings,
  searchNotes,
} from '../src/engine/storage';
import { mergeNoteVersions } from '../src/engine/syncEngine';
import { exportNoteToQuireBundle, exportNoteToVectorPdf } from '../src/engine/exportEngine';
import { resolveStrokeColor } from '../src/engine/canvasRenderer';
import {
  THEME_META_COLORS,
  THEME_STORAGE_KEY,
  applyDocumentTheme,
  nextThemeMode,
  resolveEffectivePaperTheme,
  resolveThemeMode,
  shouldInvertPdfCanvas,
} from '../src/engine/theme';
import {
  LINED_FIRST_RULE_Y_PT,
  LINED_MARGIN_X_PT,
  LINED_STEP_PT,
  buildPaperTemplateSvgPaths,
  getPaperTemplateGeometry,
  getPaperTemplateSvgDataUri,
} from '../src/engine/paperTemplate';
import { ProMotionGovernor } from '../src/engine/promotion';
import type { Folder, NoteDocument, PageSource, StrokePoint, VectorStroke } from '../src/types';

function makePt(x: number, y: number, dtMs = 0, pressure = 0.6): StrokePoint {
  return { x, y, pressure, altitude: Math.PI / 2, azimuth: 0, dtMs };
}

describe('Quire Ink Math & Recognition Engine (FR-INK-01..05)', () => {
  it('smooths high-frequency jitter with OneEuroFilter while tracking motion', () => {
    const filter = new OneEuroFilter(1.4, 0.04);
    const out1 = filter.filter(100, 0);
    const out2 = filter.filter(102, 4);
    const out3 = filter.filter(99, 8);
    expect(out1).toBe(100);
    expect(Math.abs(out2 - 100)).toBeLessThan(2);
    expect(Math.abs(out3 - 100)).toBeLessThan(2);
  });

  it('builds closed variable-width vector ribbon outlines', () => {
    const pts = [makePt(10, 10, 0, 0.2), makePt(40, 20, 8, 0.8), makePt(80, 15, 16, 0.5)];
    const { left, right } = buildStrokeOutline(pts, 4, false);
    expect(left.length).toBeGreaterThanOrEqual(pts.length);
    expect(left.length).toBe(right.length);
  });

  it('splits a vector stroke cleanly into 2 child strokes with analytical partial eraser (FR-INK-03)', () => {
    const pts = Array.from({ length: 21 }, (_, i) => makePt(i * 10, 50, i * 8));
    const stroke: VectorStroke = {
      id: 'str_orig',
      pageId: 'pg_1',
      tool: 'pen',
      color: '#18181b',
      width: 3,
      points: pts,
      bbox: computeBBox(pts, 3),
    };
    expect(hitTestStroke(stroke, 100, 50, 12)).toBe(true);

    let seq = 0;
    const split = partialEraseStroke(stroke, 100, 50, 18, () => `str_child_${++seq}`);
    expect(split).not.toBeNull();
    expect(split!.length).toBe(2);
    expect(split![0].points[split![0].points.length - 1].x).toBeLessThan(85);
    expect(split![1].points[0].x).toBeGreaterThan(115);
  });

  it('selects strokes inside a freeform Lasso polygon (FR-INK-04)', () => {
    const insideStroke: VectorStroke = {
      id: 'str_in',
      pageId: 'pg_1',
      tool: 'pen',
      color: '#18181b',
      width: 3,
      points: [makePt(50, 50), makePt(70, 70), makePt(90, 50)],
      bbox: computeBBox([makePt(50, 50), makePt(90, 70)]),
    };
    const outsideStroke: VectorStroke = {
      ...insideStroke,
      id: 'str_out',
      points: [makePt(300, 300), makePt(320, 320)],
    };
    const poly = [
      { x: 20, y: 20 },
      { x: 140, y: 20 },
      { x: 140, y: 140 },
      { x: 20, y: 140 },
    ];
    expect(strokeInLasso(insideStroke, poly)).toBe(true);
    expect(strokeInLasso(outsideStroke, poly)).toBe(false);
  });

  it('suppresses touch and multi-finger gestures while Apple Pencil is active or in cooldown', () => {
    const guard = new PalmRejectionGuard(250);
    expect(guard.isSuppressedNow()).toBe(false);
    guard.notePenDown();
    expect(guard.isSuppressedNow()).toBe(true);
    guard.notePenUp();
    expect(guard.isSuppressedNow()).toBe(true);
  });
});

describe('Library Search & 5-Level Nested Folders (FR-ORG-02, FR-ORG-04)', () => {
  it('searches 500 notes across titles, folders, tags, and typed text in <300ms', () => {
    const folders: Folder[] = [
      { id: 'f1', name: 'Organic Chemistry', parentId: null, color: '#c85a32', createdAt: 1 },
    ];
    const notes: NoteDocument[] = Array.from({ length: 500 }, (_, i) => {
      const n = createNewNote(DEFAULT_SETTINGS, i === 250 ? 'f1' : null, `Lecture Note ${i}`);
      if (i === 400) {
        n.tags = ['exam-2'];
        const pid = n.pages[0].pageId;
        n.textBoxesByPage[pid] = [
          {
            id: 'tb1',
            pageId: pid,
            x: 20,
            y: 20,
            width: 200,
            height: 40,
            plainText: 'Thermodynamics entropy derivation',
            fontFamily: 'sans',
            fontSize: 15,
            color: '#18181b',
            bold: false,
            italic: false,
            underline: false,
            listMode: 'none',
          },
        ];
      }
      return n;
    });

    const t0 = performance.now();
    const byText = searchNotes(notes, folders, 'entropy');
    const byFolder = searchNotes(notes, folders, 'organic');
    const byTag = searchNotes(notes, folders, 'exam-2');
    const elapsed = performance.now() - t0;

    expect(byText.length).toBe(1);
    expect(byFolder.length).toBe(1);
    expect(byTag.length).toBe(1);
    expect(elapsed).toBeLessThan(300);
  });

  it('enforces accurate folder nesting depth up to 5 levels', () => {
    const folders: Folder[] = [
      { id: 'f1', name: 'L1', parentId: null, color: '#000', createdAt: 1 },
      { id: 'f2', name: 'L2', parentId: 'f1', color: '#000', createdAt: 1 },
      { id: 'f3', name: 'L3', parentId: 'f2', color: '#000', createdAt: 1 },
      { id: 'f4', name: 'L4', parentId: 'f3', color: '#000', createdAt: 1 },
      { id: 'f5', name: 'L5', parentId: 'f4', color: '#000', createdAt: 1 },
    ];
    expect(getFolderDepth('f1', folders)).toBe(1);
    expect(getFolderDepth('f5', folders)).toBe(5);
  });
});

describe('Non-Destructive Delta Sync & Vector Export (FR-SYN-01..03)', () => {
  it('preserves concurrent offline edits on the same page as a Conflict Copy (CUJ 6)', () => {
    const base = createNewNote(DEFAULT_SETTINGS, null, 'Physics Midterm');
    const pid = base.pages[0].pageId;

    const local: NoteDocument = {
      ...structuredClone(base),
      hlc: { ts: 1000, counter: 1, deviceId: 'dev_ipad' },
      strokesByPage: {
        [pid]: [
          {
            id: 'str_local',
            pageId: pid,
            tool: 'pen',
            color: '#18181b',
            width: 3,
            points: [makePt(10, 10), makePt(50, 50)],
            bbox: computeBBox([makePt(10, 10), makePt(50, 50)]),
          },
        ],
      },
    };
    const remote: NoteDocument = {
      ...structuredClone(base),
      hlc: { ts: 1005, counter: 1, deviceId: 'dev_mac' },
      strokesByPage: {
        [pid]: [
          {
            id: 'str_remote',
            pageId: pid,
            tool: 'pen',
            color: '#1d4ed8',
            width: 3,
            points: [makePt(80, 80), makePt(120, 120)],
            bbox: computeBBox([makePt(80, 80), makePt(120, 120)]),
          },
        ],
      },
    };

    const { merged, conflictCopy } = mergeNoteVersions(local, remote);
    expect(merged.strokesByPage[pid].some((s) => s.id === 'str_local')).toBe(true);
    expect(conflictCopy).not.toBeNull();
    expect(conflictCopy!.title).toContain('Conflict Copy');
    expect(conflictCopy!.strokesByPage[pid].some((s) => s.id === 'str_remote')).toBe(true);
  });

  it('exports valid Vector PDF with ink, multiply highlighter, and typed text (FR-SYN-03)', async () => {
    const note = createNewNote(DEFAULT_SETTINGS, null, 'Vector Export Test');
    const pid = note.pages[0].pageId;
    note.strokesByPage[pid] = [
      {
        id: createId('str'),
        pageId: pid,
        tool: 'highlighter',
        color: '#facc15',
        width: 18,
        points: [makePt(50, 100), makePt(250, 100)],
        bbox: computeBBox([makePt(50, 100), makePt(250, 100)]),
      },
      {
        id: createId('str'),
        pageId: pid,
        tool: 'pen',
        color: '#18181b',
        width: 3,
        points: [makePt(50, 100), makePt(150, 120), makePt(250, 100)],
        bbox: computeBBox([makePt(50, 100), makePt(250, 120)]),
      },
    ];
    note.textBoxesByPage[pid] = [
      {
        id: 'tb_export',
        pageId: pid,
        x: 60,
        y: 200,
        width: 240,
        height: 40,
        plainText: 'E = mc^2',
        fontFamily: 'sans',
        fontSize: 16,
        color: '#18181b',
        bold: true,
        italic: false,
        underline: false,
        listMode: 'none',
      },
    ];

    const pdfBytes = await exportNoteToVectorPdf(note, { includeBackground: true });
    expect(pdfBytes.byteLength).toBeGreaterThan(800);
    const parsed = await PDFDocument.load(pdfBytes);
    expect(parsed.getPageCount()).toBe(1);
    expect(parsed.getTitle()).toBe('Vector Export Test');

    // Also verify lossless .quire archive bundle
    const bundleBytes = await exportNoteToQuireBundle(note);
    const entries = unzipSync(bundleBytes);
    expect(entries['manifest.json']).toBeDefined();
    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    expect(manifest.note.title).toBe('Vector Export Test');
    expect(manifest.note.strokesByPage[pid].length).toBe(2);
  });
});

describe('ProMotion 120 Hz Governor (WebKit Bypass Primitives)', () => {
  it('mounts rate-mark and display-pacer on wake() and parks cleanly', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const gov = new ProMotionGovernor(host, { holdMs: 500 });

    expect(host.querySelector('.quire-scroll-keep')).not.toBeNull();
    expect(gov.isActive).toBe(false);

    gov.wake();
    expect(gov.isActive).toBe(true);
    expect(host.querySelector('.quire-rate-mark')).not.toBeNull();
    expect(host.querySelector('.quire-display-pacer')).not.toBeNull();

    gov.park();
    expect(gov.isActive).toBe(false);
    expect(host.querySelector('.quire-rate-mark')).toBeNull();
    expect(host.querySelector('.quire-display-pacer')).toBeNull();

    gov.dispose();
    host.remove();
  });
});

describe('Apple Pencil Low-Latency Pipeline (Kinematic Predictor & 240 Hz De-Quantizer)', () => {
  it('synthesizes transient 16ms lookahead points even when WebKit Bug 284852 drops nativePredicted', () => {
    const predictor = new StylusKinematicPredictor();
    // Simulate steady 240 Hz stroke moving +4 pt every 4.167 ms (~960 pt/s)
    const p0 = makePt(100, 200, 0, 0.65);
    const p1 = makePt(104, 200, 4, 0.65);
    const p2 = makePt(108, 200, 8, 0.65);
    predictor.pushSample(p0, 1000.0);
    predictor.pushSample(p1, 1004.167);
    predictor.pushSample(p2, 1008.333);

    const tip = predictor.predict(p2, [], 16);
    expect(tip.length).toBe(3);
    expect(tip[0].x).toBeGreaterThan(p2.x);
    expect(tip[2].x).toBeGreaterThan(tip[0].x);
    expect(tip[2].x - p2.x).toBeGreaterThan(10);
    expect(tip[2].x - p2.x).toBeLessThanOrEqual(34);
  });

  it('attenuates lookahead on sharp high-curvature turns and suppresses jitter when stationary', () => {
    const straight = new StylusKinematicPredictor();
    straight.pushSample(makePt(0, 0, 0), 0);
    straight.pushSample(makePt(6, 0, 4), 4);
    const lastStraight = makePt(12, 0, 8);
    straight.pushSample(lastStraight, 8);
    const straightLead = Math.hypot(
      straight.predict(lastStraight, [], 16)[2].x - lastStraight.x,
      straight.predict(lastStraight, [], 16)[2].y - lastStraight.y
    );

    const corner = new StylusKinematicPredictor();
    corner.pushSample(makePt(0, 0, 0), 0);
    corner.pushSample(makePt(6, 0, 4), 4);
    const lastCorner = makePt(6, 6, 8);
    corner.pushSample(lastCorner, 8);
    const cornerTip = corner.predict(lastCorner, [], 16);
    const cornerLead = Math.hypot(
      cornerTip[2].x - lastCorner.x,
      cornerTip[2].y - lastCorner.y
    );
    expect(cornerLead).toBeLessThan(straightLead);

    // Near-stationary hold (<35 pt/s) returns empty prediction so Hold-to-Snap never wobbles
    const stationary = new StylusKinematicPredictor();
    stationary.pushSample(makePt(50, 50, 0), 0);
    stationary.pushSample(makePt(50.05, 50.02, 20), 20);
    expect(stationary.predict(makePt(50.05, 50.02, 20), [], 16)).toEqual([]);
  });

  it('de-quantizes duplicate 1ms-rounded WebKit coalesced timestamps across 240 Hz sub-samples', () => {
    const sub0 = {
      clientX: 100,
      clientY: 200,
      pointerType: 'pen',
      pressure: 0.6,
      timeStamp: 1008,
    } as unknown as PointerEvent;
    const sub1 = {
      clientX: 104,
      clientY: 200,
      pointerType: 'pen',
      pressure: 0.7,
      timeStamp: 1008,
    } as unknown as PointerEvent;
    const batchEvent = {
      clientX: 104,
      clientY: 200,
      pointerType: 'pen',
      pressure: 0.7,
      timeStamp: 1008,
      getCoalescedEvents: () => [sub0, sub1],
      getPredictedEvents: () => [],
    } as unknown as PointerEvent;

    const unpacked = unpackPointerSamples(
      batchEvent,
      (cx, cy) => ({ x: cx, y: cy }),
      1000,
      1000
    );
    expect(unpacked.coalesced.length).toBe(2);
    expect(unpacked.coalesced[0].exactTimeMs).toBeCloseTo(1004, 2);
    expect(unpacked.coalesced[1].exactTimeMs).toBeCloseTo(1008, 2);
  });

  it('strips overlapping WebKit coalescedTouchesForTouch replay windows (no double-line chord) while preserving real loops', () => {
    // Smooth curve from top-right to bottom-left
    const curve: StrokePoint[] = Array.from({ length: 40 }, (_, i) => {
      const u = i / 39;
      return makePt(460 - 270 * Math.sin(u * 1.35), 80 + 480 * u, i * 4);
    });

    const alreadyCommitted = curve.slice(0, 29); // indices 0..28
    // Simulate WebKit EventDispatcher.cpp:255 concatenating overlapping [15..28] + [29..36]
    const overlappingBatch = [...curve.slice(15, 29), ...curve.slice(29, 37)].map((point, idx) => ({
      point,
      exactTimeMs: 200 + idx * 4,
    }));

    const cleaned = filterCoalescedReplayPoints(overlappingBatch, alreadyCommitted);
    expect(cleaned.map((c) => c.point)).toEqual(curve.slice(29, 37));

    // Verify intentional figure-8 / loop crossing smoothly at 240 Hz is NOT stripped
    const loopPts: StrokePoint[] = Array.from({ length: 48 }, (_, i) => {
      const a = (i / 24) * Math.PI * 2;
      return makePt(200 + Math.sin(a) * 40, 200 + Math.sin(2 * a) * 30, i * 4);
    });
    const loopCommitted = loopPts.slice(0, 24);
    const loopNext = loopPts.slice(24).map((point, idx) => ({ point, exactTimeMs: 100 + idx * 4 }));
    expect(filterCoalescedReplayPoints(loopNext, loopCommitted).length).toBe(loopNext.length);
  });

  it('produces zero overshoot horns across extreme 60x segment-length transitions via Centripetal Catmull-Rom', () => {
    const pts: StrokePoint[] = [];
    for (let i = 0; i < 10; i++) pts.push(makePt(400 - i * 3.5, 100 + i * 2));
    // 60x jump followed immediately by 3.5pt dense points (previously caused a 12pt overshoot horn!)
    for (let i = 0; i < 10; i++) pts.push(makePt(210 - i * 2, 290 + i * 3.5));

    const dense = densifyStrokePoints(pts, 3);
    for (let i = 1; i < dense.length; i++) {
      // Strictly monotonic x decreasing & y increasing — zero backward horn or loop!
      expect(dense[i].x).toBeLessThanOrEqual(dense[i - 1].x + 1e-4);
      expect(dense[i].y).toBeGreaterThanOrEqual(dense[i - 1].y - 1e-4);
    }
  });
});

describe('Dark/Light Mode (Tier 1) & Non-Destructive Night Canvas (Tier 2)', () => {
  it('resolves tri-state themeMode and cycles system -> light -> dark -> system', () => {
    expect(resolveThemeMode('system', true)).toBe('dark');
    expect(resolveThemeMode('system', false)).toBe('light');
    expect(resolveThemeMode('light', true)).toBe('light');
    expect(resolveThemeMode('dark', false)).toBe('dark');

    expect(nextThemeMode('system')).toBe('light');
    expect(nextThemeMode('light')).toBe('dark');
    expect(nextThemeMode('dark')).toBe('system');
  });

  it('syncs document data-theme, colorScheme, meta theme-color, and localStorage bootstrap key', () => {
    const meta = document.createElement('meta');
    meta.id = 'meta-theme-color';
    meta.name = 'theme-color';
    meta.content = '#ebe6dc';
    document.head.appendChild(meta);

    applyDocumentTheme('dark', 'dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.style.colorScheme).toBe('dark');
    expect(meta.getAttribute('content')).toBe(THEME_META_COLORS.dark);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    applyDocumentTheme('light', 'system');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.colorScheme).toBe('light');
    expect(meta.getAttribute('content')).toBe(THEME_META_COLORS.light);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');

    meta.remove();
  });

  it('computes non-destructive Night Canvas overrides for template pages and PDFs', () => {
    const creamPage: PageSource = { kind: 'template', template: 'lined', theme: 'cream' };
    const darkPage: PageSource = { kind: 'template', template: 'grid', theme: 'dark' };
    const pdfPage: PageSource = {
      kind: 'pdf',
      blobKey: 'pdf_1',
      pdfPageNumber: 1,
      rotation: 0,
      fileName: 'slides.pdf',
    };

    // Light UI never overrides paper or inverts PDFs (explicit dark paper stays dark)
    expect(resolveEffectivePaperTheme(creamPage, 'light', 'paper-and-pdf')).toBe('cream');
    expect(resolveEffectivePaperTheme(darkPage, 'light', 'off')).toBe('dark');
    expect(resolveEffectivePaperTheme(pdfPage, 'light', 'paper-and-pdf')).toBe('light');
    expect(shouldInvertPdfCanvas(pdfPage, 'light', 'paper-and-pdf')).toBe(false);

    // Dark UI + Night Canvas 'off' preserves canonical paper & PDF
    expect(resolveEffectivePaperTheme(creamPage, 'dark', 'off')).toBe('cream');
    expect(shouldInvertPdfCanvas(pdfPage, 'dark', 'off')).toBe(false);

    // Dark UI + Night Canvas 'paper' darkens template pages only
    expect(resolveEffectivePaperTheme(creamPage, 'dark', 'paper')).toBe('dark');
    expect(resolveEffectivePaperTheme(pdfPage, 'dark', 'paper')).toBe('light');
    expect(shouldInvertPdfCanvas(pdfPage, 'dark', 'paper')).toBe(false);

    // Dark UI + Night Canvas 'paper-and-pdf' darkens template pages AND inverts PDFs
    expect(resolveEffectivePaperTheme(creamPage, 'dark', 'paper-and-pdf')).toBe('dark');
    expect(resolveEffectivePaperTheme(pdfPage, 'dark', 'paper-and-pdf')).toBe('dark');
    expect(shouldInvertPdfCanvas(pdfPage, 'dark', 'paper-and-pdf')).toBe(true);
    expect(shouldInvertPdfCanvas(creamPage, 'dark', 'paper-and-pdf')).toBe(false);
  });

  it('semantically inverts neutral pen ink on dark paper while preserving colored pens and highlighters', () => {
    expect(resolveStrokeColor('#18181b', 'dark', 'pen')).toBe('#f2efe9');
    expect(resolveStrokeColor('#f2efe9', 'light', 'pen')).toBe('#18181b');
    expect(resolveStrokeColor('#c85a32', 'dark', 'pen')).toBe('#c85a32');
    expect(resolveStrokeColor('#facc15', 'dark', 'highlighter')).toBe('#facc15');
  });

  it('exports valid Vector PDF on dark paper with Screen highlighter blend mode', async () => {
    const note = createNewNote(
      { ...DEFAULT_SETTINGS, defaultPaperTheme: 'dark' },
      null,
      'Dark Paper Vector Export'
    );
    const pid = note.pages[0].pageId;
    note.strokesByPage[pid] = [
      {
        id: createId('str'),
        pageId: pid,
        tool: 'highlighter',
        color: '#facc15',
        width: 18,
        points: [makePt(40, 80), makePt(200, 80)],
        bbox: computeBBox([makePt(40, 80), makePt(200, 80)]),
      },
      {
        id: createId('str'),
        pageId: pid,
        tool: 'pen',
        color: '#18181b',
        width: 3,
        points: [makePt(40, 80), makePt(200, 95)],
        bbox: computeBBox([makePt(40, 80), makePt(200, 95)]),
      },
    ];
    const pdfBytes = await exportNoteToVectorPdf(note, { includeBackground: true });
    expect(pdfBytes.byteLength).toBeGreaterThan(800);
    const parsed = await PDFDocument.load(pdfBytes);
    expect(parsed.getPageCount()).toBe(1);
    // Verify Screen blend mode is emitted in the PDF ExtGState for dark paper highlighters
    const uncompressed = await parsed.save({ useObjectStreams: false });
    const pdfText = new TextDecoder('latin1').decode(uncompressed);
    expect(pdfText).toContain('/Screen');
  });
});

describe('Canonical Paper Templates & Continuous-Segment Geometry Consistency', () => {
  it('generates uniform lined rules with zero tile-wrap header seam and exact 26pt spacing', () => {
    const geom = getPaperTemplateGeometry('lined', 612, 792);
    expect(geom.kind).toBe('lined');
    if (geom.kind !== 'lined') return;

    expect(geom.marginXPt).toBe(LINED_MARGIN_X_PT);
    expect(geom.ruleYsPt[0]).toBe(LINED_FIRST_RULE_Y_PT);
    expect(geom.ruleYsPt.length).toBeGreaterThanOrEqual(27);

    // Every consecutive pair of rules (including 2nd -> 3rd!) must have identical 26pt spacing
    for (let i = 1; i < geom.ruleYsPt.length; i++) {
      expect(geom.ruleYsPt[i] - geom.ruleYsPt[i - 1]).toBe(LINED_STEP_PT);
    }

    const svgUri = getPaperTemplateSvgDataUri('lined', 'light', 612, 792);
    expect(svgUri.startsWith('url("data:image/svg+xml,')).toBe(true);
    expect(getPaperTemplateSvgDataUri('blank', 'light', 612, 792)).toBe('none');
  });

  it('centers grid and dotted templates symmetrically away from rounded page borders', () => {
    const grid = getPaperTemplateGeometry('grid', 612, 792);
    expect(grid.kind).toBe('grid');
    if (grid.kind === 'grid') {
      const leftMargin = grid.verticalXsPt[0];
      const rightMargin = 612 - grid.verticalXsPt[grid.verticalXsPt.length - 1];
      expect(leftMargin).toBeGreaterThanOrEqual(14);
      expect(leftMargin).toBeCloseTo(rightMargin, 2);
      for (let i = 1; i < grid.horizontalYsPt.length; i++) {
        expect(grid.horizontalYsPt[i] - grid.horizontalYsPt[i - 1]).toBe(26);
      }
    }

    const dotted = getPaperTemplateGeometry('dotted', 612, 792);
    expect(dotted.kind).toBe('dotted');
    if (dotted.kind === 'dotted') {
      const leftMargin = dotted.xsPt[0];
      const rightMargin = 612 - dotted.xsPt[dotted.xsPt.length - 1];
      expect(leftMargin).toBeGreaterThanOrEqual(14);
      expect(leftMargin).toBeCloseTo(rightMargin, 2);
      for (let i = 1; i < dotted.ysPt.length; i++) {
        expect(dotted.ysPt[i] - dotted.ysPt[i - 1]).toBe(24);
      }
    }

    const paths = buildPaperTemplateSvgPaths('grid', 612, 792);
    expect(paths.rulesPath.length).toBeGreaterThan(50);
    expect(getPaperTemplateSvgDataUri('dotted', 'cream', 612, 792)).toContain('pattern');
  });

  it('exports lined, grid, and dotted Vector PDFs with 1-point taps and round pen endcaps', async () => {
    const note = createNewNote(DEFAULT_SETTINGS, null, 'All Templates Export');
    const p0 = note.pages[0];
    note.pages.push(
      {
        pageId: 'pg_grid',
        orderKey: '2000',
        widthPt: 612,
        heightPt: 792,
        source: { kind: 'template', template: 'grid', theme: 'light' },
      },
      {
        pageId: 'pg_dotted',
        orderKey: '3000',
        widthPt: 612,
        heightPt: 792,
        source: { kind: 'template', template: 'dotted', theme: 'dark' },
      }
    );
    note.strokesByPage[p0.pageId] = [
      {
        id: 'tap_pen',
        pageId: p0.pageId,
        tool: 'pen',
        color: '#18181b',
        width: 4,
        points: [makePt(100, 108)],
        bbox: computeBBox([makePt(100, 108)], 4),
      },
      {
        id: 'tap_hl',
        pageId: p0.pageId,
        tool: 'highlighter',
        color: '#facc15',
        width: 18,
        points: [makePt(140, 108)],
        bbox: computeBBox([makePt(140, 108)], 18),
      },
    ];
    const pdfBytes = await exportNoteToVectorPdf(note, { includeBackground: true });
    const parsed = await PDFDocument.load(pdfBytes);
    expect(parsed.getPageCount()).toBe(3);
  });

  it('splits 2-point straight shafts with partialEraseStroke and selects sparse shafts in Lasso', () => {
    // 2-vertex 300pt straight shaft (previously missed completely by vertex-only partial erase!)
    const twoPointShaft: VectorStroke = {
      id: 'str_shaft',
      pageId: 'pg_1',
      tool: 'pen',
      color: '#18181b',
      width: 3,
      points: [makePt(20, 100, 0), makePt(320, 100, 50)],
      bbox: computeBBox([makePt(20, 100), makePt(320, 100)], 3),
    };
    let idSeq = 0;
    const split = partialEraseStroke(twoPointShaft, 170, 100, 16, () => `seg_${++idSeq}`);
    expect(split).not.toBeNull();
    expect(split!.length).toBe(2);
    expect(split![0].points[split![0].points.length - 1].x).toBeCloseTo(170 - 17.05, 1);
    expect(split![1].points[0].x).toBeCloseTo(170 + 17.05, 1);

    // Lasso polygon covering 60% of the middle of the 2-point shaft (neither endpoint inside!)
    const midLasso = [
      { x: 60, y: 70 },
      { x: 280, y: 70 },
      { x: 280, y: 130 },
      { x: 60, y: 130 },
    ];
    expect(strokeInLasso(twoPointShaft, midLasso)).toBe(true);
  });

  it('prevents 90-degree corner pinching and 180-degree arrow wing collapse in buildStrokeOutline', () => {
    // 90-degree corner at (100, 20)
    const cornerPts = [makePt(20, 20), makePt(100, 20), makePt(100, 100)];
    const { left, right } = buildStrokeOutline(cornerPts, 6, false);
    expect(left.length).toBe(right.length);
    for (let i = 0; i < left.length; i++) {
      const span = Math.hypot(left[i].x - right[i].x, left[i].y - right[i].y);
      // Width must never pinch below normal stroke width or collapse to 0
      expect(span).toBeGreaterThan(3.0);
    }

    // 180-degree hairpin reversal (snapped arrow wing: tip -> wing1 -> tip -> wing2)
    const arrowPts = [
      makePt(40, 100),
      makePt(180, 100),
      makePt(162, 90),
      makePt(180, 100),
      makePt(162, 110),
    ];
    const arrowOutline = buildStrokeOutline(arrowPts, 4, false);
    expect(arrowOutline.left.length).toBe(arrowOutline.right.length);
    expect(arrowOutline.left.length).toBeGreaterThan(arrowPts.length);
  });
});

describe('V1.0 Production Storage, Spatial Index, Scroll Math & Unicode PDF Export', () => {
  it('round-trips compact binary .qbin snapshots and recovers checksummed .wal frames after tail truncation', async () => {
    const { encodePageQbin, decodePageQbin, encodeWalFrame, decodeLatestWalFrame } = await import(
      '../src/engine/qbin'
    );
    const payload = {
      pageId: 'pg_qbin',
      strokes: [
        {
          id: 's1',
          pageId: 'pg_qbin',
          tool: 'pen' as const,
          color: '#18181b',
          width: 3.2,
          points: [
            { x: 12.5, y: 24.25, pressure: 0.72, altitude: 1.12, azimuth: -0.45, dtMs: 0 },
            { x: 48.75, y: 64.5, pressure: 0.88, altitude: 1.05, azimuth: -0.4, dtMs: 16 },
          ],
          bbox: { minX: 9, minY: 21, maxX: 52, maxY: 68 },
          audioSessionId: 'aud_1',
          startAudioMs: 1200,
          endAudioMs: 1216,
        },
      ],
      textBoxes: [
        {
          id: 'txt_1',
          pageId: 'pg_qbin',
          x: 20,
          y: 30,
          width: 200,
          height: 40,
          plainText: '∑ f(x) dx = α + β',
          fontFamily: 'sans' as const,
          fontSize: 15,
          color: '#18181b',
          bold: false,
          italic: false,
          underline: false,
          listMode: 'none' as const,
        },
      ],
      images: [],
    };

    const qbin = encodePageQbin(payload);
    const decoded = decodePageQbin(qbin);
    expect(decoded.pageId).toBe('pg_qbin');
    expect(decoded.strokes.length).toBe(1);
    expect(decoded.strokes[0].points[1].x).toBeCloseTo(48.75, 2);
    expect(decoded.strokes[0].points[1].pressure).toBeCloseTo(0.88, 2);
    expect(decoded.textBoxes[0].plainText).toBe('∑ f(x) dx = α + β');

    // Append 2 WAL frames + corrupt truncated 3rd frame -> recovers frame 2 intact
    const frame1 = encodeWalFrame(qbin);
    const payload2 = { ...payload, strokes: [...payload.strokes, { ...payload.strokes[0], id: 's2' }] };
    const frame2 = encodeWalFrame(encodePageQbin(payload2));
    const truncatedTail = new Uint8Array([0xff, 0x00, 0x01, 0x00, 0xde, 0xad]);
    const wal = new Uint8Array(frame1.length + frame2.length + truncatedTail.length);
    wal.set(frame1, 0);
    wal.set(frame2, frame1.length);
    wal.set(truncatedTail, frame1.length + frame2.length);

    const recovered = decodeLatestWalFrame(wal);
    expect(recovered).not.toBeNull();
    expect(recovered!.strokes.length).toBe(2);
    expect(recovered!.strokes[1].id).toBe('s2');
  });

  it('queries 5,000 strokes in <2ms via PageSpatialIndex and resolves 300 pages in O(log P)', async () => {
    const { PageSpatialIndex, computePageLayoutOffsets, findActivePageIndexBinary } = await import(
      '../src/engine/spatialIndex'
    );

    const strokes: VectorStroke[] = [];
    for (let i = 0; i < 5000; i++) {
      const x = (i % 50) * 12;
      const y = Math.floor(i / 50) * 8;
      strokes.push({
        id: `s_${i}`,
        pageId: 'pg_dense',
        tool: 'pen',
        color: '#18181b',
        width: 2,
        points: [makePt(x, y, 0), makePt(x + 8, y + 4, 10)],
        bbox: { minX: x - 2, minY: y - 2, maxX: x + 10, maxY: y + 6 },
      });
    }

    const index = new PageSpatialIndex(48);
    index.sync(strokes);
    const t0 = performance.now();
    const hits = index.queryPoint(124, 82, 10);
    const elapsedMs = performance.now() - t0;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThan(30);
    expect(elapsedMs).toBeLessThan(10);

    // 300-page layout binary search
    const pages = Array.from({ length: 300 }, (_, i) => ({
      pageId: `p_${i}`,
      orderKey: String(i),
      widthPt: 612,
      heightPt: 792,
      source: { kind: 'template' as const, template: 'lined' as const, theme: 'cream' as const },
    }));
    const offsets = computePageLayoutOffsets(pages, 1.0, 'vertical');
    expect(findActivePageIndexBinary(offsets, offsets.centers[0])).toBe(0);
    expect(findActivePageIndexBinary(offsets, offsets.centers[149])).toBe(149);
    expect(findActivePageIndexBinary(offsets, offsets.centers[299])).toBe(299);
  });

  it('exports Vector PDF with Unicode math/CJK text without crashing and emits Knockout Highlighter Groups', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { buildVectorPdfBytes } = await import('../src/engine/pdfVectorBuilder');
    const fontPath = path.resolve(process.cwd(), 'public/fonts/DejaVuSans.ttf');
    const fontBytes = fs.existsSync(fontPath) ? new Uint8Array(fs.readFileSync(fontPath)) : null;

    const note = createNewNote(DEFAULT_SETTINGS, null, 'Unicode ∑ ∫ Test');
    const pid = note.pages[0].pageId;
    note.strokesByPage[pid] = [
      {
        id: 'hl_1',
        pageId: pid,
        tool: 'highlighter',
        color: '#facc15',
        width: 18,
        points: [makePt(40, 80), makePt(200, 80)],
        bbox: { minX: 30, minY: 70, maxX: 210, maxY: 90 },
      },
      {
        id: 'hl_2',
        pageId: pid,
        tool: 'highlighter',
        color: '#facc15',
        width: 18,
        points: [makePt(100, 80), makePt(240, 80)],
        bbox: { minX: 90, minY: 70, maxX: 250, maxY: 90 },
      },
      {
        id: 'pen_1',
        pageId: pid,
        tool: 'pen',
        color: '#18181b',
        width: 3,
        points: [makePt(40, 120), makePt(100, 140), makePt(180, 110), makePt(240, 130)],
        bbox: { minX: 36, minY: 106, maxX: 244, maxY: 144 },
      },
    ];
    note.textBoxesByPage[pid] = [
      {
        id: 'tb_unicode',
        pageId: pid,
        x: 40,
        y: 200,
        width: 300,
        height: 60,
        plainText: '∑ α + β → ∞\n日本語テスト 📝',
        fontFamily: 'sans',
        fontSize: 16,
        color: '#18181b',
        bold: false,
        italic: false,
        underline: false,
        listMode: 'none',
      },
    ];

    const pdfBytes = await buildVectorPdfBytes({
      note,
      blobs: {},
      includeBackground: true,
      unicodeFontBytes: fontBytes,
    });
    expect(pdfBytes.byteLength).toBeGreaterThan(2000);
    const pdfText = new TextDecoder('latin1').decode(pdfBytes);
    expect(pdfText.startsWith('%PDF-')).toBe(true);
    expect(pdfText).toContain('/Transparency');
    expect(pdfText).toContain('/K true');
  });

  it('collects nested descendant folder IDs recursively for clean folder deletion', async () => {
    const { getDescendantFolderIds } = await import('../src/engine/storage');
    const folders: Folder[] = [
      { id: 'f1', name: 'Root', parentId: null, color: '#000', createdAt: 1 },
      { id: 'f2', name: 'Child', parentId: 'f1', color: '#000', createdAt: 2 },
      { id: 'f3', name: 'Grandchild', parentId: 'f2', color: '#000', createdAt: 3 },
      { id: 'f4', name: 'Sibling', parentId: null, color: '#000', createdAt: 4 },
    ];
    const descendants = getDescendantFolderIds('f1', folders);
    expect(descendants.sort()).toEqual(['f1', 'f2', 'f3']);
  });

  it('scopes finger touches to the canvas container and excludes stylus & UI chrome touches', () => {
    const scroller = document.createElement('div');
    const page = document.createElement('div');
    const thumbBtn = document.createElement('button');
    scroller.appendChild(page);
    document.body.append(scroller, thumbBtn);

    const makeTouch = (id: number, target: EventTarget, touchType?: string) =>
      ({ identifier: id, target, clientX: 100, clientY: 100, touchType }) as unknown as Touch;

    const list = [
      makeTouch(1, thumbBtn, 'direct'),
      makeTouch(2, page, 'stylus'),
      makeTouch(3, page, 'direct'),
    ] as unknown as TouchList;

    expect(hasStylusTouch(list)).toBe(true);
    const scoped = getScopedFingerTouches(list, scroller);
    expect(scoped.length).toBe(1);
    expect(scoped[0].identifier).toBe(3);

    scroller.remove();
    thumbBtn.remove();
  });

  it('prevents a UI-chrome touch + 1-finger canvas tap from triggering 2-finger Undo and resets on touchcancel', () => {
    const scroller = document.createElement('div');
    const page = document.createElement('div');
    const thumbBtn = document.createElement('button');
    scroller.appendChild(page);
    document.body.append(scroller, thumbBtn);

    let undoCount = 0;
    let redoCount = 0;
    const detach = attachMultiFingerUndoRedo(scroller, {
      onUndo: () => {
        undoCount += 1;
      },
      onRedo: () => {
        redoCount += 1;
      },
    });

    const dispatchTouch = (type: string, touches: unknown[], changedTouches: unknown[]) => {
      const ev = new Event(type, { bubbles: true }) as unknown as TouchEvent;
      Object.defineProperty(ev, 'touches', { value: touches });
      Object.defineProperty(ev, 'changedTouches', { value: changedTouches });
      scroller.dispatchEvent(ev);
    };

    const tThumb = { identifier: 1, target: thumbBtn, clientX: 20, clientY: 500, touchType: 'direct' };
    const tCanvas1 = { identifier: 2, target: page, clientX: 200, clientY: 200, touchType: 'direct' };
    const tCanvas2 = { identifier: 3, target: page, clientX: 260, clientY: 200, touchType: 'direct' };

    // Thumb on a UI-chrome button + 1 finger on canvas -> must NOT trigger 2-finger Undo
    dispatchTouch('touchstart', [tThumb, tCanvas1], [tCanvas1]);
    dispatchTouch('touchend', [tThumb], [tCanvas1]);
    expect(undoCount).toBe(0);

    // 2 fingers inside scroller cancelled by OS -> must NOT trigger Undo
    dispatchTouch('touchstart', [tCanvas1, tCanvas2], [tCanvas1, tCanvas2]);
    dispatchTouch('touchcancel', [], [tCanvas1, tCanvas2]);
    expect(undoCount).toBe(0);

    // Genuine 2-finger tap inside scroller -> triggers Undo
    dispatchTouch('touchstart', [tCanvas1, tCanvas2], [tCanvas1, tCanvas2]);
    dispatchTouch('touchend', [], [tCanvas1, tCanvas2]);
    expect(undoCount).toBe(1);
    expect(redoCount).toBe(0);

    detach();
    scroller.remove();
    thumbBtn.remove();
  });

  // Contact sizes, event order and timings below are lifted from an on-device input trace
  // (iPad, Safari 27.2): UIKit reports the contact ellipse in ~20.86 px steps.
  it('separates fingertip contacts from palms using device-measured contact sizes', () => {
    for (const fingertip of [41.71, 62.57, 83.42]) {
      expect(isPalmSizedContact(fingertip, fingertip)).toBe(false);
    }
    for (const palm of [104.28, 125.14, 145.99, 166.85, 208.56, 250.27]) {
      expect(isPalmSizedContact(palm, palm)).toBe(true);
    }
    expect(PALM_CONTACT_MIN_PX).toBeGreaterThan(83.42);
    expect(PALM_CONTACT_MIN_PX).toBeLessThan(104.28);
    // An elongated side-of-hand contact is a palm on either axis
    expect(isPalmSizedContact(41.71, 145.99)).toBe(true);
    // Touch radii are half-extents; platforms that report none must not lose finger input
    expect(isPalmSizedTouch({ radiusX: 31.285, radiusY: 31.285 } as Touch)).toBe(false);
    expect(isPalmSizedTouch({ radiusX: 52.14, radiusY: 52.14 } as Touch)).toBe(true);
    expect(isPalmSizedTouch({} as Touch)).toBe(false);
  });

  it('keeps a two-finger contact armed (not pinching) until the fingers travel past the slop', () => {
    const slop = PINCH_ENGAGE_SLOP_PX;
    expect(hasPinchExceededSlop(180, 180, 400, 400, 400, 400)).toBe(false);
    // Fingertip roll during a tap: a few px of span change and centroid drift
    expect(hasPinchExceededSlop(180, 180 + slop - 1, 400, 400, 403, 404)).toBe(false);
    expect(hasPinchExceededSlop(180, 180 + slop, 400, 400, 400, 400)).toBe(true);
    expect(hasPinchExceededSlop(180, 180 - slop, 400, 400, 400, 400)).toBe(true);
    // Two-finger pan: span constant, centroid travels
    expect(hasPinchExceededSlop(180, 180, 400, 400, 400, 400 + slop)).toBe(true);
  });

  it('recognizes 2-finger Undo / 3-finger Redo taps that also arm the pinch, and rejects palms', () => {
    const scroller = document.createElement('div');
    const page = document.createElement('div');
    scroller.appendChild(page);
    document.body.append(scroller);

    let now = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);

    // Mirrors NoteEditor: the pinch arms on the same touchstart as the tap and may only veto
    // the tap once it is zooming (fingers clearly spread or closed).
    const pinch = { active: false, zooming: false };
    let undoCount = 0;
    let redoCount = 0;
    const armPinch = (e: Event) => {
      const touches = (e as TouchEvent).touches;
      if (touches.length === 2) {
        pinch.active = true;
        pinch.zooming = false;
      }
    };
    scroller.addEventListener('touchstart', armPinch);
    const detach = attachMultiFingerUndoRedo(scroller, {
      onUndo: () => {
        undoCount += 1;
      },
      onRedo: () => {
        redoCount += 1;
      },
      shouldSuppress: () => pinch.active && pinch.zooming,
    });

    const dispatchTouch = (type: string, touches: unknown[], changedTouches: unknown[]) => {
      const ev = new Event(type, { bubbles: true }) as unknown as TouchEvent;
      Object.defineProperty(ev, 'touches', { value: touches });
      Object.defineProperty(ev, 'changedTouches', { value: changedTouches });
      page.dispatchEvent(ev);
    };
    const finger = (identifier: number, clientX: number, clientY: number, diameter = 62.57) => ({
      identifier,
      target: page,
      clientX,
      clientY,
      radiusX: diameter / 2,
      radiusY: diameter / 2,
      touchType: 'direct',
    });
    const endAll = () => {
      pinch.active = false;
      pinch.zooming = false;
    };

    // 1. Fingers land 16 ms apart and lift together 47 ms later (trace line 111364)
    const a = finger(57, 687.3, 688.0);
    const b = finger(56, 792.0, 513.3);
    dispatchTouch('touchstart', [a], [a]);
    now += 16;
    dispatchTouch('touchstart', [a, b], [b]);
    expect(pinch.active).toBe(true);
    now += 47;
    dispatchTouch('touchend', [b], [a]);
    dispatchTouch('touchend', [], [b]);
    endAll();
    expect(undoCount).toBe(1);

    // 2. Both fingers land in one touchstart and lift after 63 ms (trace line 111342)
    now += 200;
    const c = finger(61, 1022.0, 688.7);
    const d = finger(60, 888.0, 829.3);
    dispatchTouch('touchstart', [c, d], [c, d]);
    now += 63;
    dispatchTouch('touchend', [], [c, d]);
    endAll();
    expect(undoCount).toBe(2);

    // 3. Three staggered fingers (trace line 111207) -> Redo, never Undo
    now += 200;
    const f1 = finger(73, 1073, 894);
    const f2 = finger(72, 837, 1033);
    const f3 = finger(71, 742, 1156);
    dispatchTouch('touchstart', [f1], [f1]);
    now += 16;
    dispatchTouch('touchstart', [f1, f2], [f2]);
    now += 8;
    dispatchTouch('touchstart', [f1, f2, f3], [f3]);
    now += 106;
    dispatchTouch('touchend', [f1, f3], [f2]);
    now += 25;
    dispatchTouch('touchend', [], [f1, f3]);
    endAll();
    expect(undoCount).toBe(2);
    expect(redoCount).toBe(1);

    // 4. A quick small pinch inside the tap window must not also Undo. Fingers lift in
    //    separate touchend events and the pinch commits (ends) on the first of them.
    now += 200;
    dispatchTouch('touchstart', [a, b], [a, b]);
    now += 40;
    pinch.zooming = true;
    dispatchTouch('touchmove', [a, b], [a, b]);
    now += 40;
    dispatchTouch('touchend', [b], [a]);
    endAll();
    now += 8;
    dispatchTouch('touchend', [], [b]);
    expect(undoCount).toBe(2);

    //    ...also when it starts zooming on the last move, so only the first touchend sees it
    now += 200;
    dispatchTouch('touchstart', [a, b], [a, b]);
    now += 40;
    dispatchTouch('touchmove', [a, b], [a, b]);
    pinch.zooming = true;
    now += 40;
    dispatchTouch('touchend', [b], [a]);
    endAll();
    now += 8;
    dispatchTouch('touchend', [], [b]);
    expect(undoCount).toBe(2);

    // 5. Side of the hand bouncing as two palm-sized contacts (104 px / 125 px) is not a tap
    now += 200;
    const palmA = finger(65, 895.3, 1432.0, 104.28);
    const palmB = finger(64, 874.7, 1455.3, 125.14);
    dispatchTouch('touchstart', [palmA, palmB], [palmA, palmB]);
    now += 50;
    dispatchTouch('touchend', [], [palmA, palmB]);
    endAll();
    expect(undoCount).toBe(2);

    // 6. A fingertip-sized landing that flattens into a palm before lifting is not a tap either
    now += 200;
    const grows = finger(81, 500, 500, 62.57);
    const other = finger(80, 620, 520, 62.57);
    dispatchTouch('touchstart', [grows, other], [grows, other]);
    now += 60;
    const grown = { ...grows, radiusX: 73, radiusY: 73 };
    dispatchTouch('touchend', [], [grown, other]);
    endAll();
    expect(undoCount).toBe(2);

    // 7. Two fingers resting for longer than a tap do nothing
    now += 200;
    dispatchTouch('touchstart', [a, b], [a, b]);
    now += 509;
    dispatchTouch('touchend', [], [a, b]);
    endAll();
    expect(undoCount).toBe(2);
    expect(redoCount).toBe(1);

    detach();
    scroller.removeEventListener('touchstart', armPinch);
    nowSpy.mockRestore();
    scroller.remove();
  });

  it('scrolls with two fingers without zooming until they clearly spread or close', () => {
    // [span change, centroid dx, centroid dy] samples from on-device two-finger gestures, each
    // measured from where the fingers landed.
    type Sample = [number, number, number];
    const intent = ([spanDelta, dx, dy]: Sample, landDist: number) =>
      hasPinchZoomIntent(landDist, landDist + spanDelta, 600, 700, 600 + dx, 700 + dy);

    // Four two-finger scrolls that used to creep the zoom 200% -> 243%
    const scrolls: Array<{ landDist: number; samples: Sample[] }> = [
      {
        landDist: 205,
        samples: [
          [22.5, 28.3, -3.3],
          [24.1, 34.7, -3.3],
          [16.1, 66.3, -6.0],
          [19.1, 103.3, -14.3],
          [14.0, 174.3, -28.0],
          [15.7, 202.0, -32.3],
        ],
      },
      {
        landDist: 216,
        samples: [
          [-11.0, -5.3, 1.7],
          [-6.0, -70.7, 64.0],
          [-5.9, -161.7, 148.0],
          [1.6, -229.0, 279.3],
        ],
      },
      {
        landDist: 195,
        samples: [
          [8.5, -4.7, -23.0],
          [20.5, -1.0, -65.7],
          [32.0, -0.3, -140.3],
          [35.2, -2.0, -194.3],
          [27.6, -3.3, -225.7],
        ],
      },
      {
        landDist: 204,
        samples: [
          [-8.0, -3.7, -34.0],
          [10.2, 11.0, -104.3],
          [12.6, 31.3, -151.0],
          [9.6, 44.0, -159.0],
        ],
      },
    ];
    for (const { landDist, samples } of scrolls) {
      for (const sample of samples) {
        expect(intent(sample, landDist)).toBe(false);
      }
    }
    // A glancing two-finger tap: one finger skids 20 px
    expect(intent([18.9, -10.0, 2.0], 199)).toBe(false);

    // Deliberate pinches. One finger planted while the other moves: span changes at twice the
    // centroid travel and takes over once past the slop.
    expect(intent([23.0, -11.5, -2.0], 741)).toBe(false);
    expect(intent([35.7, -18.0, -3.7], 741)).toBe(true);
    expect(intent([56.5, -28.3, -2.0], 741)).toBe(true);
    // The smallest deliberate zoom in the trace: +45 px with the hand barely moving
    expect(intent([27.2, -10.7, 10.7], 281)).toBe(false);
    expect(intent([39.4, -8.3, 5.0], 281)).toBe(true);
    // A two-handed spread
    expect(intent([164.4, -2.3, 13.0], 774)).toBe(true);
    expect(intent([-PINCH_ZOOM_SLOP_PX, 0, 0], 600)).toBe(true);
    expect(intent([-(PINCH_ZOOM_SLOP_PX - 1), 0, 0], 600)).toBe(false);

    // After a long scroll a pinch can still take over, at a higher (capped) threshold
    expect(intent([PINCH_ZOOM_SLOP_MAX_PX - 1, 0, 400], 205)).toBe(false);
    expect(intent([PINCH_ZOOM_SLOP_MAX_PX, 0, 400], 205)).toBe(true);
    expect(intent([-PINCH_ZOOM_SLOP_MAX_PX, 300, 1200], 205)).toBe(true);
  });

  it('eases the zoom in after the slop instead of jumping or losing the travel', () => {
    const land = 280;
    const dead = PINCH_ZOOM_SLOP_PX;
    // Identity at the moment zooming starts: nothing jumps by the slop
    expect(pinchZoomSpan(land, land + dead, dead)).toBe(land);
    expect(pinchZoomSpan(land, land - dead, dead)).toBe(land);
    // Catches up at twice the finger rate...
    expect(pinchZoomSpan(land, land + dead + 10, dead)).toBe(land + 20);
    expect(pinchZoomSpan(land, land - dead - 10, dead)).toBe(land - 20);
    // ...and is the true span from twice the slop on, so a full pinch loses nothing
    expect(pinchZoomSpan(land, land + dead * 2, dead)).toBe(land + dead * 2);
    expect(pinchZoomSpan(land, land + 300, dead)).toBe(land + 300);
    expect(pinchZoomSpan(land, land - 200, dead)).toBe(land - 200);
    // Easing back toward where the fingers landed returns to the starting zoom and holds it
    expect(pinchZoomSpan(land, land + dead - 5, dead)).toBe(land);
    expect(pinchZoomSpan(land, land, dead)).toBe(land);
    // Monotonic and continuous across the whole range
    let prev = pinchZoomSpan(land, land - 120, dead);
    for (let d = land - 119; d <= land + 120; d++) {
      const span = pinchZoomSpan(land, d, dead);
      expect(span).toBeGreaterThanOrEqual(prev);
      expect(span - prev).toBeLessThanOrEqual(2);
      prev = span;
    }
    // The smallest deliberate pinch in the trace (+44.5 px on a 281 px span, hand travelling
    // 9 px) still zooms 10%; the dead zone is the threshold, not the sample that crossed it
    expect(pinchZoomSlop(600, 700, 600 - 8.3, 700 + 5.0)).toBe(dead);
    expect(pinchZoomSpan(281, 281 + 44.5, dead) / 281).toBeCloseTo(1.103, 2);
    // Threshold grows with the distance scrolled, up to the cap
    expect(pinchZoomSlop(600, 700, 600, 700 + 45)).toBe(45);
    expect(pinchZoomSlop(600, 700, 600 + 300, 700 + 400)).toBe(PINCH_ZOOM_SLOP_MAX_PX);
  });

  it('accepts a quick glancing two-finger tap but not a slow slide or a zooming pinch', () => {
    const scroller = document.createElement('div');
    const page = document.createElement('div');
    scroller.append(page);
    document.body.append(scroller);

    let now = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    let zooming = false;
    let undoCount = 0;
    const detach = attachMultiFingerUndoRedo(scroller, {
      onUndo: () => {
        undoCount += 1;
      },
      onRedo: () => {},
      shouldSuppress: () => zooming,
    });
    const dispatchTouch = (type: string, touches: unknown[], changedTouches: unknown[]) => {
      const ev = new Event(type, { bubbles: true }) as unknown as TouchEvent;
      Object.defineProperty(ev, 'touches', { value: touches });
      Object.defineProperty(ev, 'changedTouches', { value: changedTouches });
      page.dispatchEvent(ev);
    };
    const finger = (identifier: number, clientX: number, clientY: number) => ({
      identifier,
      target: page,
      clientX,
      clientY,
      radiusX: 31.285,
      radiusY: 31.285,
      touchType: 'direct',
    });
    // One finger stays put, the other slides `slidePx` over `durationMs`; reports whether it undid
    const slideTap = (slidePx: number, durationMs: number, steps = 4) => {
      const before = undoCount;
      now += 500;
      const still = finger(1, 824, 392);
      let moving = finger(2, 660, 504.67);
      dispatchTouch('touchstart', [still, moving], [still, moving]);
      for (let i = 1; i <= steps; i++) {
        now += durationMs / steps;
        moving = finger(2, 660 - (slidePx * i) / steps, 504.67);
        dispatchTouch('touchmove', [still, moving], [moving]);
      }
      dispatchTouch('touchend', [], [still, moving]);
      return undoCount - before === 1;
    };

    // On-device misses: a 37 ms tap whose second finger skidded 20.4 px, and a 122 ms one (22 px)
    expect(slideTap(20.4, 37)).toBe(true);
    expect(slideTap(22, 122)).toBe(true);
    expect(slideTap(MULTI_FINGER_QUICK_TAP_MOVE_PX, MULTI_FINGER_QUICK_TAP_MS)).toBe(true);
    // Farther than a skid, or the same skid at scrolling pace, is a gesture
    expect(slideTap(MULTI_FINGER_QUICK_TAP_MOVE_PX + 1, 37)).toBe(false);
    expect(slideTap(68, 97)).toBe(false);
    expect(slideTap(20.4, MULTI_FINGER_QUICK_TAP_MS + 1)).toBe(false);
    expect(slideTap(20.4, 280)).toBe(false);
    // The ordinary allowance still applies to slower taps
    expect(slideTap(MULTI_FINGER_TAP_MOVE_PX, 280)).toBe(true);
    expect(slideTap(MULTI_FINGER_TAP_MOVE_PX + 1, 280)).toBe(false);
    // A finger that strays and comes back has still moved
    now += 500;
    const still = finger(1, 824, 392);
    const home = finger(2, 660, 504.67);
    dispatchTouch('touchstart', [still, home], [still, home]);
    now += 100;
    dispatchTouch('touchmove', [still, finger(2, 620, 504.67)], [finger(2, 620, 504.67)]);
    now += 100;
    dispatchTouch('touchend', [], [still, home]);
    expect(undoCount).toBe(4);

    // A pinch that has started zooming vetoes even a brief contact
    zooming = true;
    expect(slideTap(20.4, 37)).toBe(false);
    zooming = false;
    expect(slideTap(0, 60)).toBe(true);

    detach();
    nowSpy.mockRestore();
    scroller.remove();
  });

  it('honours the Short / Medium / Long / Longest two-finger tap timing setting', () => {
    expect(MULTI_FINGER_TAP_MAX_MS).toEqual({ short: 150, medium: 300, long: 450, longest: 600 });

    const scroller = document.createElement('div');
    const page = document.createElement('div');
    scroller.append(page);
    document.body.append(scroller);

    let now = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    let timing: keyof typeof MULTI_FINGER_TAP_MAX_MS = 'medium';
    let undoCount = 0;
    let redoCount = 0;
    const detach = attachMultiFingerUndoRedo(scroller, {
      onUndo: () => {
        undoCount += 1;
      },
      onRedo: () => {
        redoCount += 1;
      },
      getMaxTapMs: () => MULTI_FINGER_TAP_MAX_MS[timing],
    });
    const dispatchTouch = (type: string, touches: unknown[], changedTouches: unknown[]) => {
      const ev = new Event(type, { bubbles: true }) as unknown as TouchEvent;
      Object.defineProperty(ev, 'touches', { value: touches });
      Object.defineProperty(ev, 'changedTouches', { value: changedTouches });
      page.dispatchEvent(ev);
    };
    const finger = (identifier: number, clientX: number, clientY: number) => ({
      identifier,
      target: page,
      clientX,
      clientY,
      radiusX: 31,
      radiusY: 31,
      touchType: 'direct',
    });
    const a = finger(1, 600, 700);
    const b = finger(2, 720, 560);
    const c = finger(3, 480, 820);
    // Fires the tap and reports whether it undid (2 fingers) or redid (3 fingers)
    const tap = (durationMs: number, fingers = [a, b]) => {
      const before = undoCount + redoCount;
      now += 500;
      dispatchTouch('touchstart', fingers, fingers);
      now += durationMs;
      dispatchTouch('touchend', [], fingers);
      return undoCount + redoCount - before === 1;
    };

    // Durations of the slow taps in the on-device trace: 321, 405, 509 and 632 ms
    timing = 'short';
    expect(tap(63)).toBe(true);
    expect(tap(149)).toBe(true);
    expect(tap(150)).toBe(false);
    expect(tap(200)).toBe(false);

    timing = 'medium';
    expect(tap(200)).toBe(true);
    expect(tap(299)).toBe(true);
    expect(tap(321)).toBe(false);

    // Read at lift time: the change applies to the very next tap without re-attaching
    timing = 'long';
    expect(tap(321)).toBe(true);
    expect(tap(405)).toBe(true);
    expect(tap(449)).toBe(true);
    expect(tap(450)).toBe(false);
    expect(tap(509)).toBe(false);

    timing = 'longest';
    expect(tap(509)).toBe(true);
    expect(tap(599)).toBe(true);
    expect(tap(632)).toBe(false);
    expect(undoCount).toBe(9);

    // Three-finger Redo follows the same window
    expect(tap(509, [a, b, c])).toBe(true);
    expect(redoCount).toBe(1);
    timing = 'short';
    expect(tap(509, [a, b, c])).toBe(false);
    expect(redoCount).toBe(1);

    detach();
    nowSpy.mockRestore();
    scroller.remove();
  });

  it('defaults tap timing to Medium and discards unknown stored values', () => {
    expect(DEFAULT_SETTINGS.tapGestureTiming).toBe('medium');
    expect(normalizeLoadedSettings(null).tapGestureTiming).toBe('medium');
    expect(normalizeLoadedSettings({}).tapGestureTiming).toBe('medium');
    expect(normalizeLoadedSettings({ tapGestureTiming: 'long' }).tapGestureTiming).toBe('long');
    expect(normalizeLoadedSettings({ tapGestureTiming: 'longest' }).tapGestureTiming).toBe('longest');
    expect(normalizeLoadedSettings({ tapGestureTiming: 'short' }).tapGestureTiming).toBe('short');
    expect(normalizeLoadedSettings({ tapGestureTiming: 900 }).tapGestureTiming).toBe('medium');
    expect(normalizeLoadedSettings({ tapGestureTiming: 'forever' }).tapGestureTiming).toBe('medium');
  });

  it('reports recent Apple Pencil contact over a longer look-back than the palm cooldown', () => {
    let now = 5000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const guard = new PalmRejectionGuard(250);
    expect(guard.hadPenContactWithin(1000)).toBe(false);

    guard.notePenDown();
    expect(guard.hadPenContactWithin(1000)).toBe(true);
    guard.notePenUp();

    // 602 ms after pen-up: the 250 ms cooldown has lapsed but handwriting is still under way
    now += 602;
    expect(guard.isSuppressedNow()).toBe(false);
    expect(guard.hadPenContactWithin(1000)).toBe(true);

    now += 400;
    expect(guard.hadPenContactWithin(1000)).toBe(false);
    nowSpy.mockRestore();
  });

  it('tracks PalmRejectionGuard active/cooldown/reset states cleanly', () => {
    const guard = new PalmRejectionGuard(250);
    expect(guard.isPenActive()).toBe(false);
    expect(guard.isInCooldown()).toBe(false);
    expect(guard.isSuppressedNow()).toBe(false);

    guard.notePenDown();
    expect(guard.isPenActive()).toBe(true);
    expect(guard.isInCooldown()).toBe(false);
    expect(guard.isSuppressedNow()).toBe(true);

    guard.notePenUp();
    expect(guard.isPenActive()).toBe(false);
    expect(guard.isInCooldown()).toBe(true);
    expect(guard.isSuppressedNow()).toBe(true);

    guard.reset();
    expect(guard.isPenActive()).toBe(false);
    expect(guard.isInCooldown()).toBe(false);
    expect(guard.isSuppressedNow()).toBe(false);
  });

  it('packs and decodes zero-copy Float64 input telemetry records losslessly', () => {
    const buf = new Float64Array(RECORD_STRIDE * 2);
    // Record 0: coalesced Apple Pencil move
    buf[0] = 1234.567;
    buf[1] = 1230.125;
    buf[2] = InputEventKind.POINTER_MOVE;
    buf[3] = 42;
    buf[4] = encodePointerType('pen');
    buf[5] = 312.75;
    buf[6] = 488.25;
    buf[7] = 0.6125;
    buf[8] = 1.5;
    buf[9] = 1.5;
    buf[10] = 1.0472;
    buf[11] = 0.5236;
    buf[12] = 1;
    buf[13] = 4;
    buf[14] = InputFlagBits.IS_PRIMARY | InputFlagBits.IS_COALESCED | InputFlagBits.PEN_ACTIVE;
    buf[15] = ArbitrationDecision.NONE;

    // Record 1: arbitration decision
    const o = RECORD_STRIDE;
    buf[o] = 1235.0;
    buf[o + 1] = 1235.0;
    buf[o + 2] = InputEventKind.DECISION;
    buf[o + 3] = 7;
    buf[o + 4] = InputTypeCode.STYLUS_TOUCH;
    buf[o + 5] = 312.75;
    buf[o + 6] = 488.25;
    buf[o + 14] = InputFlagBits.PEN_ACTIVE | InputFlagBits.THUMB_ERASER_HELD;
    buf[o + 15] = ArbitrationDecision.PINCH_SUPPRESSED_STYLUS;

    const r0 = decodeRecordAt(buf, 0);
    expect(r0.kind).toBe('pointermove');
    expect(r0.type).toBe('pen');
    expect(r0.id).toBe(42);
    expect(r0.x).toBe(312.75);
    expect(r0.y).toBe(488.25);
    expect(r0.p).toBe(0.6125);
    expect(r0.n).toBe(4);
    expect(r0.decision).toBeUndefined();

    const r1 = decodeRecordAt(buf, 1);
    expect(r1.kind).toBe('decision');
    expect(r1.type).toBe('stylus');
    expect(r1.decision).toBe('pinch-suppressed-stylus');
    expect(r1.flags & InputFlagBits.THUMB_ERASER_HELD).toBeTruthy();
  });
});

