import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageDescriptor, UndoCommand, VectorStroke } from '../src/types';
import { PalmRejectionGuard, attachMultiFingerUndoRedo } from '../src/engine/inputRouter';
import { DEFAULT_SETTINGS, createNewNote } from '../src/engine/storage';
import { NoteEditor } from '../src/components/NoteEditor';
import { popApplicableCommand, rebaseStrokeEdit } from '../src/engine/strokeHistory';

const stroke = (id: string, color = '#000'): VectorStroke => ({
  id,
  pageId: 'pg',
  tool: 'pen',
  color,
  width: 2,
  points: [],
  bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
  shapeKind: 'freehand',
});
const ids = (list: VectorStroke[]) => list.map((s) => s.id);

describe('undo/redo stroke history', () => {
  it('returns the exact snapshot when nothing else touched the page', () => {
    const before = [stroke('a')];
    const after = [...before, stroke('b')];
    expect(rebaseStrokeEdit(after, after, before)).toBe(before);
  });

  it('keeps ink that arrived outside the undo stack (note reloaded after another tab edited it)', () => {
    const a = stroke('a');
    const before = [a];
    const after = [a, stroke('b')];
    const reloaded = structuredClone([...after, stroke('other-tab')]);
    const undone = rebaseStrokeEdit(reloaded, after, before);
    expect(ids(undone)).toEqual(['a', 'other-tab']);
    expect(ids(rebaseStrokeEdit(undone, before, after))).toEqual(['a', 'b', 'other-tab']);
  });

  it('restores erased strokes, reverts changed ones and never resurrects ink deleted elsewhere', () => {
    const [a, b, c] = [stroke('a'), stroke('b'), stroke('c')];
    const before = [a, b, c];
    const after = [{ ...a, color: '#f00' }, c];
    const reloaded = structuredClone([after[0], stroke('new')]);
    const undone = rebaseStrokeEdit(reloaded, after, before);
    expect(ids(undone)).toEqual(['a', 'b', 'new']);
    expect(undone[0].color).toBe('#000');
  });

  it('skips commands whose page was deleted', () => {
    const cmd = (pageId: string): UndoCommand => ({
      description: pageId,
      pageId,
      undo: () => {},
      redo: () => {},
    });
    const pages = [{ pageId: 'kept' }] as PageDescriptor[];
    const stack = [cmd('kept'), cmd('gone'), cmd('gone')];
    expect(popApplicableCommand(stack, pages)?.pageId).toBe('kept');
    expect(popApplicableCommand([cmd('gone')], pages)).toBeUndefined();
  });
});

describe('multi-finger tap recognizer', () => {
  const fire = (type: string, on: Element, touches: unknown[], changed: unknown[]) => {
    const ev = new Event(type, { bubbles: true });
    Object.defineProperty(ev, 'touches', { value: touches });
    Object.defineProperty(ev, 'changedTouches', { value: changed });
    on.dispatchEvent(ev);
  };

  it('recognizes the first two-finger tap after a touchend was lost with its removed target', () => {
    const scroller = document.createElement('div');
    const canvas = document.createElement('canvas');
    const page = document.createElement('div');
    scroller.append(canvas, page);
    document.body.appendChild(scroller);
    let undos = 0;
    const detach = attachMultiFingerUndoRedo(scroller, {
      onUndo: () => {
        undos += 1;
      },
      onRedo: () => {},
    });
    const drag = { identifier: 1, target: canvas, clientX: 100, clientY: 700 };
    fire('touchstart', canvas, [drag], [drag]);
    fire('touchmove', canvas, [{ ...drag, clientY: 100 }], [{ ...drag, clientY: 100 }]);
    canvas.remove(); // the page scrolled out of the rendered window under the finger
    fire('touchend', canvas, [], [{ ...drag, clientY: 100 }]);

    const f1 = { identifier: 2, target: page, clientX: 200, clientY: 200 };
    const f2 = { identifier: 3, target: page, clientX: 260, clientY: 200 };
    fire('touchstart', page, [f1, f2], [f1, f2]);
    fire('touchend', page, [], [f1, f2]);
    expect(undos).toBe(1);

    detach();
    scroller.remove();
  });

  it('does not undo when a wrist resting since the pen cooldown is joined by another contact', () => {
    const scroller = document.createElement('div');
    document.body.appendChild(scroller);
    let undos = 0;
    let inCooldown = true;
    const detach = attachMultiFingerUndoRedo(scroller, {
      onUndo: () => {
        undos += 1;
      },
      onRedo: () => {},
      shouldSuppress: () => inCooldown,
    });
    const wrist = { identifier: 1, target: scroller, clientX: 200, clientY: 200 };
    const knuckle = { identifier: 2, target: scroller, clientX: 260, clientY: 200 };
    fire('touchstart', scroller, [wrist], [wrist]);
    inCooldown = false;
    fire('touchstart', scroller, [wrist, knuckle], [knuckle]);
    fire('touchend', scroller, [wrist], [knuckle]);
    fire('touchend', scroller, [], [wrist]);
    expect(undos).toBe(0);

    // The next deliberate tap works again
    fire('touchstart', scroller, [wrist, knuckle], [wrist, knuckle]);
    fire('touchend', scroller, [], [wrist, knuckle]);
    expect(undos).toBe(1);

    detach();
    scroller.remove();
  });
});

