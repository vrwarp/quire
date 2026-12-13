import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkForPwaUpdate, registerQuireServiceWorker, type PwaUpdateController } from '../src/engine/pwa';

type ListenerMap = Map<string, Set<EventListener>>;

function createEventTarget() {
  const listeners: ListenerMap = new Map();
  return {
    addEventListener(type: string, cb: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: EventListener) {
      listeners.get(type)?.delete(cb);
    },
    emit(type: string) {
      for (const cb of Array.from(listeners.get(type) ?? [])) {
        cb(new Event(type));
      }
    },
  };
}

function createMockWorker(initialState: ServiceWorkerState = 'installing') {
  const target = createEventTarget();
  const worker = {
    state: initialState,
    postMessage: vi.fn(),
    addEventListener: target.addEventListener,
    removeEventListener: target.removeEventListener,
    setState(next: ServiceWorkerState) {
      worker.state = next;
      target.emit('statechange');
    },
  };
  return worker;
}

function createMockRegistration() {
  const target = createEventTarget();
  const reg = {
    waiting: null as ReturnType<typeof createMockWorker> | null,
    installing: null as ReturnType<typeof createMockWorker> | null,
    active: createMockWorker('activated'),
    update: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    addEventListener: target.addEventListener,
    removeEventListener: target.removeEventListener,
    emitUpdateFound() {
      target.emit('updatefound');
    },
  };
  return reg;
}

describe('PWA Service Worker update lifecycle', () => {
  let cleanups: Array<() => void> = [];
  let swContainerTarget: ReturnType<typeof createEventTarget>;
  let mockReg: ReturnType<typeof createMockRegistration>;
  let registerSpy: ReturnType<typeof vi.fn>;
  let getRegistrationSpy: ReturnType<typeof vi.fn>;
  let origReadyState: PropertyDescriptor | undefined;
  let origVisibilityState: PropertyDescriptor | undefined;
  let origOnLine: PropertyDescriptor | undefined;
  let origServiceWorker: PropertyDescriptor | undefined;

  const setReadyState = (value: DocumentReadyState) => {
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => value });
  };
  const setVisibilityState = (value: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
  };
  const setOnLine = (value: boolean) => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => value });
  };

  beforeEach(() => {
    cleanups = [];
    origReadyState = Object.getOwnPropertyDescriptor(document, 'readyState');
    origVisibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    origOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    origServiceWorker = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

    swContainerTarget = createEventTarget();
    mockReg = createMockRegistration();
    registerSpy = vi.fn().mockResolvedValue(mockReg);
    getRegistrationSpy = vi.fn().mockResolvedValue(mockReg);

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: createMockWorker('activated'),
        register: registerSpy,
        getRegistration: getRegistrationSpy,
        addEventListener: swContainerTarget.addEventListener,
        removeEventListener: swContainerTarget.removeEventListener,
      },
    });

    setReadyState('complete');
    setVisibilityState('visible');
    setOnLine(true);
  });

  afterEach(() => {
    for (const fn of cleanups) fn();
    if (origReadyState) Object.defineProperty(document, 'readyState', origReadyState);
    if (origVisibilityState) Object.defineProperty(document, 'visibilityState', origVisibilityState);
    if (origOnLine) Object.defineProperty(navigator, 'onLine', origOnLine);
    if (origServiceWorker) {
      Object.defineProperty(navigator, 'serviceWorker', origServiceWorker);
    }
    vi.restoreAllMocks();
  });

  it('registers immediately with updateViaCache: none when document is already loaded', async () => {
    setReadyState('complete');
    const onUpdate = vi.fn();
    cleanups.push(
      registerQuireServiceWorker(onUpdate, { forceProd: true, updateIntervalMs: 0 })
    );

    expect(registerSpy).toHaveBeenCalledTimes(1);
    expect(registerSpy).toHaveBeenCalledWith(expect.stringMatching(/sw\.js$/), {
      updateViaCache: 'none',
    });

    await vi.waitFor(() => {
      expect(mockReg.update).toHaveBeenCalledTimes(1);
    });
  });

  it('waits for window load when document is still loading', async () => {
    setReadyState('interactive');
    const onUpdate = vi.fn();
    cleanups.push(
      registerQuireServiceWorker(onUpdate, { forceProd: true, updateIntervalMs: 0 })
    );

    expect(registerSpy).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('load'));
    expect(registerSpy).toHaveBeenCalledTimes(1);
  });

  it('notifies immediately when a waiting worker exists and reloads on controllerchange', async () => {
    const waiting = createMockWorker('installed');
    mockReg.waiting = waiting;
    const reload = vi.fn();
    let controller: PwaUpdateController | null = null;

    cleanups.push(
      registerQuireServiceWorker(
        (ctrl) => {
          controller = ctrl;
        },
        { forceProd: true, updateIntervalMs: 0, reload }
      )
    );

    await vi.waitFor(() => {
      expect(controller).not.toBeNull();
    });

    controller!.applyUpdate();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(reload).not.toHaveBeenCalled();

    swContainerTarget.emit('controllerchange');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('detects updates via updatefound and on PWA resume (visibilitychange / pageshow / online)', async () => {
    const onUpdate = vi.fn();
    cleanups.push(
      registerQuireServiceWorker(onUpdate, {
        forceProd: true,
        updateIntervalMs: 0,
        minCheckIntervalMs: 0,
      })
    );

    await vi.waitFor(() => {
      expect(mockReg.update).toHaveBeenCalledTimes(1);
    });

    // Simulate returning to a suspended iPadOS PWA
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('online'));

    await vi.waitFor(() => {
      expect(mockReg.update).toHaveBeenCalledTimes(4);
    });

    const installing = createMockWorker('installing');
    mockReg.installing = installing;
    mockReg.emitUpdateFound();
    expect(onUpdate).not.toHaveBeenCalled();

    installing.setState('installed');
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it('supports manual checkForPwaUpdate across offline, up-to-date, and update-ready states', async () => {
    const onUpdate = vi.fn();
    cleanups.push(
      registerQuireServiceWorker(onUpdate, { forceProd: true, updateIntervalMs: 0 })
    );
    await vi.waitFor(() => {
      expect(mockReg.update).toHaveBeenCalledTimes(1);
    });

    expect(await checkForPwaUpdate()).toBe('up-to-date');

    setOnLine(false);
    expect(await checkForPwaUpdate()).toBe('offline');
    setOnLine(true);

    const waiting = createMockWorker('installed');
    mockReg.update.mockImplementationOnce(async () => {
      mockReg.waiting = waiting;
    });

    expect(await checkForPwaUpdate()).toBe('update-ready');
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });
});
