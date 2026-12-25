import { describe, expect, it } from 'vitest';
import type { PageDescriptor, UndoCommand, VectorStroke } from '../src/types';
import { attachMultiFingerUndoRedo } from '../src/engine/inputRouter';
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
