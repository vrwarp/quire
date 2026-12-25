import { h, render } from 'preact';
import { useState } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoteEditor } from '../src/components/NoteEditor';
import { DEFAULT_SETTINGS, createNewNote } from '../src/engine/storage';
import type { AppSettings, NoteDocument, VectorStroke } from '../src/types';

/** Mounts the real NoteEditor in jsdom (2D main-thread wet fallback, no workers). */
let host: HTMLDivElement;
let current: NoteDocument;

function mount(settings: Partial<AppSettings> = {}, strokes: VectorStroke[] = []) {
  const base = createNewNote(DEFAULT_SETTINGS);
  const pageId = base.pages[0].pageId;
  current = { ...base, strokesByPage: { ...base.strokesByPage, [pageId]: strokes } };
  const Harness = () => {
    const [note, setNote] = useState(current);
    return h(NoteEditor, {
      note,
      settings: { ...DEFAULT_SETTINGS, ...settings },
      resolvedTheme: 'light',
      sidebarCollapsed: true,
      recordingState: 'idle',
      recordingNoteId: null,
      recordingSessionId: null,
      recordingElapsedMs: 0,
      getRecordingElapsedMs: () => 0,
      onToggleRecording: async () => null,
      onStopRecording: async () => {},
      onToggleSidebar: () => {},
      onBackToLibrary: () => {},
      onUpdateNote: (next: NoteDocument) => {
        current = next;
        setNote(next);
      },
      onUpdateSettings: () => {},
      onOpenPageManager: () => {},
      onOpenExport: () => {},
      onToast: () => {},
      jumpToPageRequest: null,
      onClearJumpRequest: () => {},
    });
  };
  act(() => render(h(Harness, {}), host));
  return pageId;
}

const slot = (index = 0) => host.querySelectorAll<HTMLElement>('.page-slot')[index];
const strokesOf = (pageId: string) => current.strokesByPage[pageId] ?? [];

const resizeCallbacks: ResizeObserverCallback[] = [];
let clock = 1000;
function fire(target: EventTarget, type: string, x: number, y: number, init: PointerEventInit = {}) {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'pen',
    pressure: 0.5,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    clientX: x,
    clientY: y,
    ...init,
  });
  clock += 8;
  Object.defineProperty(ev, 'timeStamp', { value: clock });
  act(() => {
    target.dispatchEvent(ev);
  });
}

function click(selector: string) {
  const btn = host.querySelector<HTMLElement>(selector);
  expect(btn, selector).not.toBeNull();
  act(() => btn!.click());
}

beforeEach(() => {
  resizeCallbacks.length = 0;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
  host = document.createElement('div');
  document.body.append(host);
});

afterEach(() => {
  act(() => render(null, host));
  host.remove();
  vi.unstubAllGlobals();
});

describe('ink stroke lifecycle', () => {
  it('commits a pen stroke (harness sanity check)', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointermove', 20, 20);
    fire(slot(), 'pointerup', 20, 20);
    expect(strokesOf(pageId)).toHaveLength(1);
  });

  it('keeps the stroke when the tool is switched to Lasso before the pen lifts', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointermove', 20, 20);
    click('[aria-label="Lasso Tool"]');
    fire(slot(), 'pointermove', 60, 60);
    fire(slot(), 'pointerup', 60, 60);
    expect(strokesOf(pageId)).toHaveLength(1);
    expect(strokesOf(pageId)[0].points.length).toBeGreaterThanOrEqual(3);
  });

  it('keeps a stroke whose pointerup never arrived when the next stroke starts', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointermove', 40, 40);
    fire(slot(), 'pointerdown', 100, 100, { pointerId: 2 });
    fire(slot(), 'pointermove', 140, 140, { pointerId: 2 });
    fire(slot(), 'pointerup', 140, 140, { pointerId: 2 });
    expect(strokesOf(pageId)).toHaveLength(2);
  });

  it('does not drop that recovered stroke when the next contact is the eraser', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 200, 10);
    fire(slot(), 'pointermove', 240, 10);
    fire(slot(), 'pointerup', 240, 10);
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointermove', 40, 40);
    click('[aria-label="Eraser Tool"]');
    fire(slot(), 'pointerdown', 220, 10, { pointerId: 2 });
    fire(slot(), 'pointerup', 220, 10, { pointerId: 2 });
    // The first line is split in two by the eraser, the recovered stroke survives.
    expect(strokesOf(pageId)).toHaveLength(3);
  });

  it('commits the stroke when the app is backgrounded before the pen lifts', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointermove', 40, 40);
    // Stands in for App's own flush listener: the stroke must already be in the note here.
    let seenAtFlush = -1;
    const flush = () => {
      seenAtFlush = strokesOf(pageId).length;
    };
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.addEventListener('visibilitychange', flush);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
    document.removeEventListener('visibilitychange', flush);
    hidden.mockRestore();
    expect(seenAtFlush).toBe(1);
    fire(slot(), 'pointerup', 40, 40);
    expect(strokesOf(pageId)).toHaveLength(1);
  });

  it('commits the stroke when the note is closed before the pen lifts', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointermove', 40, 40);
    act(() => render(null, host));
    expect(strokesOf(pageId)).toHaveLength(1);
  });
});

