import type { PageDescriptor, UndoCommand, VectorStroke } from '../types';

/**
 * Applies the edit `from -> to` onto the page's CURRENT strokes.
 *
 * Undo commands hold snapshots of the page as it was around one edit. The page can change
 * without going through the undo stack (another tab edited the note while this one was paused
 * and the note was reloaded from disk), so restoring a snapshot verbatim would erase that ink.
 * Only the strokes the edit itself added, removed or changed are touched; everything else keeps
 * its current state.
 */
export function rebaseStrokeEdit(
  current: VectorStroke[],
  from: VectorStroke[],
  to: VectorStroke[]
): VectorStroke[] {
  if (current === from) return to;
  const fromById = new Map(from.map((s) => [s.id, s]));
  const currentById = new Map(current.map((s) => [s.id, s]));
  const toIds = new Set<string>();
  const out: VectorStroke[] = [];
  for (const target of to) {
    toIds.add(target.id);
    const original = fromById.get(target.id);
    if (!original) {
      out.push(target);
      continue;
    }
    const live = currentById.get(target.id);
    if (live) out.push(original === target ? live : target);
  }
  for (const s of current) {
    if (!fromById.has(s.id) && !toIds.has(s.id)) out.push(s);
  }
  return out;
}

/**
 * Pops the newest command that can still take effect. Commands for a page that was deleted in
 * the meantime are discarded: running one would change nothing the user can see.
 */
export function popApplicableCommand(
  stack: UndoCommand[],
  pages: PageDescriptor[]
): UndoCommand | undefined {
  let cmd = stack.pop();
  while (cmd?.pageId !== undefined && !pages.some((p) => p.pageId === cmd!.pageId)) {
    cmd = stack.pop();
  }
  return cmd;
}
