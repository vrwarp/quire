import type { RefObject } from 'preact';
import { memo } from './memo';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  Check,
  Eraser,
  Hand,
  Highlighter,
  Lasso,
  PenTool,
  Plus,
  Redo2,
  Trash2,
  Type,
  Undo2,
} from 'lucide-preact';
import type {
  AppSettings,
  EraserMode,
  EraserSizePreset,
  PaperTheme,
  ToolKind,
  ToolPreset,
} from '../types';
import { resolveStrokeColor } from '../engine/canvasRenderer';
import { createId } from '../engine/storage';
import {
  computeLivePreviewMetrics,
  computeSizeStepDots,
  computeThicknessIndicatorPx,
  convertPresetTool,
  createNewPreset,
  DEFAULT_PEN_WIDTH_FACTOR,
  getCuratedColorsForTool,
  getSizeStepsForTool,
  MAX_TOOL_PRESETS,
  reorderPresets,
} from '../engine/toolPresets';

interface FloatingToolbarProps {
  settings: AppSettings;
  effectiveTool: ToolKind;
  activePreset: ToolPreset;
  activePagePaperTheme: PaperTheme;
  zoom: number;
  /** Typical rendered pen thickness as a fraction of preset width (from the note's own ink). */
  getPenWidthFactor?: () => number;
  closePopoverSignal: number;
  onSelectPreset: (preset: ToolPreset, skipSettingsUpdate?: boolean) => void;
  onSelectUtilityTool: (tool: 'eraser' | 'lasso' | 'text' | 'pan') => void;
  onUpdateSettings: (next: AppSettings) => void;
  onUndo: () => void;
  onRedo: () => void;
}

type OpenPopover =
  | { kind: 'preset'; presetId: string }
  | { kind: 'eraser' }
  | null;

interface DragState {
  presetId: string;
  pointerId: number;
  startX: number;
  startY: number;
  dragging: boolean;
  outsideToolbar: boolean;
  deleteArmed: boolean;
}

const LONG_PRESS_MS = 450;
const DELETE_HOLD_MS = 450;
const DRAG_THRESHOLD_PX = 6;
const OUTSIDE_MARGIN_PX = 28;

const ERASER_VISUAL_DIAMETER_PX: Record<EraserSizePreset, number> = {
  small: 8,
  medium: 14,
  large: 21,
};

const ghostTransform = (x: number, y: number): string =>
  `translate(${x}px, ${y}px) translate(-50%, -50%)`;

interface ToolbarActions {
  slotPointerDown: (preset: ToolPreset, e: PointerEvent) => void;
  slotClick: (preset: ToolPreset) => void;
  updatePreset: (presetId: string, updater: (prev: ToolPreset) => ToolPreset) => void;
  queueCustomColor: (presetId: string, color: string) => void;
  flushCustomColor: () => void;
  clickEraser: () => void;
  selectUtility: (tool: 'lasso' | 'text' | 'pan') => void;
  undo: () => void;
  redo: () => void;
}

// The parts below are memoized because the toolbar itself renders on every pen-down
// (closePopoverSignal) and zoom step. Handlers go through this ref, so they are never stale.
type ActionsRef = RefObject<ToolbarActions>;

const PresetSlotButton = memo(function PresetSlotButton({
  preset,
  semanticId,
  active,
  editMode,
  draggingSource,
  paperTheme,
  slotButtonRefs,
  actionsRef,
}: {
  preset: ToolPreset;
  semanticId: string | undefined;
  active: boolean;
  editMode: boolean;
  draggingSource: boolean;
  paperTheme: PaperTheme;
  slotButtonRefs: RefObject<Map<string, HTMLButtonElement>>;
  actionsRef: ActionsRef;
}) {
  const displayHex =
    preset.tool === 'highlighter'
      ? preset.color
      : resolveStrokeColor(preset.color, paperTheme, 'pen');
  const indicatorPx = computeThicknessIndicatorPx(preset.tool, preset.width);

  return (
    <button
      ref={(el) => {
        if (el) slotButtonRefs.current.set(preset.id, el);
        else slotButtonRefs.current.delete(preset.id);
      }}
      id={semanticId}
      type="button"
      class={`btn-icon tool-preset-btn ${active ? 'active' : ''} ${
        editMode ? 'editing' : ''
      } ${draggingSource ? 'dragging-source' : ''}`}
      data-preset-id={preset.id}
      data-preset-tool={preset.tool}
      data-canonical-color={preset.color}
      data-resolved-color={displayHex}
      data-width={preset.width}
      title={
        editMode
          ? 'Tap to configure, drag to reorder, or drag outside toolbar and hold to remove'
          : `${preset.tool === 'pen' ? 'Pen' : 'Highlighter'} (${preset.width} pt) — Tap active tool to customize, long-press to edit toolbar`
      }
      aria-label={`${preset.tool === 'pen' ? 'Pen' : 'Highlighter'} preset ${preset.width} pt`}
      aria-pressed={active}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={(e) => actionsRef.current.slotPointerDown(preset, e)}
      onClick={() => actionsRef.current.slotClick(preset)}
    >
      <span class="preset-icon-glyph" style={{ color: displayHex }}>
        {preset.tool === 'highlighter' ? <Highlighter size={17} /> : <PenTool size={17} />}
      </span>
      <span
        class={`preset-size-indicator ${preset.tool}`}
        style={{
          background: displayHex,
          height: `${indicatorPx}px`,
          width: preset.tool === 'highlighter' ? '16px' : `${Math.max(4, indicatorPx + 1.5)}px`,
          opacity: preset.tool === 'highlighter' ? 0.65 : 1,
        }}
      />
    </button>
  );
});

