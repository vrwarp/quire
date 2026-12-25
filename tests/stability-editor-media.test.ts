import { h, render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoteEditor } from '../src/components/NoteEditor';
import { DEFAULT_SETTINGS, createNewNote, quireStorage } from '../src/engine/storage';
import type { AudioSession, NoteDocument } from '../src/types';

/** Stand-in for the one <audio> element the editor owns (jsdom implements no playback). */
class FakeAudio {
  static last: FakeAudio | null = null;
  dataset: Record<string, string> = {};
  src = '';
  paused = true;
  error: unknown = null;
  currentTime = 0;
  duration = 60;
  playbackRate = 1;
  playError: Error | null = null;
  onended: (() => void) | null = null;
  onpause: (() => void) | null = null;
  onplay: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeAudio.last = this;
    this.playError = FakeAudio.nextPlayError;
  }
  static nextPlayError: Error | null = null;
  async play() {
    if (this.playError) throw this.playError;
    this.paused = false;
    this.onplay?.();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.onpause?.();
  }
}

const session = (id: string, name: string): AudioSession => ({
  id,
  name,
  createdAt: 1,
  durationMs: 60_000,
  mimeType: 'audio/mp4',
  blobKey: `audio_${id}`,
  segments: [],
});

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

let host: HTMLDivElement;
let note: NoteDocument;
let toasts: string[];
let updates: NoteDocument[];
let dirty: Array<string[] | undefined>;
let props: Record<string, unknown>;

const draw = () => render(h(NoteEditor as never, { ...props, note } as never), host);
/** First render, then past Preact's 100 ms frame timeout so that mount effects have run. */
const mount = async () => {
  draw();
  await tick(130);
};
const button = (label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
  FakeAudio.last = null;
  FakeAudio.nextPlayError = null;
  toasts = [];
  updates = [];
  dirty = [];
  note = createNewNote(DEFAULT_SETTINGS, null);
  note.audioSessions = [session('a', 'Rec A'), session('b', 'Rec B')];
  props = {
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
    onUpdateNote: (next: NoteDocument, dirtyPageIds?: string[]) => {
      updates.push(next);
      dirty.push(dirtyPageIds);
      note = next;
      draw();
    },
    onUpdateSettings: () => {},
    onOpenPageManager: () => {},
    onOpenExport: () => {},
    onToast: (msg: string) => toasts.push(msg),
    jumpToPageRequest: null,
    onClearJumpRequest: () => {},
  };
  vi.spyOn(quireStorage, 'loadBlob').mockResolvedValue(new Uint8Array([1, 2, 3]));
  vi.spyOn(quireStorage, 'deleteBlob').mockResolvedValue();
  vi.spyOn(quireStorage, 'saveBlob').mockResolvedValue();
  vi.spyOn(quireStorage, 'loadNoteSummaries').mockResolvedValue([]);
});

