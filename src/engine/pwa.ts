import pdfiumWasmUrl from '@embedpdf/pdfium/pdfium.wasm?url';
import { logDiagnostic } from './diagnostics';
import { quireStorage } from './storage';

const SHARE_STAGING_CACHE = 'quire-share-staging-v1';

export interface PwaUpdateController {
  applyUpdate: () => void;
}

export type PwaUpdateCheckResult = 'update-ready' | 'up-to-date' | 'offline' | 'unsupported';

export interface RegisterPwaOptions {
  /** Override `import.meta.env.PROD` gate (used in tests). */
  forceProd?: boolean;
  /** Interval between periodic background update checks (default: 30 min). */
  updateIntervalMs?: number;
  /** Minimum interval between automatic update checks (default: 60 s). */
  minCheckIntervalMs?: number;
  /** Optional reload handler override (used in tests). */
  reload?: () => void;
}

const DEFAULT_UPDATE_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_MIN_CHECK_INTERVAL_MS = 60 * 1000;
/** Past this delay the user has moved on (writing, recording), so ask again before reloading. */
const MAX_UNPROMPTED_RELOAD_DELAY_MS = 10 * 1000;

/**
 * Reloading kills the storage worker together with any saves still queued in it. Wait out the
 * note-save debounce (180 ms), then for one storage round-trip: the worker answers in order,
 * so once it replies every earlier save has been written. Bounded in case storage is stuck.
 */
async function reloadAfterPendingSaves(): Promise<void> {
  await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
  try {
    await Promise.race([
      quireStorage.loadSettings(),
      new Promise<void>((resolve) => window.setTimeout(resolve, 5000)),
    ]);
  } catch (err) {
    logDiagnostic('warn', 'pwa', 'Storage did not confirm pending saves before reload', err);
  }
  window.location.reload();
}

let activeRegistration: ServiceWorkerRegistration | null = null;
let activeNotifyWaiting: ((waiting: ServiceWorker) => void) | null = null;

/**
 * Registers the Workbox Service Worker with a safe update prompt lifecycle (never forces
 * reload mid-session/mid-recording), checks for updates immediately and whenever a
 * suspended PWA resumes (`visibilitychange`, `pageshow`, `online`, or periodically),
 * and warms Tier-2 offline assets (`pdfium.wasm`, export chunks + Unicode export font) during idle time.
 */
