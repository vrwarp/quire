import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoteEditor } from '../src/components/NoteEditor';
import { ReplayTimeTracker } from '../src/engine/replayTime';
import { DEFAULT_SETTINGS, createBlankPage } from '../src/engine/storage';
import type { NoteDocument, TextBoxItem, VectorStroke } from '../src/types';

const slotRenders: string[] = [];
let slotProps: Record<string, Record<string, unknown>> = {};
vi.mock('../src/components/PageSlot', () => ({
  PageSlot: (props: { page: { pageId: string } } & Record<string, unknown>) => {
    slotRenders.push(props.page.pageId);
    slotProps[props.page.pageId] = props;
    return null;
  },
}));

const stroke = (
  id: string,
  startAudioMs?: number,
  endAudioMs?: number,
  over: Partial<VectorStroke> = {}
): VectorStroke => ({
  id,
  pageId: 'p1',
  tool: 'pen',
  color: '#000',
  width: 2,
  points: [],
  bbox: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
  shapeKind: 'freehand',
  audioSessionId: 'aud',
  startAudioMs,
  endAudioMs,
  ...over,
});

/** The per-stroke branch renderDryPenLayer takes during replay. */
const isSolid = (s: VectorStroke, t: number): boolean => {
  if (s.audioSessionId !== 'aud' || s.startAudioMs === undefined) return true;
  if (t < s.startAudioMs) return false;
  return !(s.endAudioMs !== undefined && t <= s.endAudioMs);
};

describe('ReplayTimeTracker', () => {
  const strokes = [
    stroke('a', 100, 220),
    stroke('b', 220, 220),
    stroke('c', 300, 280), // clock skew: ends before it starts
    stroke('d', 220, undefined),
    stroke('e', 500, 900),
    stroke('f', 600, 700),
    stroke('g', undefined, undefined),
    stroke('h', 100, 150, { audioSessionId: 'other' }),
  ];

  it('holds a time that draws every stroke exactly like the live time, including after seeks', () => {
    const tracker = new ReplayTimeTracker();
    const times: number[] = [];
    for (let t = 0; t <= 1000; t += 4) times.push(t);
    times.push(220, 219.99, 220.01, 300, 0, 950, 280, 700, 700.5, 100);
    for (const t of times) {
      const held = tracker.resolve(['p1'], { p1: strokes }, 'aud', t).p1;
      for (const s of strokes) expect(isSolid(s, held), `${s.id}@${t}`).toBe(isSolid(s, t));
    }
  });

  it('changes identity only when a stroke changes state', () => {
    const tracker = new ReplayTimeTracker();
    const seen = new Set<unknown>();
    for (let t = 0; t <= 1000; t += 8) seen.add(tracker.resolve(['p1'], { p1: strokes }, 'aud', t));
    // Initial state plus one per distinct boundary: 220, 300, 700, 900.
    expect(seen.size).toBeLessThanOrEqual(6);
  });

  it('leaves pages without ink from the session out, and resets when replay stops', () => {
    const tracker = new ReplayTimeTracker();
    const other = [stroke('x', 0, 10, { audioSessionId: 'other' })];
    const live = tracker.resolve(['p1', 'p2', 'p3'], { p1: strokes, p2: other }, 'aud', 50);
    expect(Object.keys(live)).toEqual(['p1']);
    expect(tracker.resolve(['p1'], { p1: strokes }, null, 50)).toEqual({});
    expect(tracker.resolve(['p1'], { p1: strokes }, 'aud', 60).p1).toBe(60);
  });
});

