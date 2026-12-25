import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { NoteEditor } from '../src/components/NoteEditor';
import { DEFAULT_SETTINGS, createBlankPage } from '../src/engine/storage';
import type { AppSettings, NoteDocument, VectorStroke } from '../src/types';

/* Mounts the real editor in jsdom with a scriptable ink worker and pointer/touch events. */

class FakeInkWorker {
  static all: FakeInkWorker[] = [];
  posted: Array<Record<string, unknown>> = [];
  terminated = false;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  constructor() {
    FakeInkWorker.all.push(this);
  }
  postMessage(msg: Record<string, unknown>) {
    this.posted.push(msg);
  }
  terminate() {
    this.terminated = true;
  }
  addEventListener() {}
  removeEventListener() {}
}

const resizeCallbacks = new Set<() => void>();
let host: HTMLDivElement;
let note: NoteDocument;
let saves: NoteDocument[];

function makeNote(strokes: VectorStroke[] = []): NoteDocument {
  const page = { ...createBlankPage('blank', 'light', 'a0'), widthPt: 600, heightPt: 800 };
  const tail = { ...createBlankPage('blank', 'light', 'a1'), widthPt: 600, heightPt: 800 };
  return {
    id: 'n1',
    title: 'T',
    folderId: null,
    tags: [],
    isFavorite: false,
    createdAt: 1,
    updatedAt: 1,
    scrollDirection: 'vertical',
    pages: [page, tail],
    strokesByPage: { [page.pageId]: strokes, [tail.pageId]: [] },
    textBoxesByPage: {},
    imagesByPage: {},
    audioSessions: [],
  } as unknown as NoteDocument;
}

function draw(settings: Partial<AppSettings> = {}) {
  act(() => {
    render(
      h(NoteEditor, {
        note,
        settings: { ...DEFAULT_SETTINGS, ...settings },
        resolvedTheme: 'light',
        sidebarCollapsed: false,
        recordingState: 'idle',
        recordingNoteId: null,
        recordingSessionId: null,
        recordingElapsedMs: 0,
        getRecordingElapsedMs: () => 0,
        onToggleRecording: async () => null,
        onStopRecording: async () => {},
        onToggleSidebar: () => {},
        onBackToLibrary: () => {},
        onUpdateNote: (updated: NoteDocument) => {
          saves.push(updated);
          note = updated;
        },
        onUpdateSettings: () => {},
        onOpenPageManager: () => {},
        onOpenExport: () => {},
        onToast: () => {},
        jumpToPageRequest: null,
        onClearJumpRequest: () => {},
      }),
      host
    );
  });
}

const pageEl = () => host.querySelector<HTMLElement>('[data-page-index="0"]')!;
const track = () => pageEl().parentElement as HTMLElement;
const scroller = () => host.querySelector<HTMLElement>('#stage-scroller')!;
const firstPageStrokes = () => note.strokesByPage[note.pages[0].pageId] ?? [];

let clock = 1000;
function pointer(type: string, x: number, y: number, pointerType = 'pen', pointerId = 7) {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId,
    pointerType,
    clientX: x,
    clientY: y,
    pressure: 0.5,
  });
  clock += 8;
  Object.defineProperty(ev, 'timeStamp', { value: clock });
  act(() => {
    pageEl().dispatchEvent(ev);
  });
}

type FakeTouch = { identifier: number; clientX: number; clientY: number; target: EventTarget };
function touch(type: string, touches: FakeTouch[], changed = touches, on: EventTarget = pageEl()) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(ev, { touches, changedTouches: changed, targetTouches: touches });
  act(() => {
    on.dispatchEvent(ev);
  });
}
const finger = (identifier: number, clientX: number, clientY: number): FakeTouch => ({
  identifier,
  clientX,
  clientY,
  target: pageEl(),
});

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  });
}

beforeEach(() => {
  FakeInkWorker.all = [];
  saves = [];
  resizeCallbacks.clear();
  vi.stubGlobal('Worker', FakeInkWorker);
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private cb: () => void) {}
      observe() {
        resizeCallbacks.add(this.cb);
      }
      unobserve() {}
      disconnect() {
        resizeCallbacks.delete(this.cb);
      }
    }
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  Object.assign(HTMLCanvasElement.prototype, { transferControlToOffscreen: () => ({}) });
  note = makeNote();
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => render(null, host));
  host.remove();
  setHidden(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('editor suspend / resume', () => {
  it('commits a pen stroke whose pointerup never arrives because the app was hidden', () => {
    draw();
    let savedBeforeAppFlush = -1;
    const appFlush = () => {
      savedBeforeAppFlush = saves.length;
    };
    document.addEventListener('visibilitychange', appFlush);
    pointer('pointerdown', 100, 100);
    pointer('pointermove', 140, 130);
    setHidden(true);
    document.removeEventListener('visibilitychange', appFlush);

    expect(firstPageStrokes()).toHaveLength(1);
    expect(firstPageStrokes()[0].points.length).toBeGreaterThan(1);
    expect(savedBeforeAppFlush).toBe(1);
  });

  it('accepts pen strokes again after an app switch cut a trackpad pinch short', () => {
    draw();
    vi.spyOn(track(), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 1600));
    act(() => {
      scroller().dispatchEvent(new Event('gesturestart', { cancelable: true }));
      window.dispatchEvent(new Event('blur')); // no gestureend ever arrives
    });
    pointer('pointerdown', 100, 100);
    pointer('pointermove', 140, 130);
    pointer('pointerup', 140, 130);
    expect(firstPageStrokes()).toHaveLength(1);
    expect(track().style.transform).toBe('');
  });

  it('lets the pencil write while two resting fingers merely arm a pinch', () => {
    draw();
    const resting = [finger(1, 300, 500), finger(2, 360, 520)];
    touch('touchstart', resting);
    pointer('pointerdown', 100, 100);
    pointer('pointermove', 140, 130);
    pointer('pointerup', 140, 130);
    expect(firstPageStrokes()).toHaveLength(1);
    touch('touchend', [], resting);
    expect(track().style.transform).toBe('');
  });
});

