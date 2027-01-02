import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureInstallPrompt,
  getInstallTarget,
  openInstallDialog,
  subscribeInstallTarget,
} from '../src/engine/installPrompt';

vi.mock('@khmyznikov/pwa-install', () => ({}));

const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15';
const MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const ANDROID_FIREFOX = 'Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0';

function device(userAgent: string, maxTouchPoints: number, standalone = false) {
  for (const [key, value] of Object.entries({ userAgent, maxTouchPoints, standalone })) {
    Object.defineProperty(navigator, key, { configurable: true, value });
  }
}

const offerInstall = () => {
  const event = new Event('beforeinstallprompt', { cancelable: true });
  window.dispatchEvent(event);
  return event;
};

const dialogs = () => document.querySelectorAll<HTMLElement & Record<string, unknown>>('pwa-install');

describe('install prompt', () => {
  let release: () => void;

  beforeEach(() => {
    // Stand-in for the custom element, whose own start-up is covered by the browser
    const create = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) =>
      Object.assign(create(tag), tag === 'pwa-install' ? { showDialog: vi.fn() } : {})
    );
    release = captureInstallPrompt();
  });

  afterEach(() => {
    release();
    dialogs().forEach((el) => el.remove());
    for (const key of ['userAgent', 'maxTouchPoints', 'standalone']) Reflect.deleteProperty(navigator, key);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('offers installing only where it can work', () => {
    device(IPAD, 5);
    expect(getInstallTarget()).toBe('apple-home-screen');
    device(IPAD, 5, true);
    expect(getInstallTarget()).toBeNull();
    device(IPAD, 0);
    expect(getInstallTarget()).toBe('apple-dock');
    device(IPAD.replace('18.4', '16.6'), 0);
    expect(getInstallTarget()).toBeNull();
    device(ANDROID_FIREFOX, 5);
    expect(getInstallTarget()).toBe('browser');
    device(MAC_CHROME, 0);
    expect(getInstallTarget()).toBeNull();
  });

  it('keeps the Chromium install offer until the app is installed', () => {
    device(MAC_CHROME, 0);
    const changed = vi.fn();
    const unsubscribe = subscribeInstallTarget(changed);
    expect(offerInstall().defaultPrevented).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(getInstallTarget()).toBe('browser');

    window.dispatchEvent(new Event('appinstalled'));
    expect(changed).toHaveBeenCalledTimes(2);
    expect(getInstallTarget()).toBeNull();
    unsubscribe();
  });

  it('passes the saved offer on, and drops it once the browser prompt used it', async () => {
    device(MAC_CHROME, 0);
    const event = offerInstall();
    const opened = openInstallDialog();
    await vi.waitFor(() => expect(dialogs()).toHaveLength(1));
    const el = dialogs()[0];
    expect(el.externalPromptEvent).toBe(event);
    expect(el.installDescription).toBeUndefined();
    el.dispatchEvent(new Event('pwa-install-available-event'));
    await opened;

    el.dispatchEvent(new Event('pwa-install-backend-event'));
    expect(getInstallTarget()).toBeNull();
  });

  it('warns on Apple devices that notes stay behind, opens once, and cleans up when dismissed', async () => {
    device(IPAD, 5);
    const first = openInstallDialog();
    const second = openInstallDialog();
    await vi.waitFor(() => expect(dialogs()).toHaveLength(1));
    const el = dialogs()[0];
    expect(el.installDescription).toContain('export a full-library backup');
    el.dispatchEvent(new Event('pwa-install-available-event'));
    await Promise.all([first, second]);
    expect(dialogs()).toHaveLength(1);

    vi.useFakeTimers();
    el.dispatchEvent(new Event('pwa-user-choice-result-event'));
    vi.runAllTimers();
    expect(dialogs()).toHaveLength(0);
  });

  it('rejects and leaves nothing behind when the component never becomes available', async () => {
    device(IPAD, 5);
    vi.useFakeTimers();
    const opened = expect(openInstallDialog()).rejects.toThrow('not available');
    await vi.advanceTimersByTimeAsync(5000);
    await opened;
    expect(dialogs()).toHaveLength(0);
  });
});
