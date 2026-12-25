import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../src/components/ErrorBoundary';
import { registerQuireServiceWorker, type PwaUpdateController } from '../src/engine/pwa';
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

function mockServiceWorker(waitingState: ServiceWorkerState) {
  const container = new EventTarget();
  const waiting = Object.assign(new EventTarget(), { state: waitingState, postMessage: vi.fn() });
  const reg = Object.assign(new EventTarget(), {
    waiting: waiting as typeof waiting | null,
    installing: null,
    active: Object.assign(new EventTarget(), { state: 'activated', postMessage: vi.fn() }) as
      | (EventTarget & { state: string; postMessage: ReturnType<typeof vi.fn> })
      | null,
    update: vi.fn().mockResolvedValue(undefined),
  });
  const sw = Object.assign(container, {
    controller: reg.active,
    ready: Promise.resolve(reg),
    register: vi.fn().mockResolvedValue(reg),
    getRegistration: vi.fn().mockResolvedValue(reg),
  });
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: sw });
  Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'complete' });
  return { sw, reg, waiting };
}

describe('service worker updates', () => {
  let dispose = () => {};
  afterEach(() => {
    dispose();
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, 'serviceWorker');
    Reflect.deleteProperty(document, 'readyState');
  });

  it('reloads when another window already activated the waiting worker', async () => {
    const { waiting } = mockServiceWorker('installed');
    const reload = vi.fn();
    const onUpdate = vi.fn<(c: PwaUpdateController) => void>();
    dispose = registerQuireServiceWorker(onUpdate, { forceProd: true, updateIntervalMs: 0, reload });
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));

    waiting.state = 'activated';
    onUpdate.mock.calls[0][0].applyUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('waits for the storage worker to drain queued saves before reloading', async () => {
    const { sw } = mockServiceWorker('installed');
    const drained = vi.spyOn(quireStorage, 'loadSettings').mockResolvedValue(DEFAULT_SETTINGS);
    const onUpdate = vi.fn<(c: PwaUpdateController) => void>();
    dispose = registerQuireServiceWorker(onUpdate, { forceProd: true, updateIntervalMs: 0 });
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));

    onUpdate.mock.calls[0][0].applyUpdate();
    sw.dispatchEvent(new Event('controllerchange'));
    await vi.waitFor(() => expect(drained).toHaveBeenCalledTimes(1));
  });

  it('asks again instead of reloading when activation finishes long after the tap', async () => {
    const { sw } = mockServiceWorker('installed');
    const reload = vi.fn();
    const onUpdate = vi.fn<(c: PwaUpdateController) => void>();
    dispose = registerQuireServiceWorker(onUpdate, { forceProd: true, updateIntervalMs: 0, reload });
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));

    const now = Date.now();
    onUpdate.mock.calls[0][0].applyUpdate();
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    sw.dispatchEvent(new Event('controllerchange'));
    expect(reload).not.toHaveBeenCalled();
    expect(onUpdate).toHaveBeenCalledTimes(2);
    onUpdate.mock.calls[1][0].applyUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('still warms offline assets when the first install outlasts the idle delay', async () => {
    const { sw, reg } = mockServiceWorker('installed');
    const active = reg.active!;
    reg.waiting = null;
    reg.active = null;
    sw.controller = null;
    let becomeReady: (ready: typeof reg) => void = () => {};
    sw.ready = new Promise((resolve) => {
      becomeReady = resolve;
    });
    vi.stubGlobal('requestIdleCallback', (cb: () => void) => cb());
    dispose = registerQuireServiceWorker(() => {}, { forceProd: true, updateIntervalMs: 0 });
    await vi.waitFor(() => expect(reg.update).toHaveBeenCalled());

    reg.active = active;
    becomeReady(reg);
    await vi.waitFor(() =>
      expect(active.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'WARM_TIER2' }))
    );
    vi.unstubAllGlobals();
  });
});