export function registerQuireServiceWorker(
  onUpdateReady: (controller: PwaUpdateController) => void,
  options: RegisterPwaOptions = {}
): () => void {
  const isProd = options.forceProd ?? import.meta.env.PROD;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !isProd) {
    return () => {};
  }

  const updateIntervalMs = options.updateIntervalMs ?? DEFAULT_UPDATE_INTERVAL_MS;
  const minCheckIntervalMs = options.minCheckIntervalMs ?? DEFAULT_MIN_CHECK_INTERVAL_MS;
  const reload = options.reload ?? (() => void reloadAfterPendingSaves());

  let disposed = false;
  let registered: ServiceWorkerRegistration | null = null;
  let lastNotifiedWorker: ServiceWorker | null = null;
  let lastAutoCheckAt = 0;
  let intervalId = 0;
  let registrationFailed = false;

  const notifyWaiting = (waiting: ServiceWorker) => {
    if (disposed || lastNotifiedWorker === waiting) return;
    lastNotifiedWorker = waiting;
    let applied = false;
    onUpdateReady({
      applyUpdate: () => {
        if (applied) return;
        applied = true;
        // Another window may have applied this update already, or a newer one may have replaced
        // it: `controllerchange` never fires again for this worker, so just load the new version.
        if (waiting.state !== 'installed') {
          reload();
          return;
        }
        // Activation waits for the old worker's pending fetches (e.g. a slow Tier-2 warm-up),
        // so it can come minutes after the tap.
        const requestedAt = Date.now();
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          () => {
            if (!disposed && Date.now() - requestedAt > MAX_UNPROMPTED_RELOAD_DELAY_MS) {
              onUpdateReady({ applyUpdate: reload });
            } else {
              reload();
            }
          },
          { once: true }
        );
        waiting.postMessage({ type: 'SKIP_WAITING' });
      },
    });
  };

  activeNotifyWaiting = notifyWaiting;

  const warmTier2 = (reg: ServiceWorkerRegistration) => {
    const sw = reg.active ?? navigator.serviceWorker.controller;
    if (!sw) return;
    const base = import.meta.env.BASE_URL || '/';
    const fontUrl = new URL(`${base}fonts/DejaVuSans.ttf`, window.location.origin).href;
    const pdfiumUrl = new URL(pdfiumWasmUrl, window.location.origin).href;
    sw.postMessage({ type: 'WARM_TIER2', urls: [pdfiumUrl, fontUrl] });
  };

  const trackInstalling = (installing: ServiceWorker) => {
    const onStateChange = () => {
      if (installing.state === 'installed' && navigator.serviceWorker.controller) {
        notifyWaiting(installing);
      }
    };
    if (installing.state === 'installed' && navigator.serviceWorker.controller) {
      notifyWaiting(installing);
      return;
    }
    installing.addEventListener('statechange', onStateChange);
  };

  const runAutoUpdateCheck = () => {
    if (disposed || (!activeRegistration && !registrationFailed)) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (registrationFailed) {
      registrationFailed = false;
      registerNow();
      return;
    }
    if (!activeRegistration) return;
    const now = Date.now();
    if (now - lastAutoCheckAt < minCheckIntervalMs) return;
    lastAutoCheckAt = now;
    void activeRegistration
      .update()
      .then(() => {
        if (!disposed && activeRegistration?.waiting) {
          notifyWaiting(activeRegistration.waiting);
        }
      })
      .catch((err) => {
        logDiagnostic('warn', 'pwa', 'Service worker update check failed', err);
      });
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      runAutoUpdateCheck();
    }
  };
  const onPageShow = () => runAutoUpdateCheck();
  const onOnline = () => runAutoUpdateCheck();

  const registerNow = () => {
    if (disposed) return;
    const swUrl = `${import.meta.env.BASE_URL}sw.js`;
    void navigator.serviceWorker
      .register(swUrl, { updateViaCache: 'none' })
      .then((reg) => {
        if (disposed) return;
        registered = reg;
        activeRegistration = reg;
        lastAutoCheckAt = Date.now();

        if (reg.waiting) {
          notifyWaiting(reg.waiting);
        }
        if (reg.installing) {
          trackInstalling(reg.installing);
        }

        reg.addEventListener('updatefound', () => {
          if (disposed) return;
          if (reg.installing) {
            trackInstalling(reg.installing);
          }
        });

        // Explicitly check for a newer SW once registered (handles iPadOS standalone PWA launches)
        void reg
          .update()
          .then(() => {
            if (!disposed && reg.waiting) {
              notifyWaiting(reg.waiting);
            }
          })
          .catch((err) => {
            logDiagnostic('warn', 'pwa', 'Initial service worker update check failed', err);
          });

        document.addEventListener('visibilitychange', onVisibilityChange);
        window.addEventListener('pageshow', onPageShow);
        window.addEventListener('online', onOnline);
        if (updateIntervalMs > 0) {
          intervalId = window.setInterval(runAutoUpdateCheck, updateIntervalMs);
        }

        // Schedule Tier-2 offline warm-up during idle time after initial <1.5s paint
        const scheduleIdle =
          typeof requestIdleCallback === 'function'
            ? requestIdleCallback
            : (cb: () => void) => window.setTimeout(cb, 2500);
        // On the very first visit `reg` is still installing here: wait for an active worker, or the
        // warm-up message has no receiver and Tier-2 stays uncached until the next launch.
        const whenActive = reg.active ? Promise.resolve(reg) : navigator.serviceWorker.ready;
        void whenActive.then((activeReg) => {
          if (disposed) return;
          scheduleIdle(() => {
            if (!disposed) warmTier2(activeReg);
          });
        });
      })
      .catch((err) => {
        logDiagnostic('warn', 'pwa', 'Service worker registration skipped', err);
        if (disposed || registered) return;
        // Usually a dropped connection on first launch. Try again when the app resumes or comes
        // back online, or it stays without offline support until relaunched.
        registrationFailed = true;
        document.addEventListener('visibilitychange', onVisibilityChange);
        window.addEventListener('online', onOnline);
      });
  };

  // Run immediately if the document has already loaded (common when served from SW cache
  // before Preact's post-paint useEffect executes).
  if (typeof document !== 'undefined' && document.readyState === 'complete') {
    registerNow();
  } else {
    window.addEventListener('load', registerNow, { once: true });
  }

  return () => {
    disposed = true;
    window.removeEventListener('load', registerNow);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pageshow', onPageShow);
    window.removeEventListener('online', onOnline);
    if (intervalId) {
      window.clearInterval(intervalId);
      intervalId = 0;
    }
    if (activeNotifyWaiting === notifyWaiting) {
      activeNotifyWaiting = null;
    }
    if (registered && activeRegistration === registered) {
      activeRegistration = null;
    }
  };
}

/**
 * Manually triggers a Service Worker update check (e.g. from Settings on iPadOS).
 */
