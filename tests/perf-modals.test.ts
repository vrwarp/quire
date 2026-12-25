import { act } from 'preact/test-utils';
import { h, options, render, type VNode } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteDocument, PageDescriptor } from '../src/types';

const thumbs = vi.hoisted(() => ({
  cached: new Map<string, string>(),
  load: vi.fn<(id: string) => Promise<string | null>>(),
}));

vi.mock('../src/engine/thumbnails', () => ({
  getCachedThumbUrl: (id: string) => thumbs.cached.get(id) ?? null,
  loadThumbUrl: thumbs.load,
}));

import { PageManagerModal } from '../src/components/Modals';

type PageManagerProps = Parameters<typeof PageManagerModal>[0];

function makePages(count: number): PageDescriptor[] {
  return Array.from({ length: count }, (_, i) => ({
    pageId: `p${i}`,
    orderKey: String(i).padStart(4, '0'),
    widthPt: 612,
    heightPt: 792,
    source: { kind: 'template', template: 'lined', theme: 'cream' },
  })) as PageDescriptor[];
}

function makeNote(pages: PageDescriptor[]): NoteDocument {
  return { id: 'n', title: 'T', pages, strokesByPage: {} } as unknown as NoteDocument;
}

function makeProps(note: NoteDocument, over: Partial<PageManagerProps> = {}): PageManagerProps {
  return {
    note,
    activePageIndex: 0,
    onClose: vi.fn(),
    onJumpToPage: vi.fn(),
    onInsertPageAfter: vi.fn(),
    onDuplicatePage: vi.fn(),
    onMovePage: vi.fn(),
    onDeletePage: vi.fn(),
    onChangePageTemplate: vi.fn(),
    ...over,
  };
}

let root: HTMLElement;

beforeEach(() => {
  root = document.createElement('div');
  document.body.appendChild(root);
  thumbs.cached.clear();
  thumbs.load.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  render(null, root);
  root.remove();
});

/** Counts component renders by name while `run` executes. */
async function countRenders(name: string, run: () => void): Promise<number> {
  const hooks = options as unknown as { __r?: (vnode: VNode) => void };
  const prev = hooks.__r;
  let count = 0;
  hooks.__r = (vnode) => {
    const type = vnode.type as { name?: string; displayName?: string };
    if (typeof type === 'function' && type.name === name) count++;
    prev?.(vnode);
  };
  try {
    await act(async () => run());
  } finally {
    hooks.__r = prev;
  }
  return count;
}

const mount = (props: PageManagerProps) =>
  act(async () => render(h(PageManagerModal, props), root));

describe('PageManagerModal', () => {
  it('only re-renders the cards a page move touches, and never calls stale handlers', async () => {
    const pages = makePages(120);
    await mount(makeProps(makeNote(pages)));
    expect(root.querySelectorAll('.page-thumb-card')).toHaveLength(120);

    const moved = [...pages];
    [moved[10], moved[11]] = [moved[11], moved[10]];
    const next = makeProps(makeNote(moved));
    const renders = await countRenders('PageThumbCard', () =>
      render(h(PageManagerModal, next), root)
    );
    expect(renders).toBe(2);

    root.querySelector<HTMLButtonElement>('[aria-label="Move page 50 later"]')!.click();
    expect(next.onMovePage).toHaveBeenCalledWith(49, 50);
  });

  it('shows cached thumbnails on first paint and the rest as they arrive', async () => {
    thumbs.cached.set('p0', 'blob:p0');
    const pending = new Map<string, (url: string | null) => void>();
    thumbs.load.mockImplementation(
      (id) => new Promise((resolve) => pending.set(id, resolve))
    );
    await mount(makeProps(makeNote(makePages(100))));
    const srcs = () => [...root.querySelectorAll('img')].map((i) => i.getAttribute('src'));
    expect(srcs()).toEqual(['blob:p0']);
    expect(pending.size).toBeLessThanOrEqual(4);

    await act(async () => {
      pending.get('p1')!('blob:p1');
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(srcs()).toEqual(['blob:p0', 'blob:p1']);
  });

  it('caps thumbnail loads at the first 60 pages', async () => {
    await mount(makeProps(makeNote(makePages(100))));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const requested = thumbs.load.mock.calls.map(([id]) => id);
    expect(requested.sort()).toEqual(makePages(60).map((p) => p.pageId).sort());
  });

  it('does not re-read missing thumbnails after a page op, but picks up new ones', async () => {
    const pages = makePages(20);
    await mount(makeProps(makeNote(pages)));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(thumbs.load).toHaveBeenCalledTimes(20);

    thumbs.cached.set('p5', 'blob:p5');
    await mount(makeProps(makeNote([...pages].reverse())));
    expect(thumbs.load).toHaveBeenCalledTimes(20);
    expect(root.querySelector('img')?.getAttribute('src')).toBe('blob:p5');
  });
});