describe('layout changes under a live stroke', () => {
  it('re-measures the page when a resize refits the zoom mid-stroke', () => {
    const pageId = mount();
    const rect = (left: number) => () => ({ left, top: 0, width: 0, height: 0 }) as DOMRect;
    slot().getBoundingClientRect = rect(100);
    fire(slot(), 'pointerdown', 150, 50); // zoom 0.5 -> x = 100pt
    fire(slot(), 'pointermove', 160, 50);
    const scroller = host.querySelector('#stage-scroller')!;
    Object.defineProperty(scroller, 'clientWidth', { value: 612 + 72 });
    slot().getBoundingClientRect = rect(40);
    act(() => resizeCallbacks.forEach((cb) => cb([], null as never)));
    fire(slot(), 'pointermove', 160, 50); // zoom 1 -> still x = 120pt
    fire(slot(), 'pointerup', 160, 50);
    const xs = strokesOf(pageId)[0].points.map((p) => Math.round(p.x));
    expect(xs).toEqual([100, 120, 120]);
  });
});

describe('gestures ending outside the page they started on', () => {
  it('commits ink to the starting page when the pen lifts over another page', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointerup', 10, 10); // the first stroke appends a second page
    expect(host.querySelectorAll('.page-slot')).toHaveLength(2);
    fire(slot(0), 'pointerdown', 10, 50);
    fire(slot(1), 'pointermove', 60, 60);
    fire(slot(1), 'pointerup', 60, 60);
    expect(strokesOf(pageId)).toHaveLength(2);
    expect(strokesOf(current.pages[1].pageId)).toHaveLength(0);
  });

  it('commits ink when the pointerup lands outside every page', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointermove', 60, 60);
    fire(document.body, 'pointerup', 60, 60);
    expect(strokesOf(pageId)).toHaveLength(1);
  });

  it('erases only on the starting page', () => {
    mount();
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointerup', 10, 10);
    fire(slot(1), 'pointerdown', 100, 100);
    fire(slot(1), 'pointermove', 140, 100);
    fire(slot(1), 'pointerup', 140, 100);
    const second = current.pages[1].pageId;
    const before = strokesOf(second);
    expect(before).toHaveLength(1);
    click('[aria-label="Eraser Tool"]');
    fire(slot(0), 'pointerdown', 300, 300);
    fire(slot(1), 'pointermove', 120, 100);
    fire(slot(1), 'pointerup', 120, 100);
    expect(strokesOf(second)).toBe(before);
  });
});

describe('eraser sweep', () => {
  it('is undone and redone as one step, however many dabs it took', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 50);
    for (let x = 20; x <= 300; x += 10) fire(slot(), 'pointermove', x, 50);
    fire(slot(), 'pointerup', 300, 50);
    const ids = () => strokesOf(pageId).map((s) => s.id);
    const original = ids();
    click('[aria-label="Eraser Tool"]');
    fire(slot(), 'pointerdown', 50, 50);
    for (let x = 60; x <= 250; x += 10) fire(slot(), 'pointermove', x, 50);
    fire(slot(), 'pointerup', 250, 50);
    const erased = ids();
    expect(erased).not.toEqual(original);
    click('#btn-undo');
    expect(ids()).toEqual(original);
    click('#btn-redo');
    expect(ids()).toEqual(erased);
    click('#btn-undo');
    click('#btn-undo');
    expect(ids()).toEqual([]);
  });

  it('does not erase ink under the fingers of a pinch', () => {
    const pageId = mount({ fingerDrawMode: true });
    const draw = (y: number) => {
      fire(slot(), 'pointerdown', 10, y);
      fire(slot(), 'pointermove', 100, y);
      fire(slot(), 'pointerup', 100, y);
    };
    draw(50);
    draw(200);
    const before = strokesOf(pageId);
    click('[aria-label="Eraser Tool"]');
    const now = performance.now();
    const clockSpy = vi.spyOn(performance, 'now').mockImplementation(() => now + 5000); // past palm cooldown
    fire(slot(), 'pointerdown', 50, 50, { pointerType: 'touch', pointerId: 11 });
    expect(strokesOf(pageId)).not.toEqual(before);
    fire(slot(), 'pointerdown', 50, 200, { pointerType: 'touch', pointerId: 12 });
    clockSpy.mockRestore();
    expect(strokesOf(pageId)).toEqual(before);
  });
});

