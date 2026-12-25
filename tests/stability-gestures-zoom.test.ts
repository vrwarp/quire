import { describe, expect, it } from 'vitest';
import type { PageDescriptor, UndoCommand, VectorStroke } from '../src/types';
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