const UtilityButtons = memo(function UtilityButtons({
  effectiveTool,
  eraserMode,
  eraserButtonRef,
  actionsRef,
}: {
  effectiveTool: ToolKind;
  eraserMode: EraserMode;
  eraserButtonRef: RefObject<HTMLButtonElement | null>;
  actionsRef: ActionsRef;
}) {
  return (
    <>
      <button
        ref={eraserButtonRef}
        id="tool-eraser"
        type="button"
        class={`btn-icon ${effectiveTool === 'eraser' ? 'active' : ''}`}
        title={`Eraser (${eraserMode === 'stroke' ? 'Whole Stroke' : 'Partial Precision'}) — Tap again to configure`}
        aria-label="Eraser Tool"
        aria-pressed={effectiveTool === 'eraser'}
        onClick={() => actionsRef.current.clickEraser()}
      >
        <Eraser size={17} />
      </button>
      <button
        id="tool-lasso"
        type="button"
        class={`btn-icon ${effectiveTool === 'lasso' ? 'active' : ''}`}
        title="Lasso Select (Move, Resize, Recolor)"
        aria-label="Lasso Tool"
        aria-pressed={effectiveTool === 'lasso'}
        onClick={() => actionsRef.current.selectUtility('lasso')}
      >
        <Lasso size={17} />
      </button>
      <button
        id="tool-text"
        type="button"
        class={`btn-icon ${effectiveTool === 'text' ? 'active' : ''}`}
        title="Typed Text Box"
        aria-label="Text Tool"
        aria-pressed={effectiveTool === 'text'}
        onClick={() => actionsRef.current.selectUtility('text')}
      >
        <Type size={17} />
      </button>
      <button
        id="tool-pan"
        type="button"
        class={`btn-icon ${effectiveTool === 'pan' ? 'active' : ''}`}
        title="Read / Pan / Tap-to-Jump Audio & PDF Links"
        aria-label="Pan and Read Mode"
        aria-pressed={effectiveTool === 'pan'}
        onClick={() => actionsRef.current.selectUtility('pan')}
      >
        <Hand size={17} />
      </button>

      <span class="toolbar-divider" />

      <button
        id="btn-undo"
        type="button"
        class="btn-icon"
        title="Undo (Cmd+Z or 2-finger tap)"
        aria-label="Undo"
        onClick={() => actionsRef.current.undo()}
      >
        <Undo2 size={16} />
      </button>
      <button
        id="btn-redo"
        type="button"
        class="btn-icon"
        title="Redo (Cmd+Shift+Z or 3-finger tap)"
        aria-label="Redo"
        onClick={() => actionsRef.current.redo()}
      >
        <Redo2 size={16} />
      </button>
    </>
  );
});