describe('wet ink worker failure', () => {
  const inkWorker = () => FakeInkWorker.all.find((w) => w.posted.some((m) => m.type === 'init'))!;

  it('moves live ink to a fresh main-thread canvas when the ink worker dies', () => {
    draw();
    const worker = inkWorker();
    const transferred = host.querySelector<HTMLCanvasElement>('.wet-canvas-overlay')!;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    act(() => worker.onerror?.(new ErrorEvent('error', { message: 'load failed' })));

    expect(worker.terminated).toBe(true);
    const canvases = [...host.querySelectorAll<HTMLCanvasElement>('.wet-canvas-overlay')];
    expect(canvases).toHaveLength(2);
    expect(canvases[0]).toBe(transferred);
    expect(transferred.style.display).toBe('none');
    act(() => render(null, host));
    expect(host.querySelectorAll('canvas')).toHaveLength(0);
  });

  it('opens the note when the ink worker cannot be started after the canvas was transferred', () => {
    // What browsers do: sizing a canvas whose control was transferred throws.
    let transferred = false;
    Object.assign(HTMLCanvasElement.prototype, {
      transferControlToOffscreen: () => {
        transferred = true;
        return {};
      },
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set').mockImplementation(function (
      this: HTMLCanvasElement
    ) {
      if (transferred && this === host.querySelector('.wet-canvas-overlay')) {
        throw new DOMException('transferred', 'InvalidStateError');
      }
    });
    vi.spyOn(FakeInkWorker.prototype, 'postMessage').mockImplementation(() => {
      throw new DOMException('cannot clone', 'DataCloneError');
    });
    expect(() => draw()).not.toThrow();
    expect(host.querySelector('#stage-scroller')).not.toBeNull();
  });
});

describe('layout changes under the pen', () => {
  it('keeps a stroke on the page spot under the pen when the page moves mid-stroke', () => {
    draw();
    let left = 0;
    vi.spyOn(pageEl(), 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(left, 0, 600, 800)
    );
    pointer('pointerdown', 100, 100);
    pointer('pointermove', 110, 100);
    // Sidebar slides in / split view resizes: the page shifts right under the pen.
    left = 200;
    act(() => resizeCallbacks.forEach((cb) => cb()));
    pointer('pointermove', 320, 100);
    pointer('pointerup', 320, 100);

    const points = firstPageStrokes()[0].points;
    const zoom = parseFloat(pageEl().style.width) / 600;
    expect(points[points.length - 1].x).toBeCloseTo((320 - 200) / zoom, 1);
  });

  it('redraws a lasso selection after the wet surface is resized or cleared', () => {
    const pts = [10, 20, 30].map((v) => ({ x: v, y: v, pressure: 0.5, dtMs: v }));
    note = makeNote([
      {
        id: 's1',
        pageId: 'p',
        tool: 'pen',
        color: '#000',
        width: 2,
        points: pts,
        bbox: { minX: 9, minY: 9, maxX: 31, maxY: 31 },
      } as unknown as VectorStroke,
    ]);
    draw();
    let left = 0;
    vi.spyOn(pageEl(), 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(left, 0, 600, 800)
    );
    act(() => host.querySelector<HTMLElement>('#tool-lasso')!.click());
    pointer('pointerdown', 1, 1);
    pointer('pointermove', 100, 1);
    pointer('pointermove', 100, 100);
    pointer('pointermove', 1, 100);
    pointer('pointerup', 1, 100);
    const posted = FakeInkWorker.all.find((w) => w.posted.some((m) => m.type === 'init'))!.posted;
    const lifted = (m?: Record<string, unknown>) => (m?.liftedStrokes as unknown[])?.length;
    expect(lifted(posted.at(-1))).toBe(1);

    // The worker's resize wipes the canvas; the page itself hides the selected strokes.
    left = 80;
    act(() => resizeCallbacks.forEach((cb) => cb()));
    expect(posted.at(-1)).toMatchObject({ type: 'lasso-overlay', offsetX: 80 });
    expect(lifted(posted.at(-1))).toBe(1);

    // Dismissing the selection must not bring the overlay back.
    pointer('pointerdown', 400, 400, 'pen', 8);
    pointer('pointerup', 400, 400, 'pen', 8);
    act(() => resizeCallbacks.forEach((cb) => cb()));
    expect(posted.at(-1)!.type).not.toBe('lasso-overlay');
  });

  it('drops a finger lasso drag when the second finger of a pinch lands', () => {
    const pts = [10, 20, 30].map((v) => ({ x: v, y: v, pressure: 0.5, dtMs: v }));
    note = makeNote([
      {
        id: 's1',
        pageId: 'p',
        tool: 'pen',
        color: '#000',
        width: 2,
        points: pts,
        bbox: { minX: 9, minY: 9, maxX: 31, maxY: 31 },
      } as unknown as VectorStroke,
    ]);
    draw({ fingerDrawMode: true });
    act(() => host.querySelector<HTMLElement>('#tool-lasso')!.click());
    pointer('pointerdown', 1, 1, 'touch');
    pointer('pointermove', 100, 1, 'touch');
    pointer('pointermove', 100, 100, 'touch');
    pointer('pointermove', 1, 100, 'touch');
    pointer('pointerup', 1, 100, 'touch');

    pointer('pointerdown', 10, 10, 'touch', 9);
    pointer('pointermove', 20, 20, 'touch', 9);
    touch('touchstart', [finger(1, 20, 20), finger(2, 200, 200)]);
    pointer('pointermove', 90, 90, 'touch', 9);
    pointer('pointerup', 90, 90, 'touch', 9);
    expect(saves).toHaveLength(0);
    expect(firstPageStrokes()[0].points[0].x).toBe(10);
  });

  it('finishes a stroke released outside the page when pointer capture was dropped', () => {
    draw();
    pointer('pointerdown', 100, 100);
    pointer('pointermove', 140, 130);
    act(() => {
      document.body.dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, pointerId: 7, pointerType: 'pen' })
      );
    });
    expect(firstPageStrokes()).toHaveLength(1);
    pointer('pointerup', 140, 130);
    expect(firstPageStrokes()).toHaveLength(1);
  });
});

