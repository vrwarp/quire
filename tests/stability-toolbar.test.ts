import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FloatingToolbar } from '../src/components/FloatingToolbar';
import { normalizeLoadedSettings } from '../src/engine/storage';
import { sanitizeToolPresets } from '../src/engine/toolPresets';
import type { AppSettings, ToolKind } from '../src/types';

let host: HTMLDivElement;
let latest: AppSettings;
let selected: string[];

function Harness({ tool }: { tool: ToolKind }) {
  const [settings, setSettings] = useState(latest);
  latest = settings;
  return h(FloatingToolbar, {
    settings,
    effectiveTool: tool,
    activePreset: settings.toolPresets.find((p) => p.id === settings.activePresetId)!,
    activePagePaperTheme: 'light',
    zoom: 1,
    closePopoverSignal: 0,
    onSelectPreset: (p) => {
      selected.push(p.id);
    },
    onSelectUtilityTool: () => {},
    onUpdateSettings: setSettings,
    onUndo: () => {},
    onRedo: () => {},
  });
}

const slots = () => [...host.querySelectorAll<HTMLElement>('.tool-preset-btn')];
const order = () => latest.toolPresets.map((p) => p.id);
const ghost = () => host.querySelector('.preset-drag-ghost');

function fire(target: EventTarget, type: string, x: number, y: number, init: PointerEventInit = {}) {
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 7,
        pointerType: 'touch',
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY: y,
        ...init,
      })
    );
  });
}

/** Long-presses slot 0 (40 px slots starting at x = 0) and keeps the pointer down. */
function longPressFirstSlot() {
  fire(slots()[0], 'pointerdown', 20, 20);
  act(() => {
    vi.advanceTimersByTime(500);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  latest = normalizeLoadedSettings(null);
  selected = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const i = slots().indexOf(this as HTMLElement);
    return i >= 0 ? new DOMRect(i * 40, 0, 40, 40) : new DOMRect(0, 0, 400, 40);
  });
  act(() => render(h(Harness, { tool: 'pen' }), host));
});

afterEach(() => {
  act(() => render(null, host));
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('FloatingToolbar gesture stability', () => {
  it('ends a preset drag released away from the slots after a reorder dropped pointer capture', () => {
    const before = order();
    longPressFirstSlot();
    fire(slots()[0], 'pointermove', 70, 20);
    expect(order()).toEqual([before[1], before[0], ...before.slice(2)]);
    expect(ghost()).not.toBeNull();
    // Capture is gone, so the browser now targets whatever is under the finger.
    fire(document.body, 'pointermove', 70, 300);
    fire(document.body, 'pointerup', 70, 300);
    expect(ghost()).toBeNull();
  });

  it('keeps the preset when the system cancels an armed remove-drag', () => {
    const before = order();
    const dragOutAndHold = () => {
      longPressFirstSlot();
      fire(slots()[0], 'pointermove', 20, 300);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(host.querySelector('.preset-drag-ghost.delete-armed')).not.toBeNull();
    };
    dragOutAndHold();
    fire(slots()[0], 'pointercancel', 20, 300);
    expect(ghost()).toBeNull();
    expect(order()).toEqual(before);
    // A real release still removes it.
    dragOutAndHold();
    fire(slots()[0], 'pointerup', 20, 300);
    expect(order()).toEqual(before.slice(1));
  });

  it('does not swallow the first preset tap after a long press that produced no click', () => {
    longPressFirstSlot();
    // iPadOS sends no click after a long press.
    fire(slots()[0], 'pointerup', 20, 20);
    act(() => host.querySelector<HTMLElement>('#btn-toolbar-edit-done')!.click());
    const second = slots()[1];
    fire(second, 'pointerdown', 60, 20);
    fire(second, 'pointerup', 60, 20);
    act(() => second.click());
    expect(selected).toEqual([order()[1]]);
  });

  it('leaves edit mode when tapping an element that stops pointerdown propagation', () => {
    longPressFirstSlot();
    fire(slots()[0], 'pointerup', 20, 20);
    expect(host.querySelector('#btn-toolbar-edit-done')).not.toBeNull();
    const textBox = document.createElement('div');
    textBox.addEventListener('pointerdown', (e) => e.stopPropagation());
    document.body.appendChild(textBox);
    fire(textBox, 'pointerdown', 200, 300);
    textBox.remove();
    expect(host.querySelector('#btn-toolbar-edit-done')).toBeNull();
  });

  it('releases its window pointer listeners when unmounted during a press', () => {
    const live = new Set<unknown>();
    vi.spyOn(window, 'addEventListener').mockImplementation((_type, fn) => void live.add(fn));
    vi.spyOn(window, 'removeEventListener').mockImplementation((_type, fn) => void live.delete(fn));
    fire(slots()[0], 'pointerdown', 20, 20);
    expect(live.size).toBeGreaterThan(0);
    act(() => render(null, host));
    expect(live.size).toBe(0);
  });

  it('abandons a mouse drag whose button release was never delivered', () => {
    const mouse = { pointerType: 'mouse', pointerId: 1 };
    const before = order();
    fire(slots()[0], 'pointerdown', 20, 20, mouse);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    fire(slots()[0], 'pointermove', 30, 20, mouse);
    expect(ghost()).not.toBeNull();
    fire(slots()[0], 'pointermove', 140, 20, { ...mouse, buttons: 0 });
    expect(ghost()).toBeNull();
    expect(order()).toEqual(before);
  });

  it('does not delete a preset released after Escape aborted the drag', () => {
    const before = order();
    longPressFirstSlot();
    fire(slots()[0], 'pointermove', 20, 300);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(ghost()).toBeNull();
    fire(slots()[0], 'pointerup', 20, 300);
    expect(order()).toEqual(before);
  });
});

describe('corrupted persisted presets', () => {
  it('always yields unique ids, even when a de-duplicated id collides with a stored one', () => {
    const entry = { tool: 'pen', color: '#18181b', width: 1.8 };
    const out = sanitizeToolPresets([
      { ...entry, id: 'a-3' },
      { ...entry, id: 'a' },
      { ...entry, id: 'a' },
      { ...entry, id: 'a' },
    ]);
    expect(out).toHaveLength(4);
    expect(new Set(out.map((p) => p.id)).size).toBe(4);
  });
});