describe('mouse gestures', () => {
  const mouse = { pointerType: 'mouse' };

  it('does not start a stroke on a right click', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 10, { ...mouse, button: 2, buttons: 2 });
    fire(slot(), 'pointermove', 60, 60, { ...mouse, buttons: 0 });
    fire(slot(), 'pointerdown', 100, 100, { ...mouse });
    fire(slot(), 'pointerup', 100, 100, { ...mouse });
    expect(strokesOf(pageId)).toHaveLength(1);
  });

  it('ends the stroke once the mouse comes back with no button held', () => {
    const pageId = mount();
    fire(slot(), 'pointerdown', 10, 10, mouse);
    fire(slot(), 'pointermove', 40, 40, mouse);
    fire(slot(), 'pointermove', 300, 300, { ...mouse, buttons: 0 });
    fire(slot(), 'pointermove', 400, 300, { ...mouse, buttons: 0 });
    expect(strokesOf(pageId)).toHaveLength(1);
    expect(strokesOf(pageId)[0].bbox.maxX).toBeLessThan(100);
  });
});

describe('lasso gesture lifecycle', () => {
  it('detaches the marquee window listeners when the note closes mid-lasso', () => {
    mount();
    click('[aria-label="Lasso Tool"]');
    fire(slot(), 'pointerdown', 10, 10);
    fire(slot(), 'pointermove', 40, 10);
    act(() => render(null, host));
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => {
      e.preventDefault();
      errors.push(e.error);
    };
    window.addEventListener('error', onError);
    fire(document.body, 'pointermove', 40, 40);
    fire(document.body, 'pointerup', 40, 40);
    window.removeEventListener('error', onError);
    expect(errors).toEqual([]);
  });

  it('draws a new marquee on another page after a drag lost its pointerup', () => {
    mount();
    const line = (index: number) => {
      fire(slot(index), 'pointerdown', 50, 50);
      fire(slot(index), 'pointermove', 60, 50);
      fire(slot(index), 'pointerup', 60, 50);
    };
    const lasso = (index: number, pointerId: number) => {
      fire(slot(index), 'pointerdown', 40, 40, { pointerId });
      fire(slot(index), 'pointermove', 80, 40, { pointerId });
      fire(slot(index), 'pointermove', 80, 70, { pointerId });
      fire(slot(index), 'pointermove', 40, 70, { pointerId });
      fire(slot(index), 'pointerup', 40, 70, { pointerId });
    };
    line(0);
    line(1);
    click('[aria-label="Lasso Tool"]');
    lasso(0, 21);
    fire(slot(0), 'pointerdown', 55, 50, { pointerId: 22 }); // grabs the selection, never lifts
    lasso(1, 23);
    const second = current.pages[1].pageId;
    const x = strokesOf(second)[0].points[0].x;
    fire(slot(1), 'pointerdown', 55, 50, { pointerId: 24 });
    fire(slot(1), 'pointermove', 105, 50, { pointerId: 24 });
    fire(slot(1), 'pointerup', 105, 50, { pointerId: 24 });
    // The selection on the second page exists and follows the pen (grabbed by a corner handle).
    expect(strokesOf(second)[0].points[0].x).not.toBe(x);
  });

  it('does not move the selection when a pinch starts on top of it', () => {
    const pageId = mount({ fingerDrawMode: true });
    fire(slot(), 'pointerdown', 50, 50);
    fire(slot(), 'pointermove', 60, 50);
    fire(slot(), 'pointerup', 60, 50);
    click('[aria-label="Lasso Tool"]');
    fire(slot(), 'pointerdown', 40, 40);
    fire(slot(), 'pointermove', 80, 40);
    fire(slot(), 'pointermove', 80, 70);
    fire(slot(), 'pointermove', 40, 70);
    fire(slot(), 'pointerup', 40, 70);
    const before = strokesOf(pageId)[0].points;

    const now = performance.now();
    const clockSpy = vi.spyOn(performance, 'now').mockImplementation(() => now + 5000); // past palm cooldown
    const f1 = { pointerType: 'touch', pointerId: 11 };
    const f2 = { pointerType: 'touch', pointerId: 12 };
    const scroller = host.querySelector('#stage-scroller')!;
    const touch = (identifier: number, clientX: number, clientY: number) => ({
      identifier,
      clientX,
      clientY,
      target: slot(),
    });
    const touchStart = (touches: unknown[]) => {
      const ev = new Event('touchstart', { bubbles: true });
      Object.assign(ev, { touches, changedTouches: touches.slice(-1), targetTouches: touches });
      act(() => {
        scroller.dispatchEvent(ev);
      });
    };
    fire(slot(), 'pointerdown', 52, 50, f1);
    touchStart([touch(11, 52, 50)]);
    fire(slot(), 'pointerdown', 58, 52, f2);
    touchStart([touch(11, 52, 50), touch(12, 58, 52)]);
    fire(slot(), 'pointermove', 52, 150, f1);
    fire(slot(), 'pointermove', 58, 152, f2);
    fire(slot(), 'pointerup', 52, 150, f1);
    fire(slot(), 'pointerup', 58, 152, f2);
    clockSpy.mockRestore();
    expect(strokesOf(pageId)[0].points).toEqual(before);
  });
});