const PresetPopover = memo(function PresetPopover({
  preset,
  left,
  top,
  paperTheme,
  zoom,
  getPenWidthFactor,
  popoverRef,
  actionsRef,
}: {
  preset: ToolPreset;
  left: number;
  top: number;
  paperTheme: PaperTheme;
  zoom: number;
  getPenWidthFactor?: () => number;
  popoverRef: RefObject<HTMLDivElement | null>;
  actionsRef: ActionsRef;
}) {
  const displayHex =
    preset.tool === 'highlighter'
      ? preset.color
      : resolveStrokeColor(preset.color, paperTheme, 'pen');
  const penFactor = getPenWidthFactor?.() ?? DEFAULT_PEN_WIDTH_FACTOR;
  const preview = computeLivePreviewMetrics(
    preset.tool,
    preset.width,
    zoom,
    40,
    penFactor
  );
  const sizeSteps = getSizeStepsForTool(preset.tool);
  const stepDots = computeSizeStepDots(preset.tool, zoom, 26, penFactor);
  const curatedColors = getCuratedColorsForTool(preset.tool);
  const isCustomColor = !curatedColors.some(
    (c) => c.toLowerCase() === preset.color.toLowerCase()
  );

  return (
    <div
      ref={popoverRef}
      id="preset-config-popover"
      class="toolbar-popover"
      role="dialog"
      aria-label="Configure Tool Preset"
      style={{ left: `${left}px`, top: `${top}px` }}
    >
      <div class="popover-header-row">
        <div class="popover-segmented" role="group" aria-label="Tool Type">
          <button
            id="btn-preset-type-pen"
            type="button"
            class={`popover-seg-btn ${preset.tool === 'pen' ? 'active' : ''}`}
            aria-pressed={preset.tool === 'pen'}
            onClick={() =>
              actionsRef.current.updatePreset(preset.id, (p) => convertPresetTool(p, 'pen'))
            }
          >
            <PenTool size={13} /> Pen
          </button>
          <button
            id="btn-preset-type-highlighter"
            type="button"
            class={`popover-seg-btn ${preset.tool === 'highlighter' ? 'active' : ''}`}
            aria-pressed={preset.tool === 'highlighter'}
            onClick={() =>
              actionsRef.current.updatePreset(preset.id, (p) => convertPresetTool(p, 'highlighter'))
            }
          >
            <Highlighter size={13} /> Highlighter
          </button>
        </div>
        <span class="popover-size-badge" data-testid="preset-width-readout">
          {preset.width} pt
        </span>
      </div>

      {/* Live 1:1 Zoom-Matched Stroke Preview */}
      <div
        class={`stroke-preview-box paper-${paperTheme}`}
        data-preview-px={preview.displayPx}
        data-preview-clamped={preview.clamped ? 'true' : 'false'}
      >
        <svg
          viewBox="0 0 220 58"
          width="220"
          height="58"
          class="stroke-preview-svg"
          aria-hidden="true"
        >
          {/* SVG presentation attributes must be kebab-case: Preact writes camelCase
              names verbatim and the browser then ignores them (1 px default stroke). */}
          <path
            d="M 22 33 C 68 15, 132 48, 198 25"
            fill="none"
            stroke={displayHex}
            stroke-width={preview.displayPx}
            stroke-linecap={preset.tool === 'highlighter' ? 'butt' : 'round'}
            stroke-opacity={
              preset.tool === 'highlighter'
                ? paperTheme === 'dark'
                  ? 0.34
                  : 0.4
                : 1
            }
          />
        </svg>
        <span class="stroke-preview-meta">
          {preview.clamped
            ? `Clamped · ${Math.round(zoom * 100)}% zoom`
            : `1:1 · ${Math.round(zoom * 100)}% zoom`}
        </span>
      </div>

      {/* Discrete Size Steps (no slider) */}
      <div class="popover-section">
        <div class="popover-section-label popover-section-label-row">
          <span>Stroke Size</span>
          <span class="popover-section-hint" data-testid="size-dots-scale">
            {stepDots.actualSize
              ? `actual size at ${Math.round(zoom * 100)}%`
              : 'scaled to fit'}
          </span>
        </div>
        <div class="size-steps-row" role="group" aria-label="Stroke Size Presets">
          {sizeSteps.map((step, stepIdx) => {
            const active = preset.width === step;
            const dotSize = stepDots.px[stepIdx];
            return (
              <button
                key={step}
                type="button"
                class={`size-step-btn ${active ? 'active' : ''}`}
                data-size-step={step}
                aria-pressed={active}
                title={`${step} pt`}
                onClick={() =>
                  actionsRef.current.updatePreset(preset.id, (p) => ({ ...p, width: step }))
                }
              >
                <span class="size-step-visual">
                  <span
                    class={`size-step-dot ${preset.tool}`}
                    style={{
                      background: displayHex,
                      width: preset.tool === 'highlighter' ? '18px' : `${dotSize}px`,
                      height: `${dotSize}px`,
                      opacity: preset.tool === 'highlighter' ? 0.65 : 1,
                    }}
                  />
                </span>
                <span class="size-step-label">{step}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Curated Color Swatches + Custom Color Picker */}
      <div class="popover-section">
        <div class="popover-section-label">Color</div>
        <div class="popover-swatch-grid">
          {curatedColors.map((hex) => {
            const swatchDisplay =
              preset.tool === 'highlighter'
                ? hex
                : resolveStrokeColor(hex, paperTheme, 'pen');
            const selected = preset.color.toLowerCase() === hex.toLowerCase();
            return (
              <button
                key={hex}
                type="button"
                class={`color-swatch ${selected ? 'active' : ''}`}
                style={{ background: swatchDisplay }}
                data-canonical-color={hex}
                data-resolved-color={swatchDisplay}
                aria-label={`Color ${swatchDisplay}`}
                aria-pressed={selected}
                onClick={() =>
                  actionsRef.current.updatePreset(preset.id, (p) => ({ ...p, color: hex }))
                }
              />
            );
          })}
          <label
            class={`color-swatch custom-color-swatch ${isCustomColor ? 'active' : ''}`}
            title="Pick custom color"
            aria-label="Pick custom color"
            style={isCustomColor ? { background: displayHex } : undefined}
          >
            <input
              id="input-custom-preset-color"
              type="color"
              value={preset.color}
              onInput={(e) => {
                const hex = (e.target as HTMLInputElement).value.toLowerCase();
                actionsRef.current.queueCustomColor(preset.id, hex);
              }}
              onChange={() => actionsRef.current.flushCustomColor()}
            />
          </label>
        </div>
      </div>
    </div>
  );
});

export const FloatingToolbar = memo(function FloatingToolbar({
  settings,
  effectiveTool,
  activePreset,
  activePagePaperTheme,
  zoom,
  getPenWidthFactor,
  closePopoverSignal,
  onSelectPreset,
  onSelectUtilityTool,
  onUpdateSettings,
  onUndo,
  onRedo,
}: FloatingToolbarProps) {
  const toolbarRef = useRef<HTMLElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const slotButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const eraserButtonRef = useRef<HTMLButtonElement | null>(null);

  const [openPopover, setOpenPopover] = useState<OpenPopover>(null);
  const [popoverPos, setPopoverPos] = useState<{ left: number; top: number } | null>(null);
  const [editMode, setEditMode] = useState(false);
  const [dragState, setDragState] = useState<DragState | null>(null);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  const dragStateRef = useRef(dragState);
  dragStateRef.current = dragState;
  // The drag ghost follows the pointer outside of state, so a move never re-renders the toolbar
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const ghostPosRef = useRef({ x: 0, y: 0 });

  const longPressTimerRef = useRef<number>(0);
  const releaseEarlyListenersRef = useRef<(() => void) | null>(null);
  const deleteHoldTimerRef = useRef<number>(0);
  const suppressNextClickRef = useRef<boolean>(false);
  const pendingNewPresetIdRef = useRef<string | null>(null);
  const pendingColorRef = useRef<{ presetId: string; color: string } | null>(null);
  const colorFrameRef = useRef<number>(0);

  const isVerticalDock = settings.toolbarDock === 'left' || settings.toolbarDock === 'right';
  const isInkActive = effectiveTool === 'pen' || effectiveTool === 'highlighter';

  // Close popover when user starts drawing on the canvas
  useEffect(() => {
    if (closePopoverSignal > 0) {
      setOpenPopover(null);
      setEditMode(false);
    }
  }, [closePopoverSignal]);

  // Open newly added preset's popover once its DOM button mounts
  useEffect(() => {
    const pendingId = pendingNewPresetIdRef.current;
    if (!pendingId) return;
    if (settings.toolPresets.some((p) => p.id === pendingId)) {
      pendingNewPresetIdRef.current = null;
      setOpenPopover({ kind: 'preset', presetId: pendingId });
    }
  }, [settings.toolPresets]);

  // Compute and clamp popover anchor position relative to target button. A layout effect, so the
  // popover is in the first painted frame instead of costing an extra one without it.
  useLayoutEffect(() => {
    if (!openPopover) {
      setPopoverPos(null);
      return;
    }

    const computePos = () => {
      const anchorEl =
        openPopover.kind === 'eraser'
          ? eraserButtonRef.current
          : slotButtonRefs.current.get(openPopover.presetId) ?? null;
      if (!anchorEl) return;

      const rect = anchorEl.getBoundingClientRect();
      const popWidth = openPopover.kind === 'eraser' ? 236 : 256;
      const popHeight = openPopover.kind === 'eraser' ? 196 : 318;
      const pad = 12;
      const gap = 10;

      let left = rect.left + rect.width / 2 - popWidth / 2;
      let top = rect.bottom + gap;

      if (settings.toolbarDock === 'left') {
        left = rect.right + gap;
        top = rect.top + rect.height / 2 - popHeight / 2;
      } else if (settings.toolbarDock === 'right') {
        left = rect.left - popWidth - gap;
        top = rect.top + rect.height / 2 - popHeight / 2;
      }

      left = Math.max(pad, Math.min(window.innerWidth - popWidth - pad, left));
      top = Math.max(56, Math.min(window.innerHeight - popHeight - pad, top));
      const next = { left: Math.round(left), top: Math.round(top) };
      setPopoverPos((prev) =>
        prev && prev.left === next.left && prev.top === next.top ? prev : next
      );
    };

    computePos();
    window.addEventListener('resize', computePos);
    return () => window.removeEventListener('resize', computePos);
  }, [openPopover, settings.toolbarDock, settings.toolPresets.length]);

  // Dismiss popover & edit mode on outside click or Escape
  useEffect(() => {
    if (!openPopover && !editMode) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (toolbarRef.current?.contains(target)) return;
      setOpenPopover(null);
      setEditMode(false);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Also abandon a live drag, or releasing it after Escape would still delete the preset
        cancelPresetDrag();
        setOpenPopover(null);
        setEditMode(false);
      }
    };

    // Capture phase: canvas text boxes stop pointerdown from bubbling to window.
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [openPopover, editMode]);

  // Cleanup timers on unmount. Animation frames stop in a hidden page, which may then be killed,
  // so a pending color is applied right away when that happens.
  useEffect(() => {
    const flushIfHidden = () => {
      if (document.visibilityState === 'hidden') actionsRef.current.flushCustomColor();
    };
    const flushNow = () => actionsRef.current.flushCustomColor();
    document.addEventListener('visibilitychange', flushIfHidden);
    window.addEventListener('pagehide', flushNow);
    return () => {
      document.removeEventListener('visibilitychange', flushIfHidden);
      window.removeEventListener('pagehide', flushNow);
      actionsRef.current.flushCustomColor();
      window.clearTimeout(longPressTimerRef.current);
      window.clearTimeout(deleteHoldTimerRef.current);
      releaseEarlyListenersRef.current?.();
    };
  }, []);

  const clearTimers = () => {
    window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = 0;
    window.clearTimeout(deleteHoldTimerRef.current);
    deleteHoldTimerRef.current = 0;
  };

  const takePendingColor = () => {
    const pending = pendingColorRef.current;
    pendingColorRef.current = null;
    window.cancelAnimationFrame(colorFrameRef.current);
    colorFrameRef.current = 0;
    return pending;
  };

  const updatePreset = (presetId: string, updater: (prev: ToolPreset) => ToolPreset) => {
    const cur = settingsRef.current;
    const pending = takePendingColor();
    const nextPresets = cur.toolPresets.map((p) => {
      const base = pending?.presetId === p.id ? { ...p, color: pending.color } : p;
      return p.id === presetId ? updater(base) : base;
    });
    const updated = nextPresets.find((p) => p.id === presetId);
    onUpdateSettings({
      ...cur,
      toolPresets: nextPresets,
    });
    if (updated && cur.activePresetId === presetId && isInkActive) {
      onSelectPreset(updated, true);
    }
  };

  // The native color picker fires "input" continuously while dragging, and every settings update
  // re-renders the app and writes to storage, so apply at most one color per frame.
  const queueCustomColor = (presetId: string, color: string) => {
    pendingColorRef.current = { presetId, color };
    if (!colorFrameRef.current) {
      colorFrameRef.current = window.requestAnimationFrame(() =>
        actionsRef.current.flushCustomColor()
      );
    }
  };

  const flushCustomColor = () => {
    const pending = pendingColorRef.current;
    if (pending) updatePreset(pending.presetId, (p) => p);
  };

  const handleAddPreset = () => {
    const cur = settingsRef.current;
    if (cur.toolPresets.length >= MAX_TOOL_PRESETS) return;
    const id = createId('preset');
    const created = createNewPreset(cur.toolPresets, id);
    pendingNewPresetIdRef.current = id;
    setEditMode(false);
    onUpdateSettings({
      ...cur,
      toolPresets: [...cur.toolPresets, created],
      activePresetId: created.id,
    });
    onSelectPreset(created, true);
  };

  const deletePresetById = (presetId: string) => {
    const cur = settingsRef.current;
    if (cur.toolPresets.length <= 1) return;
    const oldIdx = cur.toolPresets.findIndex((p) => p.id === presetId);
    if (oldIdx < 0) return;
    const nextPresets = cur.toolPresets.filter((p) => p.id !== presetId);
    let nextActiveId = cur.activePresetId;
    if (nextActiveId === presetId) {
      const fallback = nextPresets[Math.min(oldIdx, nextPresets.length - 1)];
      nextActiveId = fallback.id;
      if (isInkActive) {
        onSelectPreset(fallback, true);
      }
    }
    if (openPopover?.kind === 'preset' && openPopover.presetId === presetId) {
      setOpenPopover(null);
    }
    onUpdateSettings({
      ...cur,
      toolPresets: nextPresets,
      activePresetId: nextActiveId,
    });
  };

  const isPointOutsideToolbar = (clientX: number, clientY: number): boolean => {
    const el = toolbarRef.current;
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return (
      clientX < rect.left - OUTSIDE_MARGIN_PX ||
      clientX > rect.right + OUTSIDE_MARGIN_PX ||
      clientY < rect.top - OUTSIDE_MARGIN_PX ||
      clientY > rect.bottom + OUTSIDE_MARGIN_PX
    );
  };

  const maybeReorderDraggedPreset = (presetId: string, clientX: number, clientY: number) => {
    const cur = settingsRef.current;
    const fromIndex = cur.toolPresets.findIndex((p) => p.id === presetId);
    if (fromIndex < 0) return;

    // Slots are laid out in order, so walk outwards and stop at the first midpoint that was not
    // crossed: a move that reorders nothing measures the two neighbours instead of every slot.
    const coord = isVerticalDock ? clientY : clientX;
    const midOf = (index: number): number | null => {
      const btn = slotButtonRefs.current.get(cur.toolPresets[index].id);
      if (!btn) return null;
      const rect = btn.getBoundingClientRect();
      return isVerticalDock ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
    };
    let targetIndex = fromIndex;
    for (let i = fromIndex - 1; i >= 0; i--) {
      const mid = midOf(i);
      if (mid === null) continue;
      if (coord >= mid) break;
      targetIndex = i;
    }
    if (targetIndex === fromIndex) {
      for (let i = fromIndex + 1; i < cur.toolPresets.length; i++) {
        const mid = midOf(i);
        if (mid === null) continue;
        if (coord <= mid) break;
        targetIndex = i;
      }
    }

    if (targetIndex !== fromIndex) {
      const reordered = reorderPresets(cur.toolPresets, fromIndex, targetIndex);
      onUpdateSettings({
        ...cur,
        toolPresets: reordered,
      });
    }
  };

  const handlePresetPointerDown = (preset: ToolPreset, e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    clearTimers();
    // A long press or drag may end without a click, so a leftover flag must not eat this tap.
    suppressNextClickRef.current = false;
    const target = e.currentTarget as HTMLButtonElement;
    const startX = e.clientX;
    const startY = e.clientY;
    const pointerId = e.pointerId;

    if (editModeRef.current) {
      try {
        target.setPointerCapture(pointerId);
      } catch {
        // Synthetic events in tests may not support pointer capture
      }
      setDragState({
        presetId: preset.id,
        pointerId,
        startX,
        startY,
        dragging: false,
        outsideToolbar: false,
        deleteArmed: false,
      });
      return;
    }

    // Start long-press timer to enter macOS Dock-style edit mode
    const initDrag: DragState = {
      presetId: preset.id,
      pointerId,
      startX,
      startY,
      dragging: false,
      outsideToolbar: false,
      deleteArmed: false,
    };

    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = 0;
      suppressNextClickRef.current = true;
      setOpenPopover(null);
      setEditMode(true);
      try {
        target.setPointerCapture(pointerId);
      } catch {
        // Ignore if pointer already released
      }
      setDragState(initDrag);
    }, LONG_PRESS_MS);

    // Track early movement before long-press fires so normal drags/scrolls cancel it
    const onEarlyMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
      if (dist > DRAG_THRESHOLD_PX && longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = 0;
      }
    };
    const onEarlyEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = 0;
      }
      releaseEarlyListeners();
    };
    const releaseEarlyListeners = () => {
      window.removeEventListener('pointermove', onEarlyMove);
      window.removeEventListener('pointerup', onEarlyEnd);
      window.removeEventListener('pointercancel', onEarlyEnd);
      if (releaseEarlyListenersRef.current === releaseEarlyListeners) {
        releaseEarlyListenersRef.current = null;
      }
    };
    // A new press supersedes the previous one, so its listeners must not cancel this timer.
    releaseEarlyListenersRef.current?.();
    releaseEarlyListenersRef.current = releaseEarlyListeners;
    window.addEventListener('pointermove', onEarlyMove);
    window.addEventListener('pointerup', onEarlyEnd);
    window.addEventListener('pointercancel', onEarlyEnd);
  };

  const handlePresetPointerMove = (e: PointerEvent) => {
    const curDrag = dragStateRef.current;
    if (!curDrag || curDrag.pointerId !== e.pointerId) return;
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      // The mouseup was lost (window switch, native menu): abandon the drag instead of following
      // a mouse that no longer holds the button.
      cancelPresetDrag();
      return;
    }

    const dist = Math.hypot(e.clientX - curDrag.startX, e.clientY - curDrag.startY);
    const dragging = curDrag.dragging || dist > DRAG_THRESHOLD_PX;
    if (!dragging) return;

    suppressNextClickRef.current = true;
    if (!curDrag.dragging) {
      setOpenPopover(null);
    }
    ghostPosRef.current = { x: e.clientX, y: e.clientY };
    if (ghostRef.current) {
      ghostRef.current.style.transform = ghostTransform(e.clientX, e.clientY);
    }
    const outside = isPointOutsideToolbar(e.clientX, e.clientY);
    const canDelete = settingsRef.current.toolPresets.length > 1;

    if (!outside) {
      if (deleteHoldTimerRef.current) {
        window.clearTimeout(deleteHoldTimerRef.current);
        deleteHoldTimerRef.current = 0;
      }
      maybeReorderDraggedPreset(curDrag.presetId, e.clientX, e.clientY);
      if (!curDrag.dragging || curDrag.outsideToolbar || curDrag.deleteArmed) {
        setDragState({ ...curDrag, dragging: true, outsideToolbar: false, deleteArmed: false });
      }
    } else {
      if (!curDrag.outsideToolbar && canDelete && !deleteHoldTimerRef.current) {
        deleteHoldTimerRef.current = window.setTimeout(() => {
          deleteHoldTimerRef.current = 0;
          setDragState((prev) => (prev && prev.outsideToolbar ? { ...prev, deleteArmed: true } : prev));
        }, DELETE_HOLD_MS);
      }
      if (!curDrag.dragging || !curDrag.outsideToolbar) {
        setDragState({ ...curDrag, dragging: true, outsideToolbar: true });
      }
    }
  };

  const cancelPresetDrag = () => {
    window.clearTimeout(deleteHoldTimerRef.current);
    deleteHoldTimerRef.current = 0;
    setDragState(null);
  };

  const finishPresetDrag = (e: PointerEvent) => {
    const curDrag = dragStateRef.current;
    if (!curDrag || curDrag.pointerId !== e.pointerId) return;
    window.clearTimeout(deleteHoldTimerRef.current);
    deleteHoldTimerRef.current = 0;

    // A pointercancel (system gesture, app switch) is not a release: never delete on it.
    if (
      e.type === 'pointerup' &&
      curDrag.dragging &&
      curDrag.outsideToolbar &&
      curDrag.deleteArmed
    ) {
      deletePresetById(curDrag.presetId);
    }
    setDragState(null);
  };

  // A live drag is tracked on window, not on the slot button: reordering moves the dragged
  // button in the DOM, which drops its pointer capture, so a release away from the slots would
  // never reach the button and the drag would stay stuck.
  const dragHandlersRef = useRef({ move: handlePresetPointerMove, finish: finishPresetDrag });
  dragHandlersRef.current = { move: handlePresetPointerMove, finish: finishPresetDrag };
  const isDragTracked = dragState !== null;
  useLayoutEffect(() => {
    if (!isDragTracked) return;
    const onMove = (e: PointerEvent) => dragHandlersRef.current.move(e);
    const onEnd = (e: PointerEvent) => dragHandlersRef.current.finish(e);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onEnd, true);
    return () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onEnd, true);
    };
  }, [isDragTracked]);

  const handlePresetClick = (preset: ToolPreset) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (editMode) {
      setOpenPopover((prev) =>
        prev?.kind === 'preset' && prev.presetId === preset.id
          ? null
          : { kind: 'preset', presetId: preset.id }
      );
      return;
    }
    const isCurrentlyActive = isInkActive && activePreset.id === preset.id;
    if (isCurrentlyActive) {
      setOpenPopover((prev) =>
        prev?.kind === 'preset' && prev.presetId === preset.id
          ? null
          : { kind: 'preset', presetId: preset.id }
      );
      return;
    }
    setOpenPopover(null);
    onSelectPreset(preset);
  };

  const handleEraserClick = () => {
    if (editMode) setEditMode(false);
    if (effectiveTool === 'eraser') {
      setOpenPopover((prev) => (prev?.kind === 'eraser' ? null : { kind: 'eraser' }));
      return;
    }
    setOpenPopover(null);
    onSelectUtilityTool('eraser');
  };

  const actions: ToolbarActions = {
    slotPointerDown: handlePresetPointerDown,
    slotClick: handlePresetClick,
    updatePreset,
    queueCustomColor,
    flushCustomColor,
    clickEraser: handleEraserClick,
    selectUtility: (tool) => {
      setOpenPopover(null);
      setEditMode(false);
      onSelectUtilityTool(tool);
    },
    undo: onUndo,
    redo: onRedo,
  };
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  // Identify first pen and first highlighter preset for stable semantic IDs
  const firstPenId = settings.toolPresets.find((p) => p.tool === 'pen')?.id;
  const firstHlId = settings.toolPresets.find((p) => p.tool === 'highlighter')?.id;

  const popoverPreset =
    openPopover?.kind === 'preset'
      ? settings.toolPresets.find((p) => p.id === openPopover.presetId) ?? null
      : null;

  const draggedPreset =
    dragState?.dragging
      ? settings.toolPresets.find((p) => p.id === dragState.presetId) ?? null
      : null;

  return (
    <>
      <nav
        ref={toolbarRef}
        class={`ink-toolbar dock-${settings.toolbarDock} ${editMode ? 'is-editing' : ''}`}
        aria-label="Drawing Tools"
      >
        <div class="preset-slot-group" role="group" aria-label="Ink Tool Presets">
          {settings.toolPresets.map((preset) => (
            <PresetSlotButton
              key={preset.id}
              preset={preset}
              semanticId={
                preset.id === firstPenId
                  ? 'tool-pen'
                  : preset.id === firstHlId
                  ? 'tool-highlighter'
                  : undefined
              }
              active={isInkActive && activePreset.id === preset.id}
              editMode={editMode}
              draggingSource={!!dragState?.dragging && dragState.presetId === preset.id}
              paperTheme={activePagePaperTheme}
              slotButtonRefs={slotButtonRefs}
              actionsRef={actionsRef}
            />
          ))}

          {editMode && settings.toolPresets.length < MAX_TOOL_PRESETS && (
            <button
              id="btn-add-preset"
              type="button"
              class="btn-icon preset-add-btn"
              title="Add new tool preset"
              aria-label="Add new tool preset"
              onClick={handleAddPreset}
            >
              <Plus size={16} />
            </button>
          )}
        </div>

        {editMode && (
          <button
            id="btn-toolbar-edit-done"
            type="button"
            class="toolbar-done-btn"
            title="Finish editing toolbar"
            aria-label="Done editing toolbar"
            onClick={() => {
              setEditMode(false);
              setOpenPopover(null);
            }}
          >
            <Check size={13} />
            <span>Done</span>
          </button>
        )}

        <span class="toolbar-divider" />

        <UtilityButtons
          effectiveTool={effectiveTool}
          eraserMode={settings.eraserMode}
          eraserButtonRef={eraserButtonRef}
          actionsRef={actionsRef}
        />
      </nav>

      {/* Preset Configuration Popover */}
      {popoverPreset && popoverPos && (
        <PresetPopover
          preset={popoverPreset}
          left={popoverPos.left}
          top={popoverPos.top}
          paperTheme={activePagePaperTheme}
          zoom={zoom}
          getPenWidthFactor={getPenWidthFactor}
          popoverRef={popoverRef}
          actionsRef={actionsRef}
        />
      )}

      {/* Eraser Configuration Popover */}
      {openPopover?.kind === 'eraser' && popoverPos && (
        <div
          ref={popoverRef}
          id="eraser-config-popover"
          class="toolbar-popover eraser-popover"
          role="dialog"
          aria-label="Configure Eraser"
          style={{ left: `${popoverPos.left}px`, top: `${popoverPos.top}px` }}
        >
          <div class="popover-section">
            <div class="popover-section-label">Eraser Mode</div>
            <div class="popover-segmented" role="group" aria-label="Eraser Mode">
              {(['partial', 'stroke'] as EraserMode[]).map((mode) => {
                const active = settings.eraserMode === mode;
                return (
                  <button
                    key={mode}
                    id={mode === 'partial' ? 'btn-eraser-mode-partial' : 'btn-eraser-mode-stroke'}
                    type="button"
                    class={`popover-seg-btn ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    onClick={() => onUpdateSettings({ ...settings, eraserMode: mode })}
                  >
                    {mode === 'partial' ? 'Partial' : 'Whole Stroke'}
                  </button>
                );
              })}
            </div>
          </div>

          <div class="popover-section">
            <div class="popover-section-label">Eraser Size</div>
            <div class="eraser-size-row" role="group" aria-label="Eraser Size">
              {(['small', 'medium', 'large'] as const).map((sz) => {
                const active = (settings.eraserSize ?? 'medium') === sz;
                const d = ERASER_VISUAL_DIAMETER_PX[sz];
                return (
                  <button
                    key={sz}
                    id={`btn-eraser-size-${sz}`}
                    type="button"
                    class={`size-step-btn ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    title={`Eraser size: ${sz}`}
                    onClick={() => onUpdateSettings({ ...settings, eraserSize: sz })}
                  >
                    <span class="size-step-visual">
                      <span
                        class="eraser-size-circle"
                        style={{ width: `${d}px`, height: `${d}px` }}
                      />
                    </span>
                    <span class="size-step-label">{sz[0].toUpperCase()}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <button
            id="btn-eraser-auto-return"
            type="button"
            class={`popover-toggle-row ${settings.eraserAutoReturn ? 'active' : ''}`}
            aria-pressed={settings.eraserAutoReturn}
            onClick={() =>
              onUpdateSettings({ ...settings, eraserAutoReturn: !settings.eraserAutoReturn })
            }
          >
            <span>Auto-return to Pen</span>
            <span class={`toggle-pill ${settings.eraserAutoReturn ? 'on' : ''}`} />
          </button>
        </div>
      )}

      {/* Floating Ghost when dragging a preset in Edit Mode */}
      {draggedPreset && dragState && (
        <div
          ref={ghostRef}
          class={`preset-drag-ghost ${dragState.deleteArmed ? 'delete-armed' : ''} ${
            dragState.outsideToolbar ? 'outside' : ''
          }`}
          style={{
            left: '0px',
            top: '0px',
            transform: ghostTransform(ghostPosRef.current.x, ghostPosRef.current.y),
          }}
          aria-live="polite"
        >
          <div class="preset-drag-ghost-icon">
            {dragState.deleteArmed ? (
              <Trash2 size={18} />
            ) : draggedPreset.tool === 'highlighter' ? (
              <Highlighter
                size={18}
                style={{ color: draggedPreset.color }}
              />
            ) : (
              <PenTool
                size={18}
                style={{
                  color: resolveStrokeColor(draggedPreset.color, activePagePaperTheme, 'pen'),
                }}
              />
            )}
          </div>
          {dragState.outsideToolbar && settings.toolPresets.length > 1 && (
            <span class="preset-drag-badge">
              {dragState.deleteArmed ? 'Release to remove' : 'Hold to remove'}
            </span>
          )}
        </div>
      )}
    </>
  );
});