describe('pinch lifecycle', () => {
  it('leaves no zoom anchor behind when a double-tap or pinch does not change the zoom', () => {
    draw();
    Object.defineProperty(scroller(), 'clientWidth', { configurable: true, get: () => 9000 });
    act(() => resizeCallbacks.forEach((cb) => cb())); // Fit Width now sits at the 4x ceiling
    vi.spyOn(pageEl(), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 2400, 3200));
    for (let i = 0; i < 2; i++) {
      touch('touchstart', [finger(1, 500, 500)]);
      touch('touchend', [], [finger(1, 500, 500)]);
    }
    scroller().scrollTop = 0;
    vi.mocked(pageEl().getBoundingClientRect).mockReturnValue(new DOMRect(0, 900, 600, 800));
    Object.defineProperty(scroller(), 'clientWidth', { configurable: true, get: () => 672 });
    draw();
    const widthBefore = pageEl().style.width;
    act(() => host.querySelector<HTMLElement>('#btn-zoom-out')!.click());
    expect(pageEl().style.width).not.toBe(widthBefore);
    expect(scroller().scrollTop).toBe(0);
  });

  it('ends a pinch whose touched element was removed from the page', () => {
    draw();
    const touched = document.createElement('a');
    pageEl().appendChild(touched);
    const fingers = [
      { ...finger(1, 300, 300), target: touched },
      { ...finger(2, 400, 400), target: touched },
    ];
    touch('touchstart', fingers, fingers, touched);
    touched.remove();
    touch('touchend', [], fingers, touched); // no longer bubbles to window
    pointer('pointerdown', 100, 100, 'mouse');
    pointer('pointermove', 140, 130, 'mouse');
    pointer('pointerup', 140, 130, 'mouse');
    expect(firstPageStrokes()).toHaveLength(1);
  });

  it('saves the stroke in progress when the note is closed under the pencil', () => {
    draw();
    pointer('pointerdown', 100, 100);
    pointer('pointermove', 140, 130);
    act(() => render(null, host));
    expect(saves).toHaveLength(1);
    expect(firstPageStrokes()).toHaveLength(1);
  });

  it('does not wipe the live stroke when the zoom is refitted mid-stroke', () => {
    draw();
    const posted = FakeInkWorker.all.find((w) => w.posted.some((m) => m.type === 'init'))!.posted;
    pointer('pointerdown', 100, 100);
    const start = posted.findIndex((m) => m.type === 'wet-start');
    Object.defineProperty(scroller(), 'clientWidth', { configurable: true, get: () => 1272 });
    const widthBefore = pageEl().style.width;
    act(() => resizeCallbacks.forEach((cb) => cb()));
    expect(pageEl().style.width).not.toBe(widthBefore);
    expect(posted.slice(start).filter((m) => m.type === 'clear')).toHaveLength(0);
    pointer('pointerup', 100, 100);
    expect(firstPageStrokes()).toHaveLength(1);
  });
});
