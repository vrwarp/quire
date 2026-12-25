import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoteSaveQueue } from '../src/engine/noteSaveQueue';
import { DEFAULT_SETTINGS, createNewNote } from '../src/engine/storage';
import type { NoteDocument } from '../src/types';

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
