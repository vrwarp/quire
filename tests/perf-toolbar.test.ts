import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const resolveSpy = vi.hoisted(() => vi.fn((color: string) => color));
vi.mock('../src/engine/canvasRenderer', () => ({ resolveStrokeColor: resolveSpy }));

import { FloatingToolbar } from '../src/components/FloatingToolbar';
import { DEFAULT_SETTINGS } from '../src/engine/storage';
import { DEFAULT_TOOL_PRESETS } from '../src/engine/toolPresets';
import type { AppSettings, ToolPreset } from '../src/types';

const SLOT = 40;
let host: HTMLDivElement;
let settings: AppSettings;
let measured: string[];
const noop = () => {};

const handlers = {
  onSelectPreset: vi.fn(),
  onSelectUtilityTool: vi.fn(),
  onUpdateSettings: vi.fn((next: AppSettings) => {
    settings = next;
    draw();
  }),
};

let extra: Record<string, unknown> = {};

function draw() {
  render(
    h(FloatingToolbar, {
      settings,
      effectiveTool: 'pen',
      activePreset: settings.toolPresets.find((p) => p.id === settings.activePresetId)!,
      activePagePaperTheme: 'light',
      zoom: 1,
      closePopoverSignal: 0,
      onUndo: noop,
      onRedo: noop,
      ...handlers,
      ...extra,
    }),
    host
  );
}

const slot = (id: string) => host.querySelector<HTMLButtonElement>(`[data-preset-id="${id}"]`)!;
const order = () =>
  [...host.querySelectorAll<HTMLElement>('[data-preset-id]')].map((el) => el.dataset.presetId);

function pointer(target: EventTarget, type: string, clientX: number, clientY = 20) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: 'pen', clientX, clientY })
    );
  });
}

function enterEditMode(id: string, x: number) {
  pointer(slot(id), 'pointerdown', x);
  act(() => {
    vi.advanceTimersByTime(500);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.append(host);
  extra = {};
  measured = [];
  const presets: ToolPreset[] = DEFAULT_TOOL_PRESETS.map((p) => ({ ...p }));
  settings = {
    ...DEFAULT_SETTINGS,
    toolbarDock: 'top',
    toolPresets: presets,
    activePresetId: presets[0].id,
  };
  // Slots in a row, SLOT px apart, inside a toolbar 0..400 x 0..40
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const id = (this as HTMLElement).dataset.presetId;
    if (!id) return new DOMRect(0, 0, 400, 40);
    measured.push(id);
    return new DOMRect(order().indexOf(id) * SLOT, 0, SLOT, SLOT);
  });
  act(draw);
});