export async function checkForPwaUpdate(): Promise<PwaUpdateCheckResult> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return 'unsupported';
  }
  if (navigator.onLine === false) {
    return 'offline';
  }

  const reg =
    activeRegistration ??
    (await navigator.serviceWorker.getRegistration().catch((err) => {
      // Rejects when the browser blocks site data for this origin
      logDiagnostic('warn', 'pwa', 'Service worker registration is not accessible', err);
      return undefined;
    })) ??
    null;
  if (!reg) {
    return 'unsupported';
  }
  activeRegistration = reg;

  if (reg.waiting) {
    activeNotifyWaiting?.(reg.waiting);
    return 'update-ready';
  }

  try {
    await reg.update();
  } catch (err) {
    logDiagnostic('warn', 'pwa', 'Manual service worker update check failed', err);
    return !navigator.onLine ? 'offline' : 'up-to-date';
  }

  if (reg.waiting) {
    activeNotifyWaiting?.(reg.waiting);
    return 'update-ready';
  }

  const installing = reg.installing;
  if (installing) {
    const installed = await new Promise<boolean>((resolve) => {
      const done = (ok: boolean) => {
        window.clearTimeout(timer);
        installing.removeEventListener('statechange', onState);
        resolve(ok);
      };
      const onState = () => {
        if (installing.state === 'installed') {
          done(Boolean(navigator.serviceWorker.controller));
        } else if (installing.state === 'redundant' || installing.state === 'activated') {
          done(false);
        }
      };
      const timer = window.setTimeout(() => done(false), 15000);
      if (installing.state === 'installed') {
        done(Boolean(navigator.serviceWorker.controller));
        return;
      }
      installing.addEventListener('statechange', onState);
    });
    if (installed) {
      activeNotifyWaiting?.(installing);
      return 'update-ready';
    }
  }

  return 'up-to-date';
}

let sharedFilesChecked = false;

/** Imports every file staged by the Service Worker's share target, including ones left by a launch
 * that was closed before it could import them. Runs once per page load. */
async function consumeSharedFiles(
  onFileReceived: (file: File) => void,
  onError?: (message: string) => void
): Promise<void> {
  if (sharedFilesChecked) return;
  sharedFilesChecked = true;

  const url = new URL(window.location.href);
  const shared = url.searchParams.get('shared');
  if (shared !== null) {
    // Clean the `?shared=` query param without reloading
    url.searchParams.delete('shared');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  if (shared === 'failed') {
    logDiagnostic('error', 'pwa.shareTarget', 'Service worker could not store the shared file');
    onError?.('Could not receive the shared file. Free up some storage and share it again.');
  }
  if (typeof caches === 'undefined') return;

  try {
    if (!(await caches.has(SHARE_STAGING_CACHE))) return;
    const cache = await caches.open(SHARE_STAGING_CACHE);
    for (const key of await cache.keys()) {
      // One unreadable entry must not hide the files staged after it, on this and every launch
      try {
        const resp = await cache.match(key);
        if (!resp) continue;
        const rawName = resp.headers.get('X-Quire-File-Name');
        const fileName = rawName ? decodeURIComponent(rawName) : 'shared-file.pdf';
        const mime = resp.headers.get('Content-Type') || 'application/octet-stream';
        const file = new File([await resp.blob()], fileName, { type: mime });
        // Only the window that removes the entry imports it
        if (await cache.delete(key)) onFileReceived(file);
      } catch (err) {
        logDiagnostic('warn', 'pwa.shareTarget', 'Failed to consume shared file', err);
        onError?.('Could not open the shared file. Please share it again.');
      }
    }
  } catch (err) {
    logDiagnostic('warn', 'pwa.shareTarget', 'Failed to consume shared file', err);
    onError?.('Could not open the shared file. Please share it again.');
  }
}

/**
 * Consumes OS `file_handlers` (`window.launchQueue`) and Service Worker `POST ?share-target=1`
 * staged files so opening/sharing PDFs or `.quire` archives imports them directly.
 */
export function attachOsFileHandlers(
  onFileReceived: (file: File) => void,
  onError?: (message: string) => void
): void {
  if (typeof window === 'undefined') return;

  // 1. Desktop / ChromeOS / Android PWA `launchQueue` (`file_handlers`)
  const win = window as Window & {
    launchQueue?: {
      setConsumer: (cb: (launchParams: { files?: Array<{ getFile: () => Promise<File> }> }) => void) => void;
    };
  };
  if (win.launchQueue?.setConsumer) {
    win.launchQueue.setConsumer((launchParams) => {
      if (!launchParams.files?.length) return;
      for (const handle of launchParams.files) {
        void handle
          .getFile()
          .then((file) => onFileReceived(file))
          .catch((err) => {
            logDiagnostic('warn', 'pwa.launchQueue', 'Failed to read launched file', err);
            onError?.('Could not read the opened file.');
          });
      }
    });
  }

  // 2. Service Worker `POST ?share-target=1` staged files (`/?shared=1`)
  void consumeSharedFiles(onFileReceived, onError);
}