describe('NoteEditor undo', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('restores everything one long eraser sweep removed, but not behind a dialog', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    let note = createNewNote(DEFAULT_SETTINGS);
    const pageId = note.pages[0].pageId;
    const xAt = (i: number) => 10 + i * 4;
    const strokes = Array.from({ length: 130 }, (_, i) => ({
      ...stroke(`s${i}`),
      pageId,
      points: [10, 13, 16, 19].map((y) => ({
        x: xAt(i),
        y,
        pressure: 0.5,
        altitude: 1,
        azimuth: 0,
        dtMs: y,
      })),
      bbox: { minX: xAt(i) - 1, maxX: xAt(i) + 1, minY: 9, maxY: 20 },
    }));
    note = { ...note, strokesByPage: { ...note.strokesByPage, [pageId]: strokes } };
    const root = document.createElement('div');
    document.body.appendChild(root);
    const noop = () => {};
    const draw = () =>
      render(
        h(NoteEditor, {
          note,
          settings: { ...DEFAULT_SETTINGS, eraserMode: 'stroke', eraserSize: 'small' },
          resolvedTheme: 'light',
          sidebarCollapsed: false,
          recordingState: 'idle',
          recordingNoteId: null,
          recordingSessionId: null,
          recordingElapsedMs: 0,
          getRecordingElapsedMs: () => 0,
          onToggleRecording: async () => null,
          onStopRecording: async () => {},
          onToggleSidebar: noop,
          onBackToLibrary: noop,
          onUpdateNote: (next) => {
            note = next;
            draw();
          },
          onUpdateSettings: noop,
          onOpenPageManager: noop,
          onOpenExport: noop,
          onToast: noop,
          jumpToPageRequest: null,
          onClearJumpRequest: noop,
        }),
        root
      );
    await act(draw);
    await act(() => root.querySelector<HTMLElement>('#tool-eraser')!.click());
    const slot = root.querySelector('.page-slot')!;
    const zoom = parseFloat(/--page-zoom:\s*([\d.]+)/.exec(slot.getAttribute('style')!)![1]);
    const erase = (type: string, i: number) =>
      act(() => {
        const ev = new MouseEvent(type, { bubbles: true, clientX: xAt(i) * zoom, clientY: 14 * zoom });
        Object.defineProperties(ev, {
          pointerId: { value: 1 },
          pointerType: { value: 'pen' },
          timeStamp: { value: performance.now() },
        });
        slot.dispatchEvent(ev);
      });
    await erase('pointerdown', 0);
    for (let i = 1; i < strokes.length; i++) await erase('pointermove', i);
    await erase('pointerup', strokes.length - 1);
    expect(note.strokesByPage[pageId]).toHaveLength(0);

    const undoKey = () =>
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true }));
      });
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    await undoKey();
    expect(note.strokesByPage[pageId]).toHaveLength(0);
    dialog.remove();

    await undoKey();
    expect(note.strokesByPage[pageId]).toHaveLength(strokes.length);

    await act(() => render(null, root));
    root.remove();
  });
});

describe('NoteEditor palm guard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('is released when a pen that landed on a page lifts somewhere else', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const down = vi.spyOn(PalmRejectionGuard.prototype, 'notePenDown');
    const up = vi.spyOn(PalmRejectionGuard.prototype, 'notePenUp');
    const note = createNewNote(DEFAULT_SETTINGS);
    const root = document.createElement('div');
    document.body.appendChild(root);
    const noop = () => {};
    await act(() =>
      render(
        h(NoteEditor, {
          note,
          settings: DEFAULT_SETTINGS,
          resolvedTheme: 'light',
          sidebarCollapsed: false,
          recordingState: 'idle',
          recordingNoteId: null,
          recordingSessionId: null,
          recordingElapsedMs: 0,
          getRecordingElapsedMs: () => 0,
          onToggleRecording: async () => null,
          onStopRecording: async () => {},
          onToggleSidebar: noop,
          onBackToLibrary: noop,
          onUpdateNote: noop,
          onUpdateSettings: noop,
          onOpenPageManager: noop,
          onOpenExport: noop,
          onToast: noop,
          jumpToPageRequest: null,
          onClearJumpRequest: noop,
        }),
        root
      )
    );
    const pen = (type: string, on: Element) =>
      act(() => {
        const ev = new MouseEvent(type, { bubbles: true, clientX: 20, clientY: 20 });
        Object.defineProperties(ev, {
          pointerId: { value: 1 },
          pointerType: { value: 'pen' },
        });
        on.dispatchEvent(ev);
      });
    await pen('pointerdown', root.querySelector('.page-slot')!);
    expect(down).toHaveBeenCalled();
    expect(up).not.toHaveBeenCalled();
    await pen('pointerup', document.body);
    expect(up).toHaveBeenCalledTimes(1);

    await act(() => render(null, root));
    root.remove();
  });
});
