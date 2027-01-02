import type { PWAInstallElement } from '@khmyznikov/pwa-install';
import { detectStandalone } from './safeArea';

/**
 * Where installing leads. Apple's browsers only offer manual steps, and the installed app gets its
 * own storage there; elsewhere it shares the browser's notes.
 */
export type InstallTarget = 'apple-home-screen' | 'apple-dock' | 'browser';

const APPLE_STORAGE_NOTE =
  'The installed app keeps its own notes, separate from this browser. If you already have notes here, ' +
  'export a full-library backup in Settings first, then restore it in the installed app.';

/** Longer than the component's own start-up delays (0.5 s on Apple, 1 s on Android Firefox). */
const AVAILABLE_TIMEOUT_MS = 5000;
/** Lets the closing animation finish. */
const REMOVE_DELAY_MS = 600;

let promptEvent: BeforeInstallPromptEvent | null = null;
let dialog: PWAInstallElement | null = null;
let opening: Promise<void> | null = null;
const listeners = new Set<() => void>();

function setPromptEvent(event: BeforeInstallPromptEvent | null): void {
  promptEvent = event;
  listeners.forEach((fn) => fn());
}

/** Chromium offers its install prompt once, soon after load: keep it until the user asks for it. */
export function captureInstallPrompt(): () => void {
  const onPrompt = (event: BeforeInstallPromptEvent) => {
    event.preventDefault();
    setPromptEvent(event);
  };
  const onInstalled = () => setPromptEvent(null);
  window.addEventListener('beforeinstallprompt', onPrompt);
  window.addEventListener('appinstalled', onInstalled);
  return () => {
    window.removeEventListener('beforeinstallprompt', onPrompt);
    window.removeEventListener('appinstalled', onInstalled);
    setPromptEvent(null);
  };
}

export function subscribeInstallTarget(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Null when Quire already runs installed, or this browser has no way to install it. */
export function getInstallTarget(): InstallTarget | null {
  if (detectStandalone()) return null;
  const ua = navigator.userAgent;
  // Same rules as the component, so a button is only offered where its dialog can open.
  if (/Mac/.test(ua) && navigator.maxTouchPoints > 2) return 'apple-home-screen';
  if (/Macintosh/.test(ua) && !navigator.maxTouchPoints) {
    const safari = /Version\/(\d+)\..*Safari\//.exec(ua);
    if (safari && Number(safari[1]) >= 17) return 'apple-dock';
  }
  if (promptEvent) return 'browser';
  // Firefox and others on Android: the component shows the browser-menu steps
  if (/Android/i.test(ua) && !('BeforeInstallPromptEvent' in window)) return 'browser';
  return null;
}

/** Rejects when the dialog could not be loaded or this browser turns out not to support installing. */
export function openInstallDialog(): Promise<void> {
  opening ??= mountInstallDialog().finally(() => {
    opening = null;
  });
  return opening;
}

async function mountInstallDialog(): Promise<void> {
  // ~45 KB gzipped and useless once installed: loaded on demand, and left out of the precache.
  await import('@khmyznikov/pwa-install');
  const target = getInstallTarget();
  if (!target) throw new Error('Installing is not available in this browser');

  dialog?.remove();
  const el = document.createElement('pwa-install') as PWAInstallElement;
  dialog = el;
  const discard = () => {
    el.remove();
    if (dialog === el) dialog = null;
  };

  el.manifestUrl = './manifest.webmanifest';
  // The user has already asked to install, so skip straight to the steps.
  el.manualHowTo = true;
  if (target !== 'browser') el.installDescription = APPLE_STORAGE_NOTE;
  el.externalPromptEvent = promptEvent;
  // Clears the "hidden" flag the component keeps in sessionStorage after an earlier dismissal.
  el.showDialog();

  el.addEventListener('pwa-install-backend-event', () => setPromptEvent(null)); // usable only once
  el.addEventListener('pwa-user-choice-result-event', () => window.setTimeout(discard, REMOVE_DELAY_MS));

  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      discard();
      reject(new Error('Installing is not available in this browser'));
    }, AVAILABLE_TIMEOUT_MS);
    el.addEventListener('pwa-install-available-event', () => {
      window.clearTimeout(timer);
      resolve();
    });
    document.body.append(el);
  });
}