describe('NoteEditor page list', () => {
  const pages = Array.from({ length: 40 }, () => createBlankPage('lined', 'light'));
  const ids = pages.map((p) => p.pageId);
  const box = { id: 'box', pageId: ids[1], plainText: '' } as TextBoxItem;
  const note = {
    id: 'n1',
    title: 'T',
    folderId: null,
    tags: [],
    isFavorite: false,
    scrollDirection: 'vertical',
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    pages,
    audioSessions: [],
    strokesByPage: {},
    textBoxesByPage: { [ids[1]]: [box] },
    imagesByPage: {},
  } as unknown as NoteDocument;
  let host: HTMLDivElement;
  const updates: Array<{ note: NoteDocument; dirty?: string[] }> = [];

  const mount = (over: Record<string, unknown> = {}) =>
    act(() => {
      render(
        h(NoteEditor, {
          note,
          settings: DEFAULT_SETTINGS,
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
          onUpdateNote: (updated: NoteDocument, dirty?: string[]) => {
            updates.push({ note: updated, dirty });
          },
          onUpdateSettings: () => {},
          onOpenPageManager: () => {},
          onOpenExport: () => {},
          onToast: () => {},
          jumpToPageRequest: null,
          onClearJumpRequest: () => {},
          ...over,
        }),
        host
      );
    });

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    HTMLCanvasElement.prototype.getContext = (() => null) as never;
    host = document.createElement('div');
    document.body.appendChild(host);
    slotProps = {};
    updates.length = 0;
  });
  afterEach(() => {
    act(() => render(null, host));
    host.remove();
    vi.unstubAllGlobals();
  });

  it('renders no page when only the title or the recording clock changes', () => {
    mount();
    slotRenders.length = 0;
    mount({ note: { ...note, title: 'Typed', updatedAt: 5 } });
    mount({ note: { ...note, title: 'Typed', updatedAt: 5 }, recordingElapsedMs: 1000 });
    expect(slotRenders).toEqual([]);
  });

  it('keeps page callbacks stable but never stale', () => {
    mount();
    const before = slotProps[ids[1]];
    const edited = { ...note, title: 'Later', strokesByPage: { [ids[0]]: [] } };
    mount({ note: edited });
    const after = slotProps[ids[1]];
    for (const key of Object.keys(before).filter((k) => k.startsWith('on'))) {
      expect(after[key], key).toBe(before[key]);
    }
    act(() =>
      (before.onUpdateTextBox as (pid: string, b: TextBoxItem) => void)(ids[1], {
        ...box,
        plainText: 'hi',
      })
    );
    const last = updates[updates.length - 1];
    expect(last.note.title).toBe('Later');
    expect(last.note.textBoxesByPage[ids[1]][0].plainText).toBe('hi');
    expect(last.dirty).toEqual([ids[1]]);
  });

  it('partially erases the current stroke after it was replaced and new ink appended', () => {
    const at = (id: string, x: number, y: number, color = '#000'): VectorStroke =>
      stroke(id, undefined, undefined, {
        pageId: ids[0],
        color,
        points: [x, x + 10].map((px) => ({ x: px, y, pressure: 0.5, altitude: 1, time: 0 })),
        bbox: { minX: x, minY: y, maxX: x + 10, maxY: y },
      } as Partial<VectorStroke>);
    const settings = { ...DEFAULT_SETTINGS, eraserMode: 'partial' };
    const withStrokes = (strokes: VectorStroke[]) =>
      mount({ settings, note: { ...note, strokesByPage: { [ids[0]]: strokes } } });
    const tap = (x: number, y: number) => {
      const props = slotProps[ids[0]];
      const zoom = props.zoom as number;
      const event = {
        pointerId: 1,
        pointerType: 'pen',
        clientX: x * zoom,
        clientY: y * zoom,
        timeStamp: 1,
      };
      act(() =>
        (props.onPointerDown as (e: unknown, p: unknown, el: HTMLElement) => void)(
          event,
          props.page,
          document.createElement('div')
        )
      );
    };

    const a = at('a', 20, 20);
    const b = at('b', 300, 300);
    withStrokes([a, b]);
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="Eraser Tool"]')!.click());
    tap(500, 500); // builds the spatial index
    const recolored = at('a', 20, 20, '#f00');
    withStrokes([recolored, b]);
    withStrokes([recolored, b, at('c', 400, 400)]);
    updates.length = 0;
    tap(25, 20);
    const next = updates[updates.length - 1]?.note.strokesByPage[ids[0]];
    expect(next).toBeDefined();
    expect(next).not.toContain(recolored);
    expect(next!.map((v) => v.id)).toContain('b');
  });
});
