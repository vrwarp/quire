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
  vi.stubGlobal(
    'ResizeObserver',
    class {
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
});
