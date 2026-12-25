import { readFileSync } from 'node:fs';
import { h, render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../src/components/ErrorBoundary';
import { LibrarySidebar } from '../src/components/LibrarySidebar';
import { checkForPwaUpdate, registerQuireServiceWorker, type PwaUpdateController } from '../src/engine/pwa';
import { DEFAULT_SETTINGS, quireStorage } from '../src/engine/storage';
import type { Folder } from '../src/types';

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

  it('retries a failed registration when the connection comes back', async () => {
    const { sw } = mockServiceWorker('installed');
    sw.register.mockRejectedValueOnce(new TypeError('Load failed'));
    const onUpdate = vi.fn<(c: PwaUpdateController) => void>();
    dispose = registerQuireServiceWorker(onUpdate, { forceProd: true, updateIntervalMs: 0 });
    await new Promise((r) => setTimeout(r, 0));
    expect(sw.register).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(sw.register).toHaveBeenCalledTimes(2);
  });

  it('reports updates as unsupported when the browser blocks service workers', async () => {
    const { sw } = mockServiceWorker('installed');
    sw.getRegistration.mockRejectedValue(new DOMException('denied', 'SecurityError'));
    expect(await checkForPwaUpdate()).toBe('unsupported');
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

describe('share target hand-off', () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubCaches = (files: Record<string, string>) => {
    const store = new Map(Object.entries(files));
    vi.stubGlobal('caches', {
      has: async () => true,
      open: async () => ({
        keys: async () => [...store.keys()],
        match: async (key: string) =>
          store.has(key)
            ? {
                headers: new Headers({ 'X-Quire-File-Name': encodeURIComponent(store.get(key)!) }),
                blob: async () => new Blob(['x']),
              }
            : undefined,
        delete: async (key: string) => store.delete(key),
      }),
    });
    return store;
  };

  it('imports every staged file once, including ones left by an earlier launch', async () => {
    vi.resetModules();
    const { attachOsFileHandlers } = await import('../src/engine/pwa');
    const store = stubCaches({ '/__shared_file__-a': 'a.pdf', '/__shared_file__-b': 'b.pdf' });
    window.history.replaceState(null, '', '/#/note/n1');
    const names: string[] = [];
    attachOsFileHandlers((f) => names.push(f.name));
    attachOsFileHandlers((f) => names.push(f.name)); // re-attached by the app when its callback changes
    await vi.waitFor(() => expect(store.size).toBe(0));
    await new Promise((r) => setTimeout(r, 0));
    expect(names).toEqual(['a.pdf', 'b.pdf']);
    expect(window.location.hash).toBe('#/note/n1');
  });

  it('imports the remaining files when one staged entry cannot be read', async () => {
    vi.resetModules();
    const { attachOsFileHandlers } = await import('../src/engine/pwa');
    stubCaches({ '/__shared_file__-a': 'a.pdf', '/__shared_file__-b': 'b.pdf' });
    const cache = await caches.open('any');
    const match = cache.match.bind(cache);
    vi.stubGlobal('caches', {
      has: async () => true,
      open: async () => ({
        ...cache,
        match: async (key: string) => {
          if (key.endsWith('-a')) throw new Error('unreadable');
          return match(key);
        },
      }),
    });
    window.history.replaceState(null, '', '/');
    const names: string[] = [];
    attachOsFileHandlers((f) => names.push(f.name));
    await vi.waitFor(() => expect(names).toEqual(['b.pdf']));
  });

  it('tells the user when the service worker could not store the shared file', async () => {
    vi.resetModules();
    const { attachOsFileHandlers } = await import('../src/engine/pwa');
    stubCaches({});
    window.history.replaceState(null, '', '/?shared=failed');
    const onError = vi.fn();
    attachOsFileHandlers(() => {}, onError);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('');
  });
});

describe('LibrarySidebar folders', () => {
  const folder = (id: string, parentId: string | null): Folder => ({
    id,
    name: `Folder ${id}`,
    parentId,
    color: '#000',
    createdAt: 1,
    deletedAt: null,
  });
  const mount = (root: HTMLElement, folders: Folder[], onCreateFolder = vi.fn()) => {
    const noop = () => {};
    render(
      h(LibrarySidebar, {
        collapsed: false,
        notes: [],
        folders,
        filter: { kind: 'all' },
        searchQuery: '',
        themeMode: 'system',
        onCycleTheme: noop,
        onSearchChange: noop,
        onSelectFilter: noop,
        onNewNote: noop,
        onTriggerPdfImport: noop,
        onCreateFolder,
        onRenameFolder: noop,
        onDeleteFolder: noop,
        onMoveNoteToFolder: noop,
        onOpenSettings: noop,
      }),
      root
    );
    return onCreateFolder;
  };

  it('does not create a folder inside a parent that has been deleted', async () => {
    const root = document.body.appendChild(document.createElement('div'));
    const onCreate = mount(root, [folder('p', null)]);
    root.querySelector<HTMLButtonElement>('#btn-add-folder')!.click();
    await vi.waitFor(() => expect(root.querySelector('select')).not.toBeNull());
    const select = root.querySelector('select')!;
    select.value = 'p';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const input = root.querySelector<HTMLInputElement>('#input-new-folder-name')!;
    input.value = 'New';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    mount(root, [], onCreate);
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(onCreate).toHaveBeenCalledWith('New', null, expect.any(String));
  });

  it('lists orphaned, cyclic and over-nested folders exactly once', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const chain = ['1', '2', '3', '4', '5', '6'].map((id, i) => folder(id, i ? String(i) : null));
    mount(root, [
      ...chain,
      folder('orphan', 'gone'),
      folder('kid', 'orphan'),
      folder('x', 'y'),
      folder('y', 'x'),
      folder('self', 'self'),
    ]);
    const names = [...root.querySelectorAll('[role="button"]')].map(
      (el) => el.querySelector('span:not(.folder-dot)')!.textContent
    );
    expect(names.sort()).toEqual(
      ['1', '2', '3', '4', '5', '6', 'kid', 'orphan', 'self', 'x', 'y'].map((id) => `Folder ${id}`)
    );
  });
});

describe('boot recovery (theme-init.js)', () => {
  it('offers a reload button when the app bundle keeps failing to load', () => {
    document.body.innerHTML = '<div id="app"></div>';
    sessionStorage.setItem('quire-boot-retry-at', String(Date.now()));
    new Function(readFileSync('public/theme-init.js', 'utf8'))();
    const script = document.createElement('script');
    script.type = 'module';
    document.body.appendChild(script);
    script.dispatchEvent(new Event('error'));
    expect(document.querySelector('#app button')?.textContent).toContain('could not load');
  });

  it('does not auto-reload when the one-reload guard cannot be stored', () => {
    document.body.innerHTML = '<div id="app"></div>';
    sessionStorage.clear();
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    new Function(readFileSync('public/theme-init.js', 'utf8'))();
    const script = document.createElement('script');
    script.type = 'module';
    document.body.appendChild(script);
    script.dispatchEvent(new Event('error'));
    expect(setItem).toHaveBeenCalled();
    // A button rather than a reload, which could otherwise repeat forever
    expect(document.querySelector('#app button')?.textContent).toContain('could not load');
  });
});
