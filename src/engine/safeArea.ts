/**
 * iPadOS / iOS chrome safe-area governor.
 *
 * Two pieces of system UI can sit on top of the installed (Home Screen) web app:
 *
 * 1. **The status bar** (clock / Wi-Fi / battery). With `viewport-fit=cover`,
 *    full-screen iPad web apps can be laid out underneath it. WebKit normally
 *    reports that via `env(safe-area-inset-top)`, which the CSS consumes
 *    directly — but several iOS 26.x builds report `0` while still drawing the
 *    page under the bar (WebKit bug 301994). We detect that case geometrically
 *    (viewport as tall as the screen, inset still 0) and supply a fallback.
 *
 * 2. **The iPadOS 26 window controls** (close / minimize / tile "traffic
 *    lights"). In windowed mode they float over the window's top-leading
 *    corner, and WebKit exposes **no** API for them: no safe-area inset, no
 *    Window Controls Overlay `titlebar-area-*` values. Native apps get a
 *    corner-adapted layout guide; web apps must infer "windowed" from the
 *    window being smaller than the screen and reserve the leading corner.
 *
 * The result is published as CSS custom properties on `<html>`:
 *   --status-bar-fallback   px added under the status bar when env() lies (else 0)
 *   --window-controls-inset px of leading room for the traffic lights (else 0)
 * and `data-windowed` / `data-standalone` attributes for styling hooks.
 * The CSS always combines these with the real env() values via max(), so on
 * a WebKit that reports correctly the fallbacks are inert.
 */

/** iPad status bar height in points (iPadOS 13+ / all current iPads). */
export const IPAD_STATUS_BAR_PT = 24;

/**
 * Horizontal room the windowed-mode controls need, in points. The three
 * buttons span ~56pt from the window edge; measured clearance for a tap
 * target that doesn't collide is ~68pt. Round up for a little breathing room.
 */
export const WINDOW_CONTROLS_PT = 72;

/** Tolerance (pt) when comparing the viewport to the screen. */
const WIDTH_SLOP = 2;
/**
 * A full-screen app laid out *below* the status bar is shorter than the screen
 * by exactly one status bar; anything shorter than this is a resized window.
 */
const HEIGHT_SLOP = IPAD_STATUS_BAR_PT + 8;

export interface ChromeEnvironment {
  /** Running as an installed Home Screen web app (display-mode: standalone). */
  standalone: boolean;
  /** iPad (including iPadOS's desktop-class "Macintosh" user agent). */
  iPad: boolean;
  /** Layout viewport size in CSS px. */
  viewportWidth: number;
  viewportHeight: number;
  /** `screen.width` / `screen.height` (iOS keeps these in portrait order). */
  screenWidth: number;
  screenHeight: number;
  /** What WebKit reports for env(safe-area-inset-top), in px. */
  envSafeTop: number;
}

export interface ChromeInsets {
  windowed: boolean;
  statusBarFallback: number;
  windowControlsInset: number;
}

/** Pure decision logic — kept separate from the DOM so it can be unit tested. */
export function computeChromeInsets(env: ChromeEnvironment): ChromeInsets {
  const none: ChromeInsets = { windowed: false, statusBarFallback: 0, windowControlsInset: 0 };
  if (!env.standalone || !env.iPad) return none;
  if (!(env.screenWidth > 0 && env.screenHeight > 0)) return none;

  // iOS reports screen dimensions in portrait order regardless of rotation,
  // so orient them to match the current viewport.
  const landscape = env.viewportWidth > env.viewportHeight;
  const long = Math.max(env.screenWidth, env.screenHeight);
  const short = Math.min(env.screenWidth, env.screenHeight);
  const screenW = landscape ? long : short;
  const screenH = landscape ? short : long;

  const windowed =
    env.viewportWidth < screenW - WIDTH_SLOP || env.viewportHeight < screenH - HEIGHT_SLOP;

  if (windowed) {
    // Windowed apps never sit under the status bar, but the traffic lights do
    // sit over the top-leading corner of the window.
    return { windowed: true, statusBarFallback: 0, windowControlsInset: WINDOW_CONTROLS_PT };
  }

  // Full screen. If the viewport covers the whole screen height, the page is
  // drawn underneath the status bar. If WebKit nonetheless reports a 0 top
  // inset, supply the bar height ourselves.
  const underStatusBar = env.viewportHeight >= screenH - WIDTH_SLOP;
  const statusBarFallback = underStatusBar && env.envSafeTop < 1 ? IPAD_STATUS_BAR_PT : 0;
  return { windowed: false, statusBarFallback, windowControlsInset: 0 };
}

function detectIPad(): boolean {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua)) return true;
  // iPadOS 13+ requests desktop sites with a Macintosh UA; real Macs have no touch.
  return /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
}

export function detectStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    nav.standalone === true ||
    (typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches)
  );
}

let probe: HTMLDivElement | null = null;

/** Reads the resolved value of env(safe-area-inset-top) via a hidden probe. */
function readEnvSafeTop(): number {
  if (!probe) {
    probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;' +
      'padding-top:env(safe-area-inset-top,0px);';
    document.body.appendChild(probe);
  }
  return parseFloat(getComputedStyle(probe).paddingTop) || 0;
}

let lastApplied: { insets: ChromeInsets; standalone: boolean } | null = null;

function apply(): void {
  const standalone = detectStandalone();
  const env: ChromeEnvironment = {
    standalone,
    iPad: detectIPad(),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    screenWidth: window.screen?.width ?? 0,
    screenHeight: window.screen?.height ?? 0,
    envSafeTop: 0,
  };
  let insets = computeChromeInsets(env);
  // The real env() value can only cancel the fallback, and reading it forces a
  // synchronous style pass, so probe only when a fallback is on the table.
  if (insets.statusBarFallback > 0) {
    insets = computeChromeInsets({ ...env, envSafeTop: readEnvSafeTop() });
  }

  // This runs once per frame of a window resize; writing a custom property on
  // <html> invalidates style for the whole document, so write only changes.
  const prev = lastApplied;
  lastApplied = { insets, standalone };
  const root = document.documentElement;
  if (prev?.insets.statusBarFallback !== insets.statusBarFallback) {
    root.style.setProperty('--status-bar-fallback', `${insets.statusBarFallback}px`);
  }
  if (prev?.insets.windowControlsInset !== insets.windowControlsInset) {
    root.style.setProperty('--window-controls-inset', `${insets.windowControlsInset}px`);
  }
  if (prev?.insets.windowed !== insets.windowed) {
    root.toggleAttribute('data-windowed', insets.windowed);
  }
  if (prev?.standalone !== standalone) {
    root.toggleAttribute('data-standalone', standalone);
  }
}

let installed = false;

/** Measures once and keeps the CSS variables in sync with window resizes. */
export function installChromeInsets(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      apply();
    });
  };

  apply();
  window.addEventListener('resize', schedule, { passive: true });
  window.addEventListener('orientationchange', schedule, { passive: true });
  window.visualViewport?.addEventListener('resize', schedule, { passive: true });
  window.matchMedia?.('(display-mode: standalone)').addEventListener?.('change', schedule);
  // iOS can settle safe-area values a frame or two after launch.
  window.addEventListener('pageshow', schedule);
}