afterEach(() => {
  act(() => render(null, host));
  host.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('toolbar preset drag', () => {
  it('moves the ghost without re-rendering the toolbar and measures only neighbours', () => {
    const [a] = settings.toolPresets;
    enterEditMode(a.id, 20);
    pointer(slot(a.id), 'pointermove', 30);
    const ghost = host.querySelector<HTMLElement>('.preset-drag-ghost')!;
    expect(ghost.style.transform).toBe('translate(30px, 20px) translate(-50%, -50%)');

    resolveSpy.mockClear();
    measured = [];
    for (let x = 31; x <= 45; x++) pointer(slot(a.id), 'pointermove', x);
    expect(ghost.style.transform).toBe('translate(45px, 20px) translate(-50%, -50%)');
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(measured).toHaveLength(15);
  });

  it('reorders past every crossed slot in either direction', () => {
    const ids = settings.toolPresets.map((p) => p.id);
    enterEditMode(ids[0], 20);
    pointer(slot(ids[0]), 'pointermove', 110);
    expect(order()).toEqual([ids[1], ids[2], ids[0], ids[3]]);
    pointer(slot(ids[0]), 'pointermove', 10);
    expect(order()).toEqual(ids);
    pointer(slot(ids[0]), 'pointerup', 10);
    expect(host.querySelector('.preset-drag-ghost')).toBeNull();
  });

  it('picks the same target as a scan over every slot, from any position to any coordinate', () => {
    const ids = settings.toolPresets.map((p) => p.id);
    const mid = (i: number) => i * SLOT + SLOT / 2;
    const scan = (from: number, x: number) => {
      let target = from;
      for (let i = 0; i < ids.length; i++) {
        if (i < from && x < mid(i)) return i;
        if (i > from && x > mid(i)) target = i;
      }
      return target;
    };
    enterEditMode(ids[0], 20);
    pointer(slot(ids[0]), 'pointermove', 30);
    // A fixed walk that hits midpoints exactly and jumps across several slots at once
    for (let step = 0; step < 60; step++) {
      const x = (step * 70) % 180;
      const before = order();
      const from = before.indexOf(ids[0]);
      const expected = before.slice();
      expected.splice(scan(from, x), 0, ...expected.splice(from, 1));
      pointer(slot(ids[0]), 'pointermove', x);
      expect(order()).toEqual(expected);
    }
    pointer(slot(ids[0]), 'pointerup', 20);
  });

  it('arms and performs the delete after holding outside the toolbar', () => {
    const ids = settings.toolPresets.map((p) => p.id);
    enterEditMode(ids[1], 60);
    pointer(slot(ids[1]), 'pointermove', 60, 200);
    const ghost = () => host.querySelector<HTMLElement>('.preset-drag-ghost')!;
    expect(ghost().className).toContain('outside');
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(ghost().className).toContain('delete-armed');
    pointer(slot(ids[1]), 'pointermove', 64, 210);
    expect(ghost().className).toContain('delete-armed');
    expect(ghost().style.transform).toBe('translate(64px, 210px) translate(-50%, -50%)');
    pointer(slot(ids[1]), 'pointerup', 64, 210);
    expect(order()).toEqual([ids[0], ids[2], ids[3]]);
  });
});

describe('toolbar re-renders', () => {
  it('leaves the slots alone when only the zoom or the close signal changes', () => {
    resolveSpy.mockClear();
    for (let i = 1; i <= 5; i++) {
      extra = { closePopoverSignal: i, zoom: 1 + i / 10 };
      act(draw);
    }
    expect(resolveSpy).not.toHaveBeenCalled();

    extra = { activePagePaperTheme: 'dark' };
    act(draw);
    expect(resolveSpy).toHaveBeenCalledWith(settings.toolPresets[0].color, 'dark', 'pen');
  });

  it('calls the latest handlers even though the buttons are memoized', () => {
    const first = vi.fn();
    const second = vi.fn();
    extra = { onUndo: first };
    act(draw);
    extra = { onUndo: second };
    act(draw);
    act(() => host.querySelector<HTMLButtonElement>('#btn-undo')!.click());
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('custom color picker', () => {
  const input = () => host.querySelector<HTMLInputElement>('#input-custom-preset-color')!;
  const pick = (hex: string) => {
    input().value = hex;
    input().dispatchEvent(new Event('input', { bubbles: true }));
  };
  const openPopover = () => {
    act(() => slot(settings.activePresetId).click());
    act(() => {
      vi.advanceTimersByTime(50);
    });
    handlers.onUpdateSettings.mockClear();
  };

  it('applies a burst of input events once per frame, last color wins', () => {
    openPopover();
    act(() => ['#111111', '#222222', '#333333'].forEach(pick));
    expect(handlers.onUpdateSettings).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(handlers.onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(settings.toolPresets[0].color).toBe('#333333');
  });

  it('never loses a pending color to a commit, another edit or an unmount', () => {
    openPopover();
    act(() => {
      pick('#444444');
      input().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(settings.toolPresets[0].color).toBe('#444444');

    act(() => {
      pick('#555555');
      host.querySelector<HTMLButtonElement>('[data-size-step="6.5"]')!.click();
    });
    expect(settings.toolPresets[0]).toMatchObject({ color: '#555555', width: 6.5 });

    handlers.onUpdateSettings.mockImplementationOnce((next: AppSettings) => {
      settings = next;
    });
    act(() => pick('#666666'));
    act(() => render(null, host));
    expect(settings.toolPresets[0].color).toBe('#666666');
  });

  it('applies a pending color when the page is hidden, without waiting for a frame', () => {
    openPopover();
    act(() => {
      pick('#777777');
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(settings.toolPresets[0].color).toBe('#777777');

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => {
      pick('#888888');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(settings.toolPresets[0].color).toBe('#888888');
  });
});
