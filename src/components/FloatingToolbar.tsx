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
  currentX: number;
  currentY: number;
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

export function FloatingToolbar({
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

  const longPressTimerRef = useRef<number>(0);
  const releaseEarlyListenersRef = useRef<(() => void) | null>(null);
  const deleteHoldTimerRef = useRef<number>(0);
  const suppressNextClickRef = useRef<boolean>(false);
  const pendingNewPresetIdRef = useRef<string | null>(null);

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

  // Compute and clamp popover anchor position relative to target button
  useEffect(() => {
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
      setPopoverPos({ left: Math.round(left), top: Math.round(top) });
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

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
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

  const updatePreset = (presetId: string, updater: (prev: ToolPreset) => ToolPreset) => {
    const cur = settingsRef.current;
    const nextPresets = cur.toolPresets.map((p) => (p.id === presetId ? updater(p) : p));
    const updated = nextPresets.find((p) => p.id === presetId);
    onUpdateSettings({
      ...cur,
      toolPresets: nextPresets,
    });
    if (updated && cur.activePresetId === presetId && isInkActive) {
      onSelectPreset(updated, true);
    }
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

    let targetIndex = fromIndex;
    for (let i = 0; i < cur.toolPresets.length; i++) {
      const p = cur.toolPresets[i];
      const btn = slotButtonRefs.current.get(p.id);
      if (!btn) continue;
      const rect = btn.getBoundingClientRect();
      const mid = isVerticalDock ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
      const coord = isVerticalDock ? clientY : clientX;
      if (i < fromIndex && coord < mid) {
        targetIndex = i;
        break;
      }
      if (i > fromIndex && coord > mid) {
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
        currentX: startX,
        currentY: startY,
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
      currentX: startX,
      currentY: startY,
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
    const outside = isPointOutsideToolbar(e.clientX, e.clientY);
    const canDelete = settingsRef.current.toolPresets.length > 1;

    if (!outside) {
      if (deleteHoldTimerRef.current) {
        window.clearTimeout(deleteHoldTimerRef.current);
        deleteHoldTimerRef.current = 0;
      }
      maybeReorderDraggedPreset(curDrag.presetId, e.clientX, e.clientY);
      setDragState({
        ...curDrag,
        currentX: e.clientX,
        currentY: e.clientY,
        dragging: true,
        outsideToolbar: false,
        deleteArmed: false,
      });
    } else {
      if (!curDrag.outsideToolbar && canDelete && !deleteHoldTimerRef.current) {
        deleteHoldTimerRef.current = window.setTimeout(() => {
          deleteHoldTimerRef.current = 0;
          setDragState((prev) => (prev && prev.outsideToolbar ? { ...prev, deleteArmed: true } : prev));
        }, DELETE_HOLD_MS);
      }
      setDragState({
        ...curDrag,
        currentX: e.clientX,
        currentY: e.clientY,
        dragging: true,
        outsideToolbar: true,
      });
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
          {settings.toolPresets.map((preset) => {
            const isSlotActive = isInkActive && activePreset.id === preset.id;
            const isDraggingThis = dragState?.dragging && dragState.presetId === preset.id;
            const displayHex =
              preset.tool === 'highlighter'
                ? preset.color
                : resolveStrokeColor(preset.color, activePagePaperTheme, 'pen');
            const indicatorPx = computeThicknessIndicatorPx(preset.tool, preset.width);
            const semanticId =
              preset.id === firstPenId
                ? 'tool-pen'
                : preset.id === firstHlId
                ? 'tool-highlighter'
                : undefined;

            return (
              <button
                key={preset.id}
                ref={(el) => {
                  if (el) slotButtonRefs.current.set(preset.id, el);
                  else slotButtonRefs.current.delete(preset.id);
                }}
                id={semanticId}
                type="button"
                class={`btn-icon tool-preset-btn ${isSlotActive ? 'active' : ''} ${
                  editMode ? 'editing' : ''
                } ${isDraggingThis ? 'dragging-source' : ''}`}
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
                aria-pressed={isSlotActive}
                onContextMenu={(e) => e.preventDefault()}
                onPointerDown={(e) => handlePresetPointerDown(preset, e)}
                onClick={() => handlePresetClick(preset)}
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
          })}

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

        <button
          ref={eraserButtonRef}
          id="tool-eraser"
          type="button"
          class={`btn-icon ${effectiveTool === 'eraser' ? 'active' : ''}`}
          title={`Eraser (${settings.eraserMode === 'stroke' ? 'Whole Stroke' : 'Partial Precision'}) — Tap again to configure`}
          aria-label="Eraser Tool"
          aria-pressed={effectiveTool === 'eraser'}
          onClick={handleEraserClick}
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
          onClick={() => {
            setOpenPopover(null);
            setEditMode(false);
            onSelectUtilityTool('lasso');
          }}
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
          onClick={() => {
            setOpenPopover(null);
            setEditMode(false);
            onSelectUtilityTool('text');
          }}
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
          onClick={() => {
            setOpenPopover(null);
            setEditMode(false);
            onSelectUtilityTool('pan');
          }}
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
          onClick={onUndo}
        >
          <Undo2 size={16} />
        </button>
        <button
          id="btn-redo"
          type="button"
          class="btn-icon"
          title="Redo (Cmd+Shift+Z or 3-finger tap)"
          aria-label="Redo"
          onClick={onRedo}
        >
          <Redo2 size={16} />
        </button>
      </nav>

      {/* Preset Configuration Popover */}
      {popoverPreset && popoverPos && (
        <div
          ref={popoverRef}
          id="preset-config-popover"
          class="toolbar-popover"
          role="dialog"
          aria-label="Configure Tool Preset"
          style={{ left: `${popoverPos.left}px`, top: `${popoverPos.top}px` }}
        >
          {(() => {
            const displayHex =
              popoverPreset.tool === 'highlighter'
                ? popoverPreset.color
                : resolveStrokeColor(popoverPreset.color, activePagePaperTheme, 'pen');
            const penFactor = getPenWidthFactor?.() ?? DEFAULT_PEN_WIDTH_FACTOR;
            const preview = computeLivePreviewMetrics(
              popoverPreset.tool,
              popoverPreset.width,
              zoom,
              40,
              penFactor
            );
            const sizeSteps = getSizeStepsForTool(popoverPreset.tool);
            const stepDots = computeSizeStepDots(popoverPreset.tool, zoom, 26, penFactor);
            const curatedColors = getCuratedColorsForTool(popoverPreset.tool);
            const isCustomColor = !curatedColors.some(
              (c) => c.toLowerCase() === popoverPreset.color.toLowerCase()
            );

            return (
              <>
                <div class="popover-header-row">
                  <div class="popover-segmented" role="group" aria-label="Tool Type">
                    <button
                      id="btn-preset-type-pen"
                      type="button"
                      class={`popover-seg-btn ${popoverPreset.tool === 'pen' ? 'active' : ''}`}
                      aria-pressed={popoverPreset.tool === 'pen'}
                      onClick={() =>
                        updatePreset(popoverPreset.id, (p) => convertPresetTool(p, 'pen'))
                      }
                    >
                      <PenTool size={13} /> Pen
                    </button>
                    <button
                      id="btn-preset-type-highlighter"
                      type="button"
                      class={`popover-seg-btn ${popoverPreset.tool === 'highlighter' ? 'active' : ''}`}
                      aria-pressed={popoverPreset.tool === 'highlighter'}
                      onClick={() =>
                        updatePreset(popoverPreset.id, (p) => convertPresetTool(p, 'highlighter'))
                      }
                    >
                      <Highlighter size={13} /> Highlighter
                    </button>
                  </div>
                  <span class="popover-size-badge" data-testid="preset-width-readout">
                    {popoverPreset.width} pt
                  </span>
                </div>

                {/* Live 1:1 Zoom-Matched Stroke Preview */}
                <div
                  class={`stroke-preview-box paper-${activePagePaperTheme}`}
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
                      stroke-linecap={popoverPreset.tool === 'highlighter' ? 'butt' : 'round'}
                      stroke-opacity={
                        popoverPreset.tool === 'highlighter'
                          ? activePagePaperTheme === 'dark'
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
                      const active = popoverPreset.width === step;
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
                            updatePreset(popoverPreset.id, (p) => ({ ...p, width: step }))
                          }
                        >
                          <span class="size-step-visual">
                            <span
                              class={`size-step-dot ${popoverPreset.tool}`}
                              style={{
                                background: displayHex,
                                width: popoverPreset.tool === 'highlighter' ? '18px' : `${dotSize}px`,
                                height: `${dotSize}px`,
                                opacity: popoverPreset.tool === 'highlighter' ? 0.65 : 1,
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
                        popoverPreset.tool === 'highlighter'
                          ? hex
                          : resolveStrokeColor(hex, activePagePaperTheme, 'pen');
                      const selected = popoverPreset.color.toLowerCase() === hex.toLowerCase();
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
                            updatePreset(popoverPreset.id, (p) => ({ ...p, color: hex }))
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
                        value={popoverPreset.color}
                        onInput={(e) => {
                          const hex = (e.target as HTMLInputElement).value.toLowerCase();
                          updatePreset(popoverPreset.id, (p) => ({ ...p, color: hex }));
                        }}
                      />
                    </label>
                  </div>
                </div>
              </>
            );
          })()}
        </div>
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
          class={`preset-drag-ghost ${dragState.deleteArmed ? 'delete-armed' : ''} ${
            dragState.outsideToolbar ? 'outside' : ''
          }`}
          style={{
            left: `${dragState.currentX}px`,
            top: `${dragState.currentY}px`,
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
}
