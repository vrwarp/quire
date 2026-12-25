import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../src/components/ErrorBoundary';
import { DEFAULT_SETTINGS, quireStorage } from '../src/engine/storage';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('ErrorBoundary recovery', () => {
  it('forgets the crashing note before reloading so launch does not restore it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(quireStorage, 'loadSettings').mockResolvedValue({
      ...DEFAULT_SETTINGS,
      lastOpenedNoteId: 'note_bad',
    });
    const save = vi.spyOn(quireStorage, 'saveSettings').mockResolvedValue();
    window.history.replaceState(null, '', '/#/note/note_bad');

    const Crash = () => {
      throw new Error('corrupt note');
    };
    const root = document.createElement('div');
    document.body.appendChild(root);
    render(h(ErrorBoundary, null, h(Crash, null)), root);
    await vi.waitFor(() => expect(root.textContent).toContain('corrupt note'));

    const button = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Reload Quire');
    button!.click();

    await vi.waitFor(() => expect(window.location.hash).toBe(''));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ lastOpenedNoteId: null }));
  });
});
