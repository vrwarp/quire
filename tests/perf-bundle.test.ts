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
