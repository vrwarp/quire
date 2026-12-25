import { File as NodeFile } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerQuireServiceWorker } from '../src/engine/pwa';

describe('Tier-2 warm-up scheduling', () => {
  const origServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  const origReadyState = Object.getOwnPropertyDescriptor(document, 'readyState');
  let dispose: (() => void) | null = null;

  afterEach(() => {
    dispose?.();
    dispose = null;
    vi.unstubAllGlobals();
    if (origServiceWorker) Object.defineProperty(navigator, 'serviceWorker', origServiceWorker);
    else Reflect.deleteProperty(navigator, 'serviceWorker');
    if (origReadyState) Object.defineProperty(document, 'readyState', origReadyState);
    else Reflect.deleteProperty(document, 'readyState');
  });

  it('waits for the first install to activate instead of dropping the warm-up', async () => {
    const active = { postMessage: vi.fn() };
    const reg = {
      active: null as typeof active | null,
      installing: null,
      waiting: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn(),
    };
    let activate!: () => void;
    const ready = new Promise((resolve) => {
      activate = () => {
        reg.active = active;
        resolve(reg);
      };
    });
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'complete' });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: null, ready, register: vi.fn().mockResolvedValue(reg), addEventListener: vi.fn() },
    });
    const idle = vi.fn((cb: () => void) => cb());
    vi.stubGlobal('requestIdleCallback', idle);

    dispose = registerQuireServiceWorker(vi.fn(), { forceProd: true, updateIntervalMs: 0 });
    await vi.waitFor(() => expect(reg.update).toHaveBeenCalled());
    expect(idle).not.toHaveBeenCalled();

    activate();
    await vi.waitFor(() => expect(active.postMessage).toHaveBeenCalledTimes(1));
    const msg = active.postMessage.mock.calls[0][0] as { type: string; urls: string[] };
    expect(msg.type).toBe('WARM_TIER2');
    expect(msg.urls.some((u) => u.includes('pdfium'))).toBe(true);
    expect(msg.urls.some((u) => u.endsWith('fonts/DejaVuSans.ttf'))).toBe(true);
  });
});

type SwListener = (event: Record<string, unknown>) => void;
type RouteHandler = (options: { url: URL; request: object }) => Promise<Response>;