afterEach(() => {
  render(null, host);
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('audio playback state', () => {
  it('does not report playing when play() is rejected', async () => {
    FakeAudio.nextPlayError = Object.assign(new Error('no gesture'), { name: 'NotAllowedError' });
    await mount();
    button('Play audio').click();
    await tick();
    expect(button('Play audio')).toBeTruthy();
    expect(button('Pause audio')).toBeNull();
    expect(toasts).toHaveLength(1);
  });

  it('follows a pause that the system triggered', async () => {
    await mount();
    button('Play audio').click();
    await tick();
    expect(button('Pause audio')).toBeTruthy();
    FakeAudio.last!.pause();
    await tick();
    expect(button('Play audio')).toBeTruthy();
  });

  it('never starts audio that finishes loading after the note was closed', async () => {
    let finish!: (bytes: Uint8Array) => void;
    vi.mocked(quireStorage.loadBlob).mockReturnValue(new Promise((r) => (finish = r)));
    await mount();
    button('Play audio').click();
    await tick();
    render(null, host);
    finish(new Uint8Array([1]));
    await tick();
    expect(FakeAudio.last!.paused).toBe(true);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('never plays a recording that was deleted while it was loading', async () => {
    let finish!: (bytes: Uint8Array) => void;
    vi.mocked(quireStorage.loadBlob).mockReturnValue(new Promise((r) => (finish = r)));
    await mount();
    button('Play audio').click();
    await tick();
    button('Delete audio recording').click();
    await tick();
    finish(new Uint8Array([1]));
    await tick();
    expect(FakeAudio.last!.paused).toBe(true);
    expect(FakeAudio.last!.src).toBe('');
  });
});

describe('deleting a recording', () => {
  it('keeps the audio file while another note (a conflict copy) still uses it', async () => {
    vi.mocked(quireStorage.loadNoteSummaries).mockResolvedValue([
      { ...note, id: 'conflict-copy', audioSessions: [session('a', 'Rec A')] },
    ] as never);
    await mount();
    button('Delete audio recording').click();
    await tick();
    expect(note.audioSessions.map((s) => s.id)).toEqual(['b']);
    expect(quireStorage.deleteBlob).not.toHaveBeenCalled();
    button('Delete audio recording').click();
    await tick();
    expect(quireStorage.deleteBlob).toHaveBeenCalledWith('audio_b');
  });
});

describe('inserting an image', () => {
  const pick = () => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'x.png', { type: 'image/png' })] });
    Object.defineProperty(input, 'value', { value: '', writable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  it('reports a failed save and leaves the note alone', async () => {
    vi.mocked(quireStorage.saveBlob).mockRejectedValue(new Error('Quota exceeded'));
    await mount();
    pick();
    await tick();
    expect(updates).toHaveLength(0);
    expect(toasts[0]).toContain('Quota exceeded');
  });

  it('names the page it changed, so a stroke saved right after cannot drop it', async () => {
    await mount();
    pick();
    await tick();
    expect(updates).toHaveLength(1);
    expect(dirty[0]).toEqual([note.pages[0].pageId]);
  });

  it('does not save a stale note when the image lands after the note was closed', async () => {
    let finish!: () => void;
    vi.mocked(quireStorage.saveBlob).mockReturnValue(new Promise<void>((r) => (finish = r)));
    await mount();
    pick();
    render(null, host);
    finish();
    await tick();
    expect(updates).toHaveLength(0);
    expect(quireStorage.deleteBlob).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveLength(1);
  });
});

describe('recording and playback together', () => {
  it('stops playback when a recording starts', async () => {
    props.onToggleRecording = async () => {
      note = { ...note, audioSessions: [...note.audioSessions, session('c', 'Rec C')] };
      props = { ...props, recordingState: 'recording', recordingNoteId: note.id };
      draw();
      return 'c';
    };
    await mount();
    button('Play audio').click();
    await tick();
    expect(FakeAudio.last!.paused).toBe(false);
    button('Record Audio').click();
    await tick();
    expect(FakeAudio.last!.paused).toBe(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });
});

describe('switching recordings', () => {
  it('stops the previous recording when another one is selected', async () => {
    await mount();
    button('Play audio').click();
    await tick();
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Select audio recording"]')!;
    select.value = 'b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(FakeAudio.last!.paused).toBe(true);
    expect(button('Play audio')).toBeTruthy();
    button('Play audio').click();
    await tick();
    expect(quireStorage.loadBlob).toHaveBeenLastCalledWith('audio_b');
    expect(FakeAudio.last!.dataset.sessionId).toBe('b');
  });

  it('still plays when the selected recording vanished from the note', async () => {
    await mount();
    note = { ...note, audioSessions: [session('b', 'Rec B')] };
    draw();
    await tick();
    button('Play audio').click();
    await tick();
    expect(FakeAudio.last?.dataset.sessionId).toBe('b');
  });
});

describe('unreadable recordings', () => {
  it('reports a missing or unreadable audio file instead of doing nothing', async () => {
    await mount();
    vi.mocked(quireStorage.loadBlob).mockResolvedValueOnce(null);
    button('Play audio').click();
    await tick();
    expect(toasts).toHaveLength(1);
    vi.mocked(quireStorage.loadBlob).mockRejectedValueOnce(new Error('worker gone'));
    button('Play audio').click();
    await tick();
    expect(toasts[1]).toContain('worker gone');
    vi.mocked(quireStorage.loadBlob).mockRejectedValueOnce(new Error('worker gone'));
    button('Download audio').click();
    await tick();
    expect(toasts[2]).toContain('worker gone');
    expect(button('Play audio')).toBeTruthy();
  });
});

describe('repeated taps on the recording controls', () => {
  it('starts and stops only once while the previous tap is still in flight', async () => {
    let started!: (id: string | null) => void;
    const onToggleRecording = vi.fn(() => new Promise<string | null>((r) => (started = r)));
    props.onToggleRecording = onToggleRecording;
    await mount();
    button('Record Audio').click();
    button('Record Audio').click();
    expect(onToggleRecording).toHaveBeenCalledTimes(1);
    started(null);
    await tick();

    let stopped!: () => void;
    const onStopRecording = vi.fn(() => new Promise<void>((r) => (stopped = r)));
    props = { ...props, onStopRecording, recordingState: 'recording', recordingNoteId: note.id };
    draw();
    await tick();
    const stop = host.querySelector<HTMLButtonElement>('#btn-stop-recording')!;
    stop.click();
    stop.click();
    expect(onStopRecording).toHaveBeenCalledTimes(1);
    stopped();
    await tick();
    button('Record Audio').click();
    expect(onToggleRecording).toHaveBeenCalledTimes(2);
  });
});

describe('dim curtain', () => {
  it('says so when the recording was interrupted behind it', async () => {
    props = { ...props, recordingState: 'recording', recordingNoteId: note.id };
    await mount();
    button('Dim screen while recording').click();
    await tick();
    const curtain = () => host.querySelector('.oled-dim-curtain');
    expect(curtain()!.textContent).toContain('Recording audio safely');
    props = { ...props, recordingState: 'paused' };
    draw();
    expect(curtain()!.textContent).not.toContain('safely');
    expect(curtain()!.textContent).toContain('PAUSED');
    props = { ...props, recordingState: 'idle', recordingNoteId: null };
    draw();
    expect(curtain()).toBeNull();
  });
});

describe('lasso selection', () => {
  it('keeps the lifted ink on the overlay after a zoom, and lets go when undo removes it', async () => {
    const sent: Array<{ type: string; liftedStrokes?: unknown[]; zoom?: number }> = [];
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal(
      'Worker',
      class {
        postMessage(msg: { type: string }) {
          sent.push(msg);
        }
        terminate() {}
        addEventListener() {}
        removeEventListener() {}
      }
    );
    (HTMLCanvasElement.prototype as unknown as Record<string, unknown>).transferControlToOffscreen =
      () => ({});
    const pageId = note.pages[0].pageId;
    const points = [50, 60].map((v) => ({ x: v, y: v, pressure: 0.5, tiltX: 0, tiltY: 0, dtMs: 0 }));
    note.strokesByPage = {
      [pageId]: [
        {
          id: 'str1',
          pageId,
          tool: 'pen',
          color: '#18181b',
          width: 2,
          points: points as never,
          bbox: { minX: 48, minY: 48, maxX: 62, maxY: 62 },
        },
      ],
    };
    await mount();
    host.querySelector<HTMLButtonElement>('#tool-lasso')!.click();
    await tick();
    const slot = host.querySelector<HTMLElement>(`[data-page-id="${pageId}"]`)!;
    const fire = (type: string, x: number, y: number) =>
      slot.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y, buttons: 1 })
      );
    fire('pointerdown', 5, 5);
    await tick(); // Real input events are separated by a render
    fire('pointermove', 60, 5);
    fire('pointermove', 60, 60);
    fire('pointermove', 5, 60);
    fire('pointerup', 5, 60);
    await tick();
    expect(host.querySelector('.lasso-actions')).toBeTruthy();

    button('Zoom In').click();
    await tick(130);
    const wet = sent.filter((m) => m.type === 'clear' || m.type === 'lasso-overlay');
    expect(wet[wet.length - 1].type).toBe('lasso-overlay');
    expect(wet[wet.length - 1].liftedStrokes).toHaveLength(1);

    note = { ...note, strokesByPage: { [pageId]: [] } };
    draw();
    await tick(130);
    expect(host.querySelector('.lasso-actions')).toBeNull();
  });
});

describe('a failing stop', () => {
  it('is reported and can be retried', async () => {
    const onStopRecording = vi.fn(async () => {
      throw new Error('flush failed');
    });
    props = { ...props, onStopRecording, recordingState: 'recording', recordingNoteId: note.id };
    await mount();
    const stop = host.querySelector<HTMLButtonElement>('#btn-stop-recording')!;
    stop.click();
    await tick();
    expect(toasts[0]).toContain('flush failed');
    stop.click();
    expect(onStopRecording).toHaveBeenCalledTimes(2);
  });
});
