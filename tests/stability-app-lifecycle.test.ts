import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { NoteSaveQueue } from '../src/engine/noteSaveQueue';
import { DEFAULT_SETTINGS, createNewNote, noteToSummary, quireStorage } from '../src/engine/storage';
import { AudioSyncRecorder } from '../src/engine/audio';
import { App } from '../src/app';
import type { NoteDocument } from '../src/types';

interface EditorProps {
  note: NoteDocument;
  recordingState: string;
  onToggleRecording: (id: string) => Promise<string | null>;
  onStopRecording: () => Promise<void>;
  onUpdateNote: (note: NoteDocument, dirty?: string[]) => void;
  onBackToLibrary: () => void;
}
const editor = vi.hoisted(() => ({ props: null as unknown }));
vi.mock('../src/components/NoteEditor', () => ({
  NoteEditor: (props: unknown) => {
    editor.props = props;
    return null;
  },
}));

const makeNote = (title = 'v1'): NoteDocument => ({ ...createNewNote(DEFAULT_SETTINGS, null), title });

describe('NoteSaveQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const setup = () => {
    const write = vi.fn<(note: NoteDocument, dirty?: string[]) => Promise<void>>(async () => {});
    const onError = vi.fn();
    return { write, onError, queue: new NoteSaveQueue(write, onError) };
  };

  it('keeps a pending full save full when a dirty-page save follows it', async () => {
    const { write, queue } = setup();
    const note = makeNote();
    queue.enqueue(note);
    queue.enqueue({ ...note, title: 'v2' }, ['p2']);
    await vi.advanceTimersByTimeAsync(200);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0].title).toBe('v2');
    expect(write.mock.calls[0][1]).toBeUndefined();
  });

  it('merges dirty pages and lets a full save absorb them', async () => {
    const { write, queue } = setup();
    const note = makeNote();
    queue.enqueue(note, ['p1']);
    queue.enqueue(note, ['p2']);
    await queue.flush();
    expect(write.mock.calls[0][1]).toEqual(['p1', 'p2']);
    queue.enqueue(note, ['p1']);
    queue.enqueue(note, undefined, true);
    expect(write.mock.calls[1][1]).toBeUndefined();
  });

  it('retries a failed page together with the newest note version', async () => {
    const { write, onError, queue } = setup();
    const note = makeNote();
    write.mockRejectedValueOnce(new Error('QuotaExceededError'));
    queue.enqueue(note, ['p1'], true);
    queue.enqueue({ ...note, title: 'v2' }, ['p2'], true);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(queue.getPending(note.id)?.title).toBe('v2');

    await vi.advanceTimersByTimeAsync(2_500);
    expect(write).toHaveBeenCalledTimes(3);
    expect(write.mock.calls[2][0].title).toBe('v2');
    expect(write.mock.calls[2][1]).toEqual(['p1']);
    expect(queue.getPending(note.id)).toBeNull();
  });

  it('does not undo a metadata change made while a failed write waits for its retry', async () => {
    const { write, queue } = setup();
    const note = makeNote();
    write.mockRejectedValueOnce(new Error('QuotaExceededError'));
    queue.enqueue(note, ['p1'], true);
    await vi.advanceTimersByTimeAsync(0);
    const { strokesByPage: _s, textBoxesByPage: _t, imagesByPage: _i, ...summary } = note;
    queue.patchMetadata({ ...summary, deletedAt: 123 });
    await queue.flush();
    expect(write.mock.calls[1][0].deletedAt).toBe(123);
    expect(write.mock.calls[1][0].strokesByPage).toBe(note.strokesByPage);
  });

  it('holds edits made while another window owns storage and writes them on resume', async () => {
    const { write, onError, queue } = setup();
    const note = makeNote();
    queue.suspend();
    queue.enqueue(note, ['p1']);
    await vi.advanceTimersByTimeAsync(60_000);
    await queue.flush();
    expect(write).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(queue.pendingNotes()).toEqual([note]);
    queue.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(write.mock.calls[0][1]).toEqual(['p1']);
    expect(queue.pendingNotes()).toEqual([]);
  });

  it('does not write a note back after it was cancelled mid-write', async () => {
    const { write, queue } = setup();
    const note = makeNote();
    write.mockRejectedValueOnce(new Error('gone'));
    queue.enqueue(note, ['p1'], true);
    queue.cancel(note.id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('App lifecycle', () => {
  let root: HTMLDivElement;
  let notes: Map<string, NoteDocument>;
  const editorProps = () => editor.props as EditorProps;
  const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

  const mount = async (lastOpenedNoteId: string | null) => {
    vi.spyOn(quireStorage, 'init').mockResolvedValue();
    vi.spyOn(quireStorage, 'loadSettings').mockResolvedValue({
      ...DEFAULT_SETTINGS,
      hasCompletedOnboarding: true,
      lastOpenedNoteId,
    });
    vi.spyOn(quireStorage, 'loadNoteSummaries').mockImplementation(async () => [...notes.values()].map(noteToSummary));
    vi.spyOn(quireStorage, 'loadAllFolders').mockResolvedValue([]);
    vi.spyOn(quireStorage, 'saveSettings').mockResolvedValue();
    vi.spyOn(quireStorage, 'loadThumbnail').mockResolvedValue(null);
    vi.spyOn(quireStorage, 'loadNote').mockImplementation(async (id) => notes.get(id) ?? null);
    vi.spyOn(quireStorage, 'saveNote').mockImplementation(async (note) => void notes.set(note.id, note));
    render(h(App, null), root);
    await settle(420); // window lock handshake
  };

  beforeEach(() => {
    editor.props = null;
    notes = new Map();
    root = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('scrollTo', () => {});
    window.history.replaceState(null, '', '/');
  });
  afterEach(async () => {
    render(null, root);
    root.remove();
    await settle();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('offers a retry when storage fails at launch', async () => {
    vi.spyOn(quireStorage, 'getStorageHealth').mockRejectedValue(new Error('no estimate'));
    vi.spyOn(quireStorage, 'init').mockResolvedValue();
    vi.spyOn(quireStorage, 'loadNoteSummaries').mockResolvedValue([]);
    vi.spyOn(quireStorage, 'loadAllFolders').mockResolvedValue([]);
    vi.spyOn(quireStorage, 'loadSettings').mockRejectedValue(new Error('IndexedDB unavailable'));
    render(h(App, null), root);
    await settle(420);
    expect(root.textContent).toContain('IndexedDB unavailable');
    expect(root.textContent).toContain('Try Again');
  });

  it('keeps edits made while the microphone starts, and opens it once', async () => {
    const note = makeNote('Lecture');
    notes.set(note.id, note);
    let finishStart = () => {};
    const start = vi.spyOn(AudioSyncRecorder.prototype, 'start').mockImplementation(
      () =>
        new Promise((resolve) => {
          finishStart = () =>
            resolve({
              id: 'aud_1',
              name: 'Recording 1',
              createdAt: 1,
              durationMs: 0,
              mimeType: 'audio/mp4',
              blobKey: 'audio_1',
              segments: [],
            });
        })
    );
    await mount(note.id);
    const starting = editorProps().onToggleRecording(note.id);
    expect(await editorProps().onToggleRecording(note.id)).toBeNull();
    editorProps().onUpdateNote({ ...editorProps().note, title: 'Edited meanwhile' }, [note.pages[0].pageId]);
    await settle();
    finishStart();
    expect(await starting).toBe('aud_1');
    await settle();
    expect(start).toHaveBeenCalledTimes(1);
    expect(editorProps().note.title).toBe('Edited meanwhile');
    expect(notes.get(note.id)?.title).toBe('Edited meanwhile');
    expect(notes.get(note.id)?.audioSessions.map((s) => s.id)).toEqual(['aud_1']);
  });

  it('ignores a note load that finishes after a newer navigation', async () => {
    const slow = makeNote('Slow');
    notes.set(slow.id, slow);
    await mount(null);
    let finishLoad = () => {};
    vi.spyOn(quireStorage, 'loadNote').mockImplementation(
      () => new Promise((resolve) => (finishLoad = () => resolve(slow)))
    );
    root.querySelector<HTMLElement>('.note-card')!.click();
    await settle();
    [...root.querySelectorAll('button')].find((b) => /new note/i.test(b.textContent ?? ''))!.click();
    await settle();
    const created = editorProps().note.id;
    finishLoad();
    await settle();
    expect(created).not.toBe(slow.id);
    expect(editorProps().note.id).toBe(created);
  });

  it('finishes a pending save before pausing storage for another window', async () => {
    const note = makeNote('Lecture');
    notes.set(note.id, note);
    await mount(note.id);
    const order: string[] = [];
    vi.spyOn(quireStorage, 'saveNote').mockImplementation(async () => {
      await settle(30);
      order.push('saved');
    });
    vi.spyOn(quireStorage, 'pauseForLockHandoff').mockImplementation(async () => void order.push('paused'));
    editorProps().onUpdateNote({ ...editorProps().note, title: 'Last stroke' }, [note.pages[0].pageId]);
    const other = new BroadcastChannel('quire-window-lock-v1');
    other.postMessage({ type: 'claim-lock', tabId: 'other-window', ts: Date.now() });
    await settle(120);
    other.close();
    expect(order).toEqual(['saved', 'paused']);
  });
});
