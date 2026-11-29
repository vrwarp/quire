import { describe, expect, it } from 'vitest';
import {
  computeChromeInsets,
  IPAD_STATUS_BAR_PT,
  WINDOW_CONTROLS_PT,
  type ChromeEnvironment,
} from '../src/engine/safeArea';

// 13" iPad: screen reported in portrait order regardless of rotation.
const base: ChromeEnvironment = {
  standalone: true,
  iPad: true,
  viewportWidth: 1032,
  viewportHeight: 1376,
  screenWidth: 1032,
  screenHeight: 1376,
  envSafeTop: 0,
};

describe('computeChromeInsets', () => {
  it('does nothing in a Safari tab or on non-iPad devices', () => {
    expect(computeChromeInsets({ ...base, standalone: false })).toEqual({
      windowed: false,
      statusBarFallback: 0,
      windowControlsInset: 0,
    });
    expect(computeChromeInsets({ ...base, iPad: false }).statusBarFallback).toBe(0);
  });

  it('adds a status bar fallback when full screen under the bar but env() reports 0', () => {
    const r = computeChromeInsets(base);
    expect(r.windowed).toBe(false);
    expect(r.statusBarFallback).toBe(IPAD_STATUS_BAR_PT);
    expect(r.windowControlsInset).toBe(0);
  });

  it('works in landscape even though screen dims stay in portrait order', () => {
    const r = computeChromeInsets({ ...base, viewportWidth: 1376, viewportHeight: 1032 });
    expect(r.windowed).toBe(false);
    expect(r.statusBarFallback).toBe(IPAD_STATUS_BAR_PT);
  });

  it('trusts env() when WebKit reports the inset', () => {
    expect(computeChromeInsets({ ...base, envSafeTop: 24 }).statusBarFallback).toBe(0);
  });

  it('adds no fallback when the app is laid out below the status bar', () => {
    const r = computeChromeInsets({ ...base, viewportHeight: 1376 - IPAD_STATUS_BAR_PT });
    expect(r.windowed).toBe(false);
    expect(r.statusBarFallback).toBe(0);
  });

  it('reserves room for the window controls in a narrower window', () => {
    const r = computeChromeInsets({ ...base, viewportWidth: 900, viewportHeight: 1200 });
    expect(r).toEqual({ windowed: true, statusBarFallback: 0, windowControlsInset: WINDOW_CONTROLS_PT });
  });

  it('detects a full-width but shorter window as windowed', () => {
    const r = computeChromeInsets({ ...base, viewportHeight: 1100 });
    expect(r.windowed).toBe(true);
    expect(r.windowControlsInset).toBe(WINDOW_CONTROLS_PT);
  });
});