describe('Service worker caching tiers', () => {
  const origin = 'https://app.test';
  const manifest = [
    { url: 'index.html', revision: '1' },
    { url: 'assets/index-abc.js', revision: null },
    { url: 'assets/exportEngine-AX7-H7R-.js', revision: null },
    { url: 'assets/export.worker-BoadN95z.js', revision: null },
  ];
  const exportUrls = [
    `${origin}/quire/assets/exportEngine-AX7-H7R-.js`,
    `${origin}/quire/assets/export.worker-BoadN95z.js`,
  ];

  async function loadServiceWorker(
    active: object | null,
    waiting: object | null = null,
    onKeys?: (registration: { installing: object | null }, store: Map<string, Response>) => void
  ) {
    vi.resetModules();
    const precached: Array<{ url: string }> = [];
    const listeners = new Map<string, SwListener[]>();
    const store = new Map<string, Response>();
    const fetchMock = vi.fn(async () => new Response('x'));
    vi.doMock('workbox-core', () => ({ clientsClaim: vi.fn() }));
    vi.doMock('workbox-precaching', () => ({
      cleanupOutdatedCaches: vi.fn(),
      precacheAndRoute: (entries: Array<{ url: string }>) => precached.push(...entries),
    }));
    const routes: Array<{ match: (o: { url: URL; request: object }) => boolean; handler: RouteHandler }> = [];
    vi.doMock('workbox-routing', () => ({
      registerRoute: (match: (o: { url: URL; request: object }) => boolean, handler: RouteHandler) =>
        routes.push({ match, handler }),
    }));
    vi.doMock('workbox-strategies', () => ({
      StaleWhileRevalidate: class {},
      CacheFirst: class {
        handleAll({ url }: { url: URL }) {
          const response = (async () => {
            const resp = store.get(url.href) ?? (await fetchMock());
            store.set(url.href, resp);
            return resp;
          })();
          return [response, response];
        }
      },
    }));
    const registration = {
      active,
      waiting,
      installing: null as object | null,
      scope: `${origin}/quire/`,
    };
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('caches', {
      open: async () => ({
        match: async (u: string) => store.get(u),
        put: async (u: string, r: Response) => void store.set(u, r),
        keys: async () => {
          onKeys?.(registration, store);
          return [...store.keys()].map((url) => ({ url }));
        },
        delete: async (r: { url: string }) => store.delete(r.url),
      }),
    });
    vi.stubGlobal('self', {
      __WB_MANIFEST: manifest,
      location: new URL(`${origin}/quire/sw.js`),
      registration,
      addEventListener: (type: string, cb: SwListener) =>
        listeners.set(type, [...(listeners.get(type) ?? []), cb]),
    });
    await import('../src/sw');
    const emit = async (type: string, event: Record<string, unknown> = {}) => {
      const pending: unknown[] = [];
      for (const cb of listeners.get(type) ?? []) {
        cb({ ...event, waitUntil: (p: unknown) => pending.push(p) });
      }
      await Promise.all(pending);
    };
    const request = (href: string) => {
      const options = { url: new URL(href), request: { method: 'GET' } };
      return routes.find((r) => r.match(options))!.handler(options);
    };
    return { precached, store, fetchMock, emit, request };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('workbox-core');
    vi.doUnmock('workbox-precaching');
    vi.doUnmock('workbox-routing');
    vi.doUnmock('workbox-strategies');
    vi.resetModules();
  });

  it('defers the export chunks on first install and still caches them on warm-up', async () => {
    const sw = await loadServiceWorker(null);
    expect(sw.precached.map((e) => e.url)).toEqual(['index.html', 'assets/index-abc.js']);

    await sw.emit('install');
    expect(sw.fetchMock).not.toHaveBeenCalled();

    const pdfium = `${origin}/quire/assets/pdfium-1.wasm`;
    await sw.emit('message', { data: { type: 'WARM_TIER2', urls: [pdfium] } });
    expect([...sw.store.keys()].sort()).toEqual([...exportUrls, pdfium].sort());

    await sw.emit('message', { data: { type: 'WARM_TIER2', urls: [pdfium] } });
    expect(sw.fetchMock).toHaveBeenCalledTimes(3);
  });

  it('caches the export chunks before an update can take over', async () => {
    const sw = await loadServiceWorker({});
    await sw.emit('install');
    expect([...sw.store.keys()].sort()).toEqual([...exportUrls].sort());
  });

  it('downloads a Tier-2 file once when the warm-up and the PDF workers want it together', async () => {
    const sw = await loadServiceWorker(null);
    const pdfium = `${origin}/quire/assets/pdfium-1.wasm`;
    await sw.emit('message', { data: { type: 'WARM_TIER2', urls: [] } });
    sw.fetchMock.mockClear();

    const warm = sw.emit('message', { data: { type: 'WARM_TIER2', urls: [pdfium] } });
    await vi.waitFor(() => expect(sw.fetchMock).toHaveBeenCalled());
    await Promise.all([warm, sw.request(pdfium), sw.request(pdfium)]);
    expect(sw.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('downloads a Tier-2 file once when several workers ask with no warm-up running', async () => {
    const sw = await loadServiceWorker(null);
    const pdfium = `${origin}/quire/assets/pdfium-1.wasm`;
    await Promise.all([sw.request(pdfium), sw.request(pdfium), sw.request(pdfium)]);
    expect(sw.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('drops Tier-2 files of earlier releases, but not while an update is pending', async () => {
    const pdfium = `${origin}/quire/assets/pdfium-2.wasm`;
    const old = `${origin}/quire/assets/pdfium-1.wasm`;
    const warm = { data: { type: 'WARM_TIER2', urls: [pdfium] } };

    const pending = await loadServiceWorker({}, {});
    pending.store.set(old, new Response('old'));
    await pending.emit('message', warm);
    expect(pending.store.has(old)).toBe(true);

    const current = await loadServiceWorker({});
    current.store.set(old, new Response('old'));
    await current.emit('message', warm);
    expect([...current.store.keys()].sort()).toEqual([...exportUrls, pdfium].sort());
  });

  it('keeps the files of an update that starts installing while old entries are listed', async () => {
    const fresh = `${origin}/quire/assets/exportEngine-NEW.js`;
    const sw = await loadServiceWorker({}, null, (registration, store) => {
      registration.installing = {};
      store.set(fresh, new Response('new'));
    });
    await sw.emit('message', { data: { type: 'WARM_TIER2', urls: [] } });
    expect(sw.store.has(fresh)).toBe(true);
  });

  it('stages a shared file byte for byte without reading it into memory first', async () => {
    const sw = await loadServiceWorker({});
    // Node's Response only accepts Node's own Blob/File, not jsdom's.
    vi.stubGlobal('File', NodeFile);
    const file = new NodeFile(['%PDF-1.7 shared'], 'n o.pdf', { type: 'application/pdf' });
    const read = vi.spyOn(file, 'arrayBuffer');
    let response!: Promise<Response>;
    await sw.emit('fetch', {
      request: {
        method: 'POST',
        url: `${origin}/quire/?share-target=1`,
        formData: async () => ({ getAll: () => [file] }),
      },
      respondWith: (r: Promise<Response>) => (response = r),
    });
    expect((await response).status).toBe(303);
    const staged = [...sw.store].find(([k]) => k.startsWith(`${origin}/quire/__shared_file__-`))![1];
    expect(staged.headers.get('Content-Type')).toBe('application/pdf');
    expect(staged.headers.get('X-Quire-File-Name')).toBe('n%20o.pdf');
    expect(await staged.text()).toBe('%PDF-1.7 shared');
    expect(read).not.toHaveBeenCalled();
  });
});
