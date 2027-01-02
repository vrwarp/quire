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

const recorder = vi.hoisted(() => ({
  getStats: vi.fn<() => Promise<unknown>>(),
  exportTrace: vi.fn(),
  clear: vi.fn(),
}));

vi.mock('../src/engine/inputRecorder', () => ({ inputTraceRecorder: recorder }));

const exporter = vi.hoisted(() => ({
  exportNoteToVectorPdf: vi.fn(async (_note: unknown, _opts: { pageIndices: number[] }) => new Uint8Array(1)),
  shareOrDownloadFile: vi.fn(async () => {}),
}));

vi.mock('../src/engine/exportEngine', () => exporter);

import { ExportModal, PageManagerModal, SettingsModal } from '../src/components/Modals';
import { DEFAULT_SETTINGS } from '../src/engine/storage';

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

// jsdom builds these inline-styled trees slowly on a loaded machine.
vi.setConfig({ testTimeout: 20_000 });

describe('PageManagerModal', () => {
  it('only re-renders the cards a page move touches, and never calls stale handlers', async () => {
    const pages = makePages(16);
    await mount(makeProps(makeNote(pages)));
    expect(root.querySelectorAll('.page-thumb-card')).toHaveLength(16);

    const moved = [...pages];
    [moved[10], moved[11]] = [moved[11], moved[10]];
    const next = makeProps(makeNote(moved));
    const renders = await countRenders('PageThumbCard', () =>
      render(h(PageManagerModal, next), root)
    );
    expect(renders).toBe(2);

    root.querySelector<HTMLButtonElement>('[aria-label="Move page 13 later"]')!.click();
    expect(next.onMovePage).toHaveBeenCalledWith(12, 13);
  }, 30_000);

  it('shows cached thumbnails on first paint and the rest as they arrive', async () => {
    thumbs.cached.set('p0', 'blob:p0');
    const pending = new Map<string, (url: string | null) => void>();
    thumbs.load.mockImplementation(
      (id) => new Promise((resolve) => pending.set(id, resolve))
    );
    await mount(makeProps(makeNote(makePages(12))));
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
    await mount(makeProps(makeNote(makePages(62))));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const requested = thumbs.load.mock.calls.map(([id]) => id);
    expect(requested.sort()).toEqual(makePages(60).map((p) => p.pageId).sort());
  });

  it('starts no further thumbnail reads once the page manager closes', async () => {
    const pending: Array<(url: string | null) => void> = [];
    thumbs.load.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
    await mount(makeProps(makeNote(makePages(20))));
    const started = thumbs.load.mock.calls.length;

    await act(async () => render(null, root));
    await act(async () => {
      pending.forEach((resolve, i) => resolve(`blob:${i}`));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(thumbs.load).toHaveBeenCalledTimes(started);
  });

  it('does not re-read missing thumbnails after a page op, but picks up new ones', async () => {
    const pages = makePages(8);
    await mount(makeProps(makeNote(pages)));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(thumbs.load).toHaveBeenCalledTimes(8);

    thumbs.cached.set('p5', 'blob:p5');
    await mount(makeProps(makeNote([...pages].reverse())));
    expect(thumbs.load).toHaveBeenCalledTimes(8);
    expect(root.querySelector('img')?.getAttribute('src')).toBe('blob:p5');
  });
});

describe('SettingsModal', () => {
  type SettingsProps = Parameters<typeof SettingsModal>[0];
  const settingsProps = (): SettingsProps => ({
    settings: { ...DEFAULT_SETTINGS, recordInputTrace: true },
    storageHealth: null,
    pwaUpdateAvailable: false,
    onCheckForUpdates: vi.fn(async () => {}),
    onApplyPwaUpdate: vi.fn(),
    onUpdateSettings: vi.fn(),
    onExportFullBackup: vi.fn(async () => {}),
    onImportFullBackup: vi.fn(async () => {}),
    onPickLocalBackupFolder: vi.fn(async () => {}),
    onInstallApp: vi.fn(),
    onClose: vi.fn(),
  });
  const stats = (retainedRecords: number) => ({
    backend: 'opfs',
    totalRecorded: retainedRecords,
    retainedRecords,
    droppedRecords: 0,
    retainedBytes: 2048,
    decisionCounts: {},
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    recorder.getStats.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('updates the trace line without re-rendering the sheet, and never stacks requests', async () => {
    recorder.getStats.mockResolvedValue(stats(10));
    await act(async () => render(h(SettingsModal, settingsProps()), root));
    await act(async () => {}); // settle the stats promise started by the mount effect
    expect(root.textContent).toContain('10 events');

    recorder.getStats.mockResolvedValue(stats(25));
    const sheetRenders = await countRenders('SettingsModal', () => vi.advanceTimersByTime(2000));
    await act(async () => {});
    expect(sheetRenders).toBe(0);
    expect(root.textContent).toContain('25 events');

    const before = recorder.getStats.mock.calls.length;
    recorder.getStats.mockReturnValue(new Promise(() => {}));
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(recorder.getStats.mock.calls.length).toBe(before + 1);
  });

  it('commits a lookahead drag once on release and flushes it when closed mid-drag', async () => {
    recorder.getStats.mockResolvedValue(null);
    const props = settingsProps();
    await act(async () => render(h(SettingsModal, props), root));
    const slider = root.querySelector<HTMLInputElement>('input[type="range"]')!;
    const drag = (ms: number) =>
      act(async () => {
        slider.value = String(ms);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      });
    for (const ms of [12, 14, 16, 18]) await drag(ms);
    expect(props.onUpdateSettings).not.toHaveBeenCalled();
    expect(root.textContent).toContain('Lookahead (18 ms)');

    await act(async () => slider.dispatchEvent(new Event('change', { bubbles: true })));
    expect(props.onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(props.onUpdateSettings).toHaveBeenCalledWith({
      ...props.settings,
      predictionLookaheadMs: 18,
    });

    await drag(4);
    await act(async () => render(null, root));
    expect(props.onUpdateSettings).toHaveBeenCalledTimes(2);
    expect(props.onUpdateSettings).toHaveBeenLastCalledWith({
      ...props.settings,
      predictionLookaheadMs: 4,
    });
  });
});

describe('ExportModal', () => {
  it('clamps absurd custom ranges to the note instead of iterating them', async () => {
    const props = {
      note: makeNote(makePages(5)),
      activePageIndex: 0,
      onClose: vi.fn(),
      onToast: vi.fn(),
    };
    await act(async () => render(h(ExportModal, props), root));
    const custom = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Custom')!;
    await act(async () => custom.click());
    const input = root.querySelector<HTMLInputElement>('input[type="text"]')!;
    await act(async () => {
      input.value = '4-99999999999999, 0-2';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => root.querySelector<HTMLButtonElement>('#btn-export-vector-pdf')!.click());
    await vi.waitFor(() => expect(props.onClose).toHaveBeenCalled());
    expect(exporter.exportNoteToVectorPdf.mock.calls[0][1].pageIndices).toEqual([0, 1, 3, 4]);
  });

  it('selects the same pages as an unclamped range loop', async () => {
    const reference = (text: string, count: number, active: number) => {
      const out = new Set<number>();
      for (const part of text.split(',')) {
        const [a, b = a] = part.split('-').map((n) => parseInt(n.trim(), 10));
        if (Number.isNaN(a) || Number.isNaN(b)) continue;
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
          if (i >= 1 && i <= count) out.add(i - 1);
        }
      }
      return out.size > 0 ? [...out].sort((x, y) => x - y) : [active];
    };
    const inputs = ['', 'x', '0', '9', '2', '5-2', '1-1', '6-9', '0-0', '3 - 40, 1', '2-, 4', '1-3,2-4'];
    const props = {
      note: makeNote(makePages(5)),
      activePageIndex: 2,
      onClose: vi.fn(),
      onToast: vi.fn(),
    };
    await act(async () => render(h(ExportModal, props), root));
    const custom = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Custom')!;
    await act(async () => custom.click());
    for (const [i, text] of inputs.entries()) {
      exporter.exportNoteToVectorPdf.mockClear();
      const input = root.querySelector<HTMLInputElement>('input[type="text"]')!;
      await act(async () => {
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => root.querySelector<HTMLButtonElement>('#btn-export-vector-pdf')!.click());
      await vi.waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(i + 1));
      expect(exporter.exportNoteToVectorPdf.mock.calls[0][1].pageIndices, text).toEqual(
        reference(text, 5, 2)
      );
    }
  });
});
