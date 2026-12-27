import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  ChevronLeft,
  Download,
  ImagePlus,
  Layers,
  Mic,
  MicOff,
  Moon,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Square,
  Star,
  Tag,
  ZoomIn,
  ZoomOut,
} from 'lucide-preact';
import type {
  AppSettings,
  BBox,
  EraserSizePreset,
  ImageItem,
  NoteDocument,
  PageDescriptor,
  PaperTheme,
  ResolvedTheme,
  StrokePoint,
  TelemetrySnapshot,
  TextBoxItem,
  ToolKind,
  ToolPreset,
  UndoCommand,
  VectorStroke,
} from '../types';
import { ProMotionGovernor } from '../engine/promotion';
import { createScrollBus } from '../engine/scrollBus';
import { popApplicableCommand, rebaseStrokeEdit } from '../engine/strokeHistory';
import {
  OneEuroFilter,
  StylusKinematicPredictor,
  computeBBox,
  generateOrderKey,
  hitTestStroke,
  partialEraseStroke,
  strokeInLasso,
} from '../engine/inkMath';
import {
  MULTI_FINGER_TAP_MAX_MS,
  PalmRejectionGuard,
  attachMultiFingerUndoRedo,
  getScopedFingerTouches,
  hasPinchExceededSlop,
  hasPinchZoomIntent,
  pinchZoomSlop,
  pinchZoomSpan,
  hasStylusTouch,
  isPalmSizedContact,
  isPalmSizedTouch,
  unpackPointerSamples,
} from '../engine/inputRouter';
import { captureNearbyZoomAnchor } from '../engine/nearbyZoomAnchor';
import { zoomAnchorOffset, type ZoomAnchor } from '../engine/zoomAnchor';
import { inputTraceRecorder } from '../engine/inputRecorder';
import {
  ArbitrationDecision,
  InputFlagBits,
  InputTypeCode,
  encodePointerType,
} from '../engine/inputRecorderProtocol';
import { formatDuration, type RecordingState } from '../engine/audio';
import { createBlankPage, createId, quireStorage } from '../engine/storage';
import { drawVectorStroke, resolveStrokeColor } from '../engine/canvasRenderer';
import { pdfEngine } from '../engine/pdfEngine';
import { ReplayTimeTracker } from '../engine/replayTime';
import { resolveEffectivePaperTheme, shouldInvertPdfCanvas } from '../engine/theme';
import {
  DEFAULT_PEN_WIDTH_FACTOR,
  estimatePenWidthFactor,
  resolveActivePreset,
} from '../engine/toolPresets';
import {
  PageSpatialIndex,
  computePageLayoutOffsets,
  findActivePageIndexBinary,
  type PageLayoutOffsets,
} from '../engine/spatialIndex';
import {
  collectRevealTimes,
  countRevealed,
  createActiveStrokeLookup,
} from '../engine/replayTimeline';
import { generateAndCacheThumbnail } from '../engine/thumbnails';
import { logDiagnostic } from '../engine/diagnostics';
import type { InkWorkerMessage } from '../workers/ink.worker';
import { FloatingToolbar } from './FloatingToolbar';
import { PageSlot } from './PageSlot';

const EMPTY_STROKES: VectorStroke[] = [];
const EMPTY_TEXTBOXES: TextBoxItem[] = [];
const EMPTY_IMAGES: ImageItem[] = [];
const EMPTY_HIDDEN_IDS = new Set<string>();

/**
 * Double-tap zoom stays disarmed this long after the last Apple Pencil contact. The gaps
 * between handwritten strokes run to several hundred ms, far past the 250 ms palm cooldown.
 */
const DOUBLE_TAP_PEN_QUIET_MS = 1000;
/** Glide for whatever a released zoom gesture could not keep in place (an edge, Fit Width). */
const ZOOM_SETTLE_MS = 200;
/** How often playback refreshes the timeline UI; the ink replay itself runs every tick. */
const PLAYBACK_UI_INTERVAL_MS = 100;
/** Quiet time after the last viewport resize before the wet canvas is reallocated. */
const WET_RESIZE_SETTLE_MS = 100;
/** Pages whose stroke index is kept: the visible ones plus a few to come back to. */
const MAX_SPATIAL_INDEXES = 8;
/** Minimum time between updates of the live ink latency badge. */
const TELEMETRY_BADGE_INTERVAL_MS = 250;

// Last measured pen thickness factor (see `estimatePenWidthFactor`), kept across notes so a
// blank note previews with the writer's usual pressure instead of the generic default.
let lastPenWidthFactor: number | null = null;
const ERASER_SIZE_PX: Record<EraserSizePreset, number> = {
  small: 8,
  medium: 16,
  large: 30,
};

interface NoteEditorProps {
  note: NoteDocument;
  settings: AppSettings;
  resolvedTheme: ResolvedTheme;
  sidebarCollapsed: boolean;
  recordingState: RecordingState;
  recordingNoteId: string | null;
  recordingSessionId: string | null;
  recordingElapsedMs: number;
  getRecordingElapsedMs: () => number;
  onToggleRecording: (noteId: string) => Promise<string | null>;
  onStopRecording: () => Promise<void>;
  onToggleSidebar: () => void;
  onBackToLibrary: () => void;
  onUpdateNote: (updated: NoteDocument, dirtyPageIds?: string[]) => void;
  onUpdateSettings: (next: AppSettings) => void;
  onOpenPageManager: (activePageIndex: number) => void;
  onOpenExport: (activePageIndex: number) => void;
  onToast: (msg: string, durationMs?: number) => void;
  jumpToPageRequest: number | null;
  onClearJumpRequest: () => void;
}

interface StrokeEdit {
  cmd: UndoCommand;
  pageId: string;
  after: VectorStroke[];
}

/**
 * Built outside mutatePageStrokes on purpose: closures sharing a scope share their captured
 * variables, so an inline version would pin `before`/`after` on the Add stroke entries too.
 */
function createSnapshotEdit(
  description: string,
  pageId: string,
  current: () => VectorStroke[],
  apply: (list: VectorStroke[]) => void,
  before: VectorStroke[],
  after: VectorStroke[]
): StrokeEdit {
  const cmd: UndoCommand = {
    description,
    pageId,
    undo: () => apply(rebaseStrokeEdit(current(), edit.after, before)),
    redo: () => apply(rebaseStrokeEdit(current(), before, edit.after)),
  };
  const edit: StrokeEdit = { cmd, pageId, after };
  return edit;
}

export function NoteEditor({
  note,
  settings,
  resolvedTheme,
  sidebarCollapsed,
  recordingState,
  recordingNoteId,
  recordingSessionId,
  recordingElapsedMs,
  getRecordingElapsedMs,
  onToggleRecording,
  onStopRecording,
  onBackToLibrary,
  onUpdateNote,
  onUpdateSettings,
  onOpenPageManager,
  onOpenExport,
  onToast,
  jumpToPageRequest,
  onClearJumpRequest,
}: NoteEditorProps) {
  const editorShellRef = useRef<HTMLDivElement>(null);
  const stageWrapperRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const pagesTrackRef = useRef<HTMLDivElement>(null);
  const wetCanvasRef = useRef<HTMLCanvasElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const hzPillRef = useRef<HTMLSpanElement>(null);
  const hzLatencySpanRef = useRef<HTMLSpanElement>(null);
  const pendingScrollRestoreRef = useRef<{ anchor: ZoomAnchor; settle: boolean } | null>(null);
  const zoomSettleRef = useRef<Animation | null>(null);
  const pinchActiveRef = useRef(false);

  const workerRef = useRef<Worker | null>(null);
  const fallbackWetCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const wetDprRef = useRef(1);
  // Main-thread fallback: device-px area last drawn, and the bounds of the points of stroke `seq`
  const fallbackDirtyRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const fallbackBoundsRef = useRef<{ seq: number; counted: number; box: BBox } | null>(null);
  const flushWetResizeRef = useRef<(() => void) | null>(null);
  const wetSeqRef = useRef(0);
  const governorRef = useRef<ProMotionGovernor | null>(null);
  const palmGuardRef = useRef(new PalmRejectionGuard(250));
  const lastPointerMoveRef = useRef({ pointerId: -1, timeStamp: -1, x: 0, y: 0 });
  const filterXRef = useRef(new OneEuroFilter(22.0, 0.35));
  const filterYRef = useRef(new OneEuroFilter(22.0, 0.35));
  const predictorRef = useRef(new StylusKinematicPredictor());
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioObjectUrlRef = useRef<string | null>(null);
  const spatialIndexMapRef = useRef<Map<string, PageSpatialIndex>>(new Map());
  const undoStackRef = useRef<UndoCommand[]>([]);
  const redoStackRef = useRef<UndoCommand[]>([]);

  const activePreset = resolveActivePreset(settings.toolPresets, settings.activePresetId);
  const [tool, setTool] = useState<ToolKind>(activePreset.tool);
  const [closePopoverSignal, setClosePopoverSignal] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [fitWidthMode, setFitWidthMode] = useState(true);
  const [activePageIndex, setActivePageIndex] = useState(0);
  const [selectedTextBoxId, setSelectedTextBoxId] = useState<string | null>(null);
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [tagInputOpen, setTagInputOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState('');

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const fitWidthModeRef = useRef(fitWidthMode);
  fitWidthModeRef.current = fitWidthMode;

  const cancelZoomSettle = useCallback(() => {
    zoomSettleRef.current?.cancel();
    zoomSettleRef.current = null;
  }, []);

  /** The spot on a page currently displayed under a viewport point (see engine/zoomAnchor). */
  const captureViewAnchor = useCallback((clientX: number, clientY: number) => {
    const track = pagesTrackRef.current;
    if (!track) return null;
    const horizontal = noteRef.current.scrollDirection !== 'vertical';
    const rectAt = (i: number) => track.children[i].getBoundingClientRect();
    return captureNearbyZoomAnchor(track.children.length, rectAt, horizontal, clientX, clientY);
  }, []);

  /**
   * Scrolls the anchored spot back under its viewport point once the new zoom is laid out.
   * With `settle`, whatever the scroll range cannot absorb (the top edge, or Fit Width, which
   * has a single horizontal position) glides into place instead of snapping.
   */
  const applyZoomAnchor = useCallback(
    (anchor: ZoomAnchor, settle: boolean) => {
      const scroller = scrollerRef.current;
      const track = pagesTrackRef.current;
      const slot = track?.children[anchor.pageIndex];
      if (!scroller || !track || !slot) return;
      cancelZoomSettle();
      const offset = zoomAnchorOffset(anchor, slot.getBoundingClientRect());
      scroller.scrollLeft += offset.dx;
      scroller.scrollTop += offset.dy;
      if (!settle || typeof track.animate !== 'function') return;
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const rest = zoomAnchorOffset(anchor, slot.getBoundingClientRect());
      if (Math.hypot(rest.dx, rest.dy) < 1) return;
      const anim = track.animate(
        [
          { transform: `translate3d(${-rest.dx}px, ${-rest.dy}px, 0)` },
          { transform: 'translate3d(0, 0, 0)' },
        ],
        { duration: ZOOM_SETTLE_MS, easing: 'cubic-bezier(0.25, 0.46, 0.45, 0.94)' }
      );
      zoomSettleRef.current = anim;
      const release = () => {
        if (zoomSettleRef.current === anim) zoomSettleRef.current = null;
      };
      anim.onfinish = release;
      anim.oncancel = release;
    },
    [cancelZoomSettle]
  );
  const activePageIndexRef = useRef(activePageIndex);
  activePageIndexRef.current = activePageIndex;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // Lasso state
  const [lassoPageId, setLassoPageId] = useState<string | null>(null);
  const [lassoStrokeIds, setLassoStrokeIds] = useState<string[]>([]);
  const lassoPolygonRef = useRef<Array<{ x: number; y: number }>>([]);
  const lassoDrawingRef = useRef(false);
  const lassoPointerIdRef = useRef<number | null>(null);
  const lassoWindowCleanupRef = useRef<(() => void) | null>(null);
  const lassoBBoxRef = useRef<BBox | null>(null);
  const lassoPageIdRef = useRef(lassoPageId);
  lassoPageIdRef.current = lassoPageId;
  // Last overlay posted for a live selection: the lifted strokes are hidden on the page and exist
  // on screen only there, so it is redrawn whenever the wet surface is cleared, resized or moved.
  const lassoOverlayRef = useRef<Extract<InkWorkerMessage, { type: 'lasso-overlay' }> | null>(null);
  const lassoDragRef = useRef<{
    active: boolean;
    pointerId: number | null;
    mode: 'move' | 'resize';
    startX: number;
    startY: number;
    dx: number;
    dy: number;
    scale: number;
    anchorX: number;
    anchorY: number;
    startCornerDist: number;
    pageEl: HTMLDivElement | null;
  }>({
    active: false,
    pointerId: null,
    mode: 'move',
    startX: 0,
    startY: 0,
    dx: 0,
    dy: 0,
    scale: 1,
    anchorX: 0,
    anchorY: 0,
    startCornerDist: 1,
    pageEl: null,
  });

  // Audio playback state (recording state is lifted to App so navigating never drops mic capture)
  const isRecordingThisNote = recordingState !== 'idle' && recordingNoteId === note.id;
  const [dimCurtain, setDimCurtain] = useState(false);
  const [playbackSessionId, setPlaybackSessionId] = useState<string | null>(
    note.audioSessions[0]?.id ?? null
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackTimeMs, setPlaybackTimeMs] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [audioBarOpen, setAudioBarOpen] = useState(note.audioSessions.length > 0);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [sessionNameDraft, setSessionNameDraft] = useState('');

  // Precomputed O(log P) page layout offsets (avoids 300-node DOM getBoundingClientRect thrashing)
  const layoutOffsets = useMemo(
    () => computePageLayoutOffsets(note.pages, zoom, note.scrollDirection),
    [note.pages, zoom, note.scrollDirection]
  );
  const layoutOffsetsRef = useRef<PageLayoutOffsets>(layoutOffsets);
  layoutOffsetsRef.current = layoutOffsets;

  const getSpatialIndex = useCallback((pageId: string, strokes: VectorStroke[]) => {
    // Most recently used last. Each index pins a page's whole stroke array, so pages that are
    // no longer being edited (or were deleted) must not keep theirs for the editor's lifetime.
    const map = spatialIndexMapRef.current;
    let idx = map.get(pageId);
    if (idx) map.delete(pageId);
    else idx = new PageSpatialIndex(48);
    map.set(pageId, idx);
    if (map.size > MAX_SPATIAL_INDEXES) map.delete(map.keys().next().value!);
    idx.sync(strokes);
    return idx;
  }, []);

  // Live 120 Hz Telemetry (mounted once; hot-path latency & boost updates mutate DOM refs directly)
  const [telemetry, setTelemetry] = useState<TelemetrySnapshot>({
    boostActive: false,
    offscreenCanvasActive: false,
    rendererBackend: '2d-main',
    estimatedHz: 60,
    lastInkLatencyMs: 0,
    activeStrokesOnPage: 0,
    cachedPdfTiles: 0,
  });

  // Active in-progress drawing state (kept in refs with cached geometry so pointermove does 0 DOM reflows!)
  const activeStrokeRef = useRef<{
    seq: number;
    pointerId: number;
    pointerType: string;
    page: PageDescriptor;
    pageEl: HTMLDivElement;
    pageLeft: number;
    pageTop: number;
    offsetX: number;
    offsetY: number;
    tool: 'pen' | 'highlighter';
    color: string;
    width: number;
    paperTheme: PaperTheme;
    points: StrokePoint[];
    startPerf: number;
    lastBatchPerf: number;
    lastRawTimeStamp: number;
    audioSessionId?: string;
    startAudioMs?: number;
  } | null>(null);

  const noteRef = useRef(note);
  noteRef.current = note;

  const hiddenStrokeIds = useMemo(
    () => (lassoStrokeIds.length === 0 ? EMPTY_HIDDEN_IDS : new Set(lassoStrokeIds)),
    [lassoStrokeIds]
  );

  const getEffectivePaperTheme = useCallback(
    (page: PageDescriptor): PaperTheme =>
      resolveEffectivePaperTheme(page.source, resolvedTheme, settings.nightCanvasMode),
    [resolvedTheme, settings.nightCanvasMode]
  );

  const postToWetSurface = useCallback((msg: InkWorkerMessage) => {
    // A bare clear needs no surface of the new size (every zoom step sends one)
    if (msg.type !== 'clear') flushWetResizeRef.current?.();
    if (workerRef.current) {
      workerRef.current.postMessage(msg);
      return;
    }
    // Graceful 2D main-thread fallback if OffscreenCanvas transfer is unavailable
    const ctx = fallbackWetCtxRef.current;
    const canvas = wetCanvasRef.current;
    if (!ctx || !canvas) return;
    const dpr = wetDprRef.current;
    const clearDirty = () => {
      const d = fallbackDirtyRef.current;
      if (d) ctx.clearRect(d.x, d.y, d.w, d.h);
      fallbackDirtyRef.current = null;
    };
    const markDirty = (minX: number, minY: number, maxX: number, maxY: number, pad: number) => {
      const x = Math.floor((minX - pad) * dpr);
      const y = Math.floor((minY - pad) * dpr);
      fallbackDirtyRef.current = {
        x,
        y,
        w: Math.ceil((maxX + pad) * dpr) - x,
        h: Math.ceil((maxY + pad) * dpr) - y,
      };
    };
    if (msg.type === 'clear') {
      if (msg.seq !== undefined && msg.seq !== wetSeqRef.current) return;
      clearDirty();
    } else if (msg.type === 'eraser-cursor') {
      const cx = msg.offsetX + msg.x * msg.zoom;
      const cy = msg.offsetY + msg.y * msg.zoom;
      const rCss = Math.max(4, msg.radiusPt * msg.zoom);
      clearDirty();
      markDirty(cx, cy, cx, cy, rCss + 6);
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.beginPath();
      ctx.arc(cx, cy, rCss, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(200, 90, 50, 0.12)';
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
      ctx.stroke();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = 'rgba(24, 24, 27, 0.82)';
      ctx.stroke();
      ctx.restore();
    } else if (
      msg.type === 'wet-start' ||
      msg.type === 'wet-append' ||
      msg.type === 'wet-trim'
    ) {
      const cur = activeStrokeRef.current;
      if (!cur || msg.seq !== cur.seq) return;
      const pts = cur.points;
      const count = pts.length;
      const predicted = msg.type === 'wet-append' ? msg.predicted : [];
      let bounds = fallbackBoundsRef.current;
      if (bounds?.seq !== cur.seq) {
        bounds = {
          seq: cur.seq,
          counted: 0,
          box: { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity },
        };
        fallbackBoundsRef.current = bounds;
      }
      const grow = (box: BBox, p: StrokePoint) => {
        if (p.x < box.minX) box.minX = p.x;
        if (p.y < box.minY) box.minY = p.y;
        if (p.x > box.maxX) box.maxX = p.x;
        if (p.y > box.maxY) box.maxY = p.y;
      };
      for (let i = Math.min(bounds.counted, count); i < count; i++) grow(bounds.box, pts[i]);
      bounds.counted = count;
      const drawn = { ...bounds.box };
      for (const p of predicted) grow(drawn, p);
      clearDirty();
      markDirty(
        cur.offsetX + drawn.minX * msg.zoom,
        cur.offsetY + drawn.minY * msg.zoom,
        cur.offsetX + drawn.maxX * msg.zoom,
        cur.offsetY + drawn.maxY * msg.zoom,
        cur.width * msg.zoom + 8
      );
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.translate(cur.offsetX, cur.offsetY);
      ctx.scale(msg.zoom, msg.zoom);
      // Predicted points only join the live array for this draw, so nothing is copied
      for (const p of predicted) pts.push(p);
      try {
        drawVectorStroke(
          ctx,
          { tool: cur.tool, color: cur.color, width: cur.width, points: pts },
          cur.paperTheme
        );
      } finally {
        pts.length = count;
      }
      ctx.restore();
    } else if (msg.type === 'lasso-overlay') {
      // Selected strokes are hidden on the page, so they must be drawn here to stay visible.
      const { bbox, anchorX, anchorY, dx, dy, scale } = msg;
      const px = 1 / Math.max(0.5, msg.zoom);
      clearDirty();
      fallbackDirtyRef.current = { x: 0, y: 0, w: canvas.width, h: canvas.height };
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.translate(msg.offsetX, msg.offsetY);
      ctx.scale(msg.zoom, msg.zoom);
      ctx.save();
      ctx.translate(anchorX + dx, anchorY + dy);
      ctx.scale(scale, scale);
      ctx.translate(-anchorX, -anchorY);
      for (const stroke of msg.liftedStrokes) drawVectorStroke(ctx, stroke, msg.paperTheme);
      ctx.restore();
      ctx.strokeStyle = '#c85a32';
      ctx.lineWidth = 1.5 * px;
      ctx.setLineDash([5 * px, 4 * px]);
      ctx.beginPath();
      if (msg.liftedStrokes.length > 0 && bbox) {
        const pad = 6 * px;
        ctx.rect(
          anchorX + (bbox.minX - anchorX) * scale + dx - pad,
          anchorY + (bbox.minY - anchorY) * scale + dy - pad,
          (bbox.maxX - bbox.minX) * scale + pad * 2,
          (bbox.maxY - bbox.minY) * scale + pad * 2
        );
      } else {
        for (const p of msg.polygon) ctx.lineTo(p.x + dx, p.y + dy);
      }
      ctx.stroke();
      ctx.restore();
    }
  }, []);

  /** Redraws a live lasso selection where its page is now. */
  const refreshLassoOverlay = useCallback(() => {
    const overlay = lassoOverlayRef.current;
    const wrapper = stageWrapperRef.current;
    if (!overlay || !wrapper) return;
    const pageEl = scrollerRef.current?.querySelector(
      `[data-page-id="${lassoPageIdRef.current}"]`
    );
    if (!pageEl) return;
    const wrapRect = wrapper.getBoundingClientRect();
    const pRect = pageEl.getBoundingClientRect();
    postToWetSurface({
      ...overlay,
      offsetX: pRect.left - wrapRect.left,
      offsetY: pRect.top - wrapRect.top,
      zoom: zoomRef.current,
    });
  }, [postToWetSurface]);

  const sendToWetWorker = useCallback(
    (msg: InkWorkerMessage) => {
      // A stroke being drawn owns the wet surface. An unrelated blanket clear (the replay effect
      // sends one on every zoom or page change) would drop its points in the worker, which then
      // ignores the rest of the stroke; whoever ends a stroke resets activeStrokeRef first.
      if (msg.type === 'clear' && msg.seq === undefined && activeStrokeRef.current) return;
      if (inputTraceRecorder.isActive && (msg.type === 'wet-start' || msg.type === 'wet-append')) {
        msg.sentAt = Date.now();
      }
      postToWetSurface(msg);
      if (msg.type === 'lasso-overlay') {
        lassoOverlayRef.current = msg.liftedStrokes.length > 0 ? msg : null;
      } else if (msg.type === 'clear') {
        // Dismissing the selection drops its bounding box first; any other clear (zoom, page
        // change, end of audio replay) must not take the selected strokes off the screen.
        if (lassoBBoxRef.current === null) lassoOverlayRef.current = null;
        else refreshLassoOverlay();
      }
    },
    [postToWetSurface, refreshLassoOverlay]
  );

  /**
   * Re-measures the page under a stroke in progress. handlePointerMove maps points with this cached
   * geometry, so any scroll, resize or zoom mid-stroke must refresh it or the rest of the stroke
   * is stored in the wrong place. Returns false when nothing is being drawn.
   */
  const syncActiveStrokeGeometry = useCallback(() => {
    const active = activeStrokeRef.current;
    const wrapper = stageWrapperRef.current;
    if (!active || !wrapper) return false;
    const wrapRect = wrapper.getBoundingClientRect();
    const pRect = active.pageEl.getBoundingClientRect();
    active.pageLeft = pRect.left;
    active.pageTop = pRect.top;
    active.offsetX = pRect.left - wrapRect.left;
    active.offsetY = pRect.top - wrapRect.top;
    return true;
  }, []);

  useLayoutEffect(() => {
    syncActiveStrokeGeometry();
    refreshLassoOverlay();
  }, [zoom, syncActiveStrokeGeometry, refreshLassoOverlay]);

  // Leaving the note with the pencil still down (Back tapped with the other hand) must not lose the
  // stroke. Layout cleanup: the page slots are still mounted, passive cleanups run after they go.
  useLayoutEffect(
    () => () => {
      const active = activeStrokeRef.current;
      active?.pageEl.dispatchEvent(
        new PointerEvent('pointercancel', {
          pointerId: active.pointerId,
          pointerType: active.pointerType,
        })
      );
    },
    []
  );

  // 1. Mount ProMotion 120 Hz Governor + O(1) Dirty-Rect 2D OffscreenCanvas Worker + 120 Hz Scroll Bus
  useEffect(() => {
    const wrapper = stageWrapperRef.current;
    const scroller = scrollerRef.current;
    const wetCanvas = wetCanvasRef.current;
    if (!wrapper || !scroller || !wetCanvas) return;

    const governor = new ProMotionGovernor(wrapper, {
      holdMs: 850,
      scrollContainer: scroller,
      onStatusChange: (active) => {
        hzPillRef.current?.classList.toggle('boosted', active);
      },
    });
    governorRef.current = governor;

    const computeWetDpr = (w: number, h: number) => {
      const rawDpr = Math.min(2, window.devicePixelRatio || 1);
      const maxDpr = Math.sqrt((2400 * 1800) / Math.max(1, w * h));
      return Math.max(1, Math.min(rawDpr, maxDpr));
    };

    const rect = wrapper.getBoundingClientRect();
    const dpr = computeWetDpr(rect.width, rect.height);
    wetDprRef.current = dpr;

    // Main-thread 2D ink. A transferred canvas can never be sized or drawn from this thread again
    // (both throw), so losing the worker after the transfer needs a fresh canvas in its place.
    let fallbackCanvas = wetCanvas;
    let canvasTransferred = false;
    const startMainThreadInk = (width: number, height: number, inkDpr: number) => {
      workerRef.current?.terminate();
      workerRef.current = null;
      if (canvasTransferred) {
        fallbackCanvas = document.createElement('canvas');
        fallbackCanvas.className = wetCanvas.className;
        wetCanvas.style.display = 'none';
        wetCanvas.after(fallbackCanvas);
        wetCanvasRef.current = fallbackCanvas;
      }
      fallbackCanvas.width = Math.max(1, Math.round(width * inkDpr));
      fallbackCanvas.height = Math.max(1, Math.round(height * inkDpr));
      fallbackWetCtxRef.current = fallbackCanvas.getContext('2d');
      fallbackDirtyRef.current = null;
    };

    // Transfer wet canvas to Dedicated OffscreenCanvas Worker (120 Hz AsyncSetLayerContents path)
    if (
      typeof OffscreenCanvas !== 'undefined' &&
      typeof wetCanvas.transferControlToOffscreen === 'function'
    ) {
      let worker: Worker | null = null;
      try {
        worker = new Worker(new URL('../workers/ink.worker.ts', import.meta.url), {
          type: 'module',
          name: 'quire-ink-worker',
        });
        let badgeAt = -Infinity;
        worker.onmessage = (ev) => {
          if (ev.data?.type === 'ready') {
            setTelemetry((prev) => ({
              ...prev,
              offscreenCanvasActive: true,
              rendererBackend: ev.data.backend,
            }));
          } else if (ev.data?.type === 'ink-late') {
            inputTraceRecorder.recordDecision(
              ArbitrationDecision.INK_LATE,
              0,
              ev.data.delayMs,
              ev.data.paintMs
            );
          } else if (ev.data?.type === 'telemetry') {
            // Update latency badge via direct DOM ref so active 120 Hz strokes cause ZERO Preact VDOM re-renders!
            // Paced: a changed badge re-lays out the header, and a steady stroke can report
            // on every frame.
            const now = performance.now();
            if (!hzPillRef.current || now - badgeAt < TELEMETRY_BADGE_INTERVAL_MS) return;
            badgeAt = now;
            if (hzLatencySpanRef.current) {
              hzLatencySpanRef.current.textContent =
                ev.data.renderMs > 0 ? ` · ${ev.data.renderMs}ms` : '';
            }
            if (hzPillRef.current) {
              hzPillRef.current.title = `Backend: 2d-offscreen | Ink GPU pass: ${ev.data.renderMs}ms | Cached PDF tiles: ${pdfEngine.cachedTileCount}`;
            }
          }
        };
        // Script failed to load (stale deploy, offline cache miss) or a draw threw and left the
        // worker's canvas state unbalanced: live ink would stay invisible or misplaced.
        worker.onerror = (ev) => {
          console.warn('Ink worker failed; drawing live ink on the main thread:', ev.message);
          if (worker !== workerRef.current) return;
          const r = wrapper.getBoundingClientRect();
          startMainThreadInk(r.width, r.height, wetDprRef.current);
          refreshLassoOverlay();
          setTelemetry((prev) => ({
            ...prev,
            offscreenCanvasActive: false,
            rendererBackend: '2d-main',
          }));
        };
        const offscreen = wetCanvas.transferControlToOffscreen();
        canvasTransferred = true;
        worker.postMessage(
          { type: 'init', canvas: offscreen, width: rect.width, height: rect.height, dpr },
          [offscreen]
        );
        workerRef.current = worker;
      } catch {
        worker?.terminate();
        startMainThreadInk(rect.width, rect.height, dpr);
      }
    } else {
      startMainThreadInk(rect.width, rect.height, dpr);
    }

    let wetResizeTimer = 0;
    let wetSize = `${rect.width}x${rect.height}@${dpr}`;
    const applyWetResize = () => {
      window.clearTimeout(wetResizeTimer);
      flushWetResizeRef.current = null;
      const r = wrapper.getBoundingClientRect();
      const curDpr = computeWetDpr(r.width, r.height);
      wetDprRef.current = curDpr;
      // A size that bounced back must not reach the surface: the worker would forget what it
      // last drew without reallocating, stranding those pixels.
      const size = `${r.width}x${r.height}@${curDpr}`;
      if (size === wetSize) return;
      wetSize = size;
      if (workerRef.current) {
        workerRef.current.postMessage({ type: 'resize', width: r.width, height: r.height, dpr: curDpr });
      } else {
        fallbackCanvas.width = Math.max(1, Math.round(r.width * curDpr));
        fallbackCanvas.height = Math.max(1, Math.round(r.height * curDpr));
        fallbackDirtyRef.current = null;
      }
    };
    const resizeObs = new ResizeObserver(() => {
      pinch.fitZoom = -1;
      // Resizing reallocates a full-viewport backing store (up to 17 MB), and the sidebar
      // transition resizes on every frame. Wait until the size settles or ink is drawn.
      flushWetResizeRef.current = applyWetResize;
      window.clearTimeout(wetResizeTimer);
      wetResizeTimer = window.setTimeout(applyWetResize, WET_RESIZE_SETTLE_MS);
      // The page moves right away: a stroke in progress must not map points with its old position,
      // and a live selection has to follow (posting it applies the resize at once).
      lassoGeomRef.current = null;
      syncActiveStrokeGeometry();
      refreshLassoOverlay();
      if (fitWidthModeRef.current) {
        const page = noteRef.current.pages[activePageIndexRef.current] ?? noteRef.current.pages[0];
        const pageW = page?.widthPt ?? 612;
        const availableW = Math.max(240, scroller.clientWidth - 72);
        const nextFit = Math.max(0.5, Math.min(4, Number((availableW / pageW).toFixed(3))));
        setZoom(nextFit);
      }
    });
    resizeObs.observe(wrapper);

    // 120 Hz Scroll Bus tracking active page index smoothly & keeping active wet-stroke camera synced
    const scrollBus = createScrollBus({
      read: () => ({ left: scroller.scrollLeft, top: scroller.scrollTop }),
      onReading: () => {
        governor.wake();
        if (syncActiveStrokeGeometry()) return;
        refreshLassoOverlay();
        const dir = noteRef.current.scrollDirection;
        const viewportMidPx =
          dir === 'vertical'
            ? scroller.scrollTop + scroller.clientHeight * 0.45
            : scroller.scrollLeft + scroller.clientWidth * 0.5;
        const bestIdx = findActivePageIndexBinary(layoutOffsetsRef.current, viewportMidPx);
        setActivePageIndex((prev) => (prev === bestIdx ? prev : bestIdx));
      },
    });

    const onScroll = () => scrollBus.wake();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    // A Pencil contact writes instead of scrolling: waking the bus for it would poll the scroll
    // offsets at 240 Hz through every stroke start. A real scroll still wakes it by itself.
    const onScrollTouchStart = (e: TouchEvent) => {
      if (!hasStylusTouch(e.changedTouches)) scrollBus.wake();
    };
    scroller.addEventListener('touchstart', onScrollTouchStart, { passive: true });
    scroller.addEventListener('wheel', onScroll, { passive: true });

    // Pinch-to-Zoom (2-finger touch with temporary touchmove, Safari gesture*, and Ctrl+Wheel trackpad)
    // Uses GPU transform preview during the gesture and commits crisp vector zoom on gesture end.
    const pinch = {
      active: false,
      // Touch pinches start merely "armed" and engage once the fingers travel past the slop,
      // so a two-finger tap (Undo) neither nudges the view nor gets vetoed by the pinch.
      engaged: false,
      // An engaged touch pinch only SCROLLS until the fingers clearly spread or close
      // (hasPinchZoomIntent); a two-finger scroll must never creep the zoom.
      zooming: false,
      // Span change spent proving zoom intent, eased back in by pinchZoomSpan until caught up.
      zoomDeadZone: 0,
      zoomCaughtUp: false,
      // Where the two fingers landed: with startDist, the reference for the zoom-intent test.
      landMidX: 0,
      landMidY: 0,
      maxScrollLeft: 0,
      maxScrollTop: 0,
      // Fit Width zoom while previewing: measuring it per move forces a layout after every
      // transform write. -1 = measure on the next move.
      fitZoom: -1,
      fitPageIndex: -1,
      source: 'none' as 'none' | 'touch' | 'gesture' | 'wheel',
      touchId0: -1,
      touchId1: -1,
      startZoom: 1,
      targetZoom: 1,
      startDist: 1,
      startMidX: 0,
      startMidY: 0,
      curMidX: 0,
      curMidY: 0,
      baseLeft: 0,
      baseTop: 0,
      ax: 0,
      ay: 0,
      startScrollLeft: 0,
      startScrollTop: 0,
      wheelTimer: 0,
    };

    const clampZoom = (z: number) => Math.max(0.5, Math.min(4, Number(z.toFixed(3))));

    const beginPinch = (
      source: 'touch' | 'gesture' | 'wheel',
      midX: number,
      midY: number,
      startDist: number
    ) => {
      const track = pagesTrackRef.current;
      if (!track) return;
      window.clearTimeout(pinch.wheelTimer);
      // A glide still running from the previous zoom would skew the rect and outrank the
      // preview transform.
      cancelZoomSettle();
      const trackRect = track.getBoundingClientRect();
      pinch.active = true;
      pinch.engaged = source !== 'touch';
      pinch.zooming = source !== 'touch';
      pinch.zoomDeadZone = 0;
      pinch.fitZoom = -1;
      pinch.zoomCaughtUp = source !== 'touch';
      pinchActiveRef.current = true;
      pinch.source = source;
      pinch.startZoom = zoomRef.current;
      pinch.targetZoom = zoomRef.current;
      pinch.startDist = Math.max(10, startDist);
      pinch.landMidX = midX;
      pinch.landMidY = midY;
      pinch.startMidX = midX;
      pinch.startMidY = midY;
      pinch.curMidX = midX;
      pinch.curMidY = midY;
      pinch.maxScrollLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
      pinch.maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      pinch.baseLeft = trackRect.left;
      pinch.baseTop = trackRect.top;
      pinch.ax = midX - trackRect.left;
      pinch.ay = midY - trackRect.top;
      pinch.startScrollLeft = scroller.scrollLeft;
      pinch.startScrollTop = scroller.scrollTop;
      track.style.willChange = 'transform';
      governor.wake();
      inputTraceRecorder.recordDecision(
        ArbitrationDecision.PINCH_STARTED,
        0,
        midX,
        midY,
        InputTypeCode.TOUCH
      );
    };

    const getFitWidthForScroller = () => {
      const page = noteRef.current.pages[activePageIndexRef.current] ?? noteRef.current.pages[0];
      const pageW = page?.widthPt ?? 612;
      const availableW = Math.max(240, scroller.clientWidth - 72);
      return Math.max(0.5, Math.min(4, Number((availableW / pageW).toFixed(3))));
    };

    const previewPinch = (nextZoomRaw: number, curMidX: number, curMidY: number) => {
      const track = pagesTrackRef.current;
      if (!track || !pinch.active) return;
      if (pinch.fitZoom < 0 || pinch.fitPageIndex !== activePageIndexRef.current) {
        pinch.fitZoom = getFitWidthForScroller();
        pinch.fitPageIndex = activePageIndexRef.current;
      }
      const fitZoom = pinch.fitZoom;
      // Never zoom out past Fit Width. If the view already sits below it (mixed page sizes,
      // rotation), it may stay there but go no further.
      const minZoom = Math.min(fitZoom, pinch.startZoom);
      let nextZoom = Math.max(minZoom, clampZoom(nextZoomRaw));
      if (Math.abs(nextZoom - fitZoom) / fitZoom <= 0.06) {
        nextZoom = fitZoom;
      }
      const ratio = nextZoom / pinch.startZoom;
      const tx = curMidX - pinch.baseLeft - ratio * pinch.ax;
      const ty = curMidY - pinch.baseTop - ratio * pinch.ay;
      track.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${ratio})`;
      pinch.targetZoom = nextZoom;
      pinch.curMidX = curMidX;
      pinch.curMidY = curMidY;
      governor.wake();
    };

    // Two-finger scroll: the page follows the fingers at the current zoom, held to the
    // scrollable range so it lands exactly where it was dragged (no sideways slide at Fit Width).
    const pinchPanOffsets = (curMidX: number, curMidY: number) => {
      const left = Math.min(
        pinch.maxScrollLeft,
        Math.max(0, pinch.startScrollLeft - (curMidX - pinch.startMidX))
      );
      const top = Math.min(
        pinch.maxScrollTop,
        Math.max(0, pinch.startScrollTop - (curMidY - pinch.startMidY))
      );
      return { left, top };
    };

    const previewPinchPan = (curMidX: number, curMidY: number) => {
      const track = pagesTrackRef.current;
      if (!track || !pinch.active) return;
      const { left, top } = pinchPanOffsets(curMidX, curMidY);
      const tx = pinch.startScrollLeft - left;
      const ty = pinch.startScrollTop - top;
      track.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      pinch.curMidX = curMidX;
      pinch.curMidY = curMidY;
      governor.wake();
    };

    const endPinchState = () => {
      pinch.active = false;
      pinch.engaged = false;
      pinch.zooming = false;
      pinchActiveRef.current = false;
      pinch.source = 'none';
      pinch.touchId0 = -1;
      pinch.touchId1 = -1;
      window.clearTimeout(pinch.wheelTimer);
      const track = pagesTrackRef.current;
      if (track) {
        track.style.transform = '';
        track.style.willChange = '';
      }
    };

    const commitPinch = () => {
      if (!pinch.active) return;
      if (!pinch.engaged) {
        // Two fingers landed and lifted without travelling (a tap): leave zoom, scroll and
        // Fit Width mode exactly as they were.
        endPinchState();
        return;
      }
      if (!pinch.zooming) {
        // Two-finger scroll: move the view, leave zoom and Fit Width mode alone.
        const { left, top } = pinchPanOffsets(pinch.curMidX, pinch.curMidY);
        endPinchState();
        scroller.scrollLeft = left;
        scroller.scrollTop = top;
        return;
      }
      const fitZoom = getFitWidthForScroller();
      const snappedToFit = Math.abs(pinch.targetZoom - fitZoom) / fitZoom <= 0.06;
      const nextZoom = snappedToFit ? fitZoom : pinch.targetZoom;
      // Also compared with the zoom on screen: a resize can refit it mid-pinch, and an anchor left
      // pending by a zoom that changes nothing would yank the view on some later, unrelated zoom.
      const changed =
        Math.abs(nextZoom - pinch.startZoom) > 0.004 && nextZoom !== zoomRef.current;
      // Taken while the preview transform is still applied: the spot shown under the fingers.
      // The preview scales the whole track, gaps and padding included, but the real layout
      // only scales the pages, so the view is re-anchored on that spot rather than on a scaled
      // scroll offset (which made the page jump when the fingers lifted).
      const anchor = captureViewAnchor(pinch.curMidX, pinch.curMidY);

      endPinchState();
      setFitWidthMode(snappedToFit);

      if (changed) {
        pendingScrollRestoreRef.current = anchor ? { anchor, settle: true } : null;
        setZoom(nextZoom);
      } else if (anchor) {
        applyZoomAnchor(anchor, true);
      }
    };

    const findTouchById = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i++) {
        if (list[i].identifier === id) return list[i];
      }
      return null;
    };

    const onPinchTouchMove = (e: TouchEvent) => {
      if (!pinch.active || pinch.source !== 'touch') return;
      const t0 = findTouchById(e.touches, pinch.touchId0);
      const t1 = findTouchById(e.touches, pinch.touchId1);
      if (!t0 || !t1) return;
      e.preventDefault();
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      if (!pinch.engaged) {
        if (
          !hasPinchExceededSlop(pinch.startDist, dist, pinch.startMidX, pinch.startMidY, midX, midY)
        ) {
          return;
        }
        // Re-anchor on the current finger positions so the preview starts from identity
        // instead of jumping by the slop distance.
        pinch.engaged = true;
        pinch.startMidX = midX;
        pinch.startMidY = midY;
        pinch.ax = midX - pinch.baseLeft;
        pinch.ay = midY - pinch.baseTop;
      }
      if (!pinch.zooming) {
        if (
          !hasPinchZoomIntent(pinch.startDist, dist, pinch.landMidX, pinch.landMidY, midX, midY)
        ) {
          previewPinchPan(midX, midY);
          return;
        }
        // Zoom starts from identity (pinchZoomSpan eases the slop back in), anchored on the
        // content now under the fingers: the scroll so far (which may sit clamped at an edge)
        // becomes the new starting point. `baseLeft/Top` stay put because the track itself has
        // not moved, only its preview transform.
        const { left, top } = pinchPanOffsets(midX, midY);
        pinch.zooming = true;
        pinch.zoomDeadZone = pinchZoomSlop(pinch.landMidX, pinch.landMidY, midX, midY);
        pinch.ax = midX - (pinch.baseLeft + pinch.startScrollLeft - left);
        pinch.ay = midY - (pinch.baseTop + pinch.startScrollTop - top);
        pinch.startScrollLeft = left;
        pinch.startScrollTop = top;
        pinch.startMidX = midX;
        pinch.startMidY = midY;
        inputTraceRecorder.recordDecision(
          ArbitrationDecision.PINCH_ZOOM_BEGAN,
          0,
          midX,
          midY,
          InputTypeCode.TOUCH
        );
      }
      let zoomSpan = dist;
      if (!pinch.zoomCaughtUp) {
        zoomSpan = pinchZoomSpan(pinch.startDist, dist, pinch.zoomDeadZone);
        pinch.zoomCaughtUp = zoomSpan === dist;
      }
      previewPinch(pinch.startZoom * (zoomSpan / pinch.startDist), midX, midY);
    };

    // Touch events keep going to the element the finger landed on. Once that element leaves the
    // document (page or text box removed, PDF links reloaded) they no longer bubble to window, so
    // the release is also watched on the touched elements. Those still in the document are left to
    // the window listener: the undo recognizer on `scroller` must see the pinch before it ends.
    let pinchTouchTargets: EventTarget[] = [];
    const onOrphanTouchEnd = (ev: Event) => {
      if (!(ev.currentTarget as Node).isConnected) onPinchTouchEnd(ev as TouchEvent);
    };
    const detachTempTouchPinch = () => {
      for (const target of pinchTouchTargets) {
        target.removeEventListener('touchend', onOrphanTouchEnd);
        target.removeEventListener('touchcancel', onOrphanTouchEnd);
      }
      pinchTouchTargets = [];
      window.removeEventListener('touchmove', onPinchTouchMove);
      window.removeEventListener('touchend', onPinchTouchEnd);
      window.removeEventListener('touchcancel', onPinchTouchEnd);
    };

    const onPinchTouchEnd = (e: TouchEvent) => {
      const stillHas0 = findTouchById(e.touches, pinch.touchId0) !== null;
      const stillHas1 = findTouchById(e.touches, pinch.touchId1) !== null;
      if (!stillHas0 || !stillHas1) {
        detachTempTouchPinch();
        if (pinch.active && pinch.source === 'touch') {
          commitPinch();
        }
      }
    };

    const onPinchTouchStart = (e: TouchEvent) => {
      // Never start a pinch while Apple Pencil is active, in cooldown, or present in the touch list!
      if (palmGuardRef.current.isSuppressedNow() || activeStrokeRef.current?.pointerType === 'pen') {
        if (e.touches.length >= 2) {
          inputTraceRecorder.recordDecision(
            ArbitrationDecision.PINCH_SUPPRESSED_PALM,
            0,
            0,
            0,
            InputTypeCode.TOUCH
          );
        }
        return;
      }
      if (hasStylusTouch(e.touches) || hasStylusTouch(e.changedTouches)) {
        if (e.touches.length >= 2) {
          inputTraceRecorder.recordDecision(
            ArbitrationDecision.PINCH_SUPPRESSED_STYLUS,
            0,
            0,
            0,
            InputTypeCode.STYLUS_TOUCH
          );
        }
        return;
      }

      // Only count non-stylus touches inside `scroller` (excludes UI chrome such as the toolbar)
      const scoped = getScopedFingerTouches(e.touches, scroller);
      if (scoped.length !== 2) return;

      // A resting palm (alone, or paired with a stray finger) is not a pinch
      if (isPalmSizedTouch(scoped[0]) || isPalmSizedTouch(scoped[1])) {
        inputTraceRecorder.recordDecision(
          ArbitrationDecision.PINCH_SUPPRESSED_PALM,
          0,
          0,
          0,
          InputTypeCode.TOUCH
        );
        return;
      }

      // If a finger stroke started moments before the 2nd finger landed, cancel it cleanly
      if (activeStrokeRef.current && activeStrokeRef.current.pointerType !== 'pen') {
        activeStrokeRef.current = null;
        wetSeqRef.current += 1;
        sendToWetWorker({ type: 'clear' });
      }
      // Same for a finger lasso: left live, it would go on dragging the selection with the pinch.
      cancelLivePointer();
      const t0 = scoped[0];
      const t1 = scoped[1];
      pinch.touchId0 = t0.identifier;
      pinch.touchId1 = t1.identifier;
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      beginPinch('touch', midX, midY, dist);
      detachTempTouchPinch();
      pinchTouchTargets = [t0.target, t1.target];
      for (const target of pinchTouchTargets) {
        target.addEventListener('touchend', onOrphanTouchEnd, { passive: true });
        target.addEventListener('touchcancel', onOrphanTouchEnd, { passive: true });
      }
      // Dynamically attach non-passive touchmove ONLY during active 2-finger pinch!
      window.addEventListener('touchmove', onPinchTouchMove, { passive: false });
      window.addEventListener('touchend', onPinchTouchEnd, { passive: true });
      window.addEventListener('touchcancel', onPinchTouchEnd, { passive: true });
    };

    // Two resting fingers or knuckles arm a pinch without moving. The pencil landing next to them
    // must win: a pinch still active when handlePointerDown runs would reject the whole stroke.
    const onPenDownCapture = (e: PointerEvent) => {
      if (e.pointerType === 'pen' && pinch.active && !pinch.engaged) {
        detachTempTouchPinch();
        endPinchState();
      }
    };

    // Passive Single-Finger Double-Tap Zoom (toggles Fit Width <-> ~2x anchored on tap point)
    let tapStartX = 0;
    let tapStartY = 0;
    let tapStartAt = 0;
    let tapValid = false;
    let lastTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;

    const onDoubleTapTouchStart = (e: TouchEvent) => {
      if (
        settingsRef.current.fingerDrawMode ||
        // Mid-handwriting the side of the hand bounces on the glass between strokes, well
        // after the short palm cooldown has lapsed; nobody double-taps to zoom that soon.
        palmGuardRef.current.hadPenContactWithin(DOUBLE_TAP_PEN_QUIET_MS) ||
        hasStylusTouch(e.touches) ||
        hasStylusTouch(e.changedTouches)
      ) {
        tapValid = false;
        return;
      }
      const scoped = getScopedFingerTouches(e.touches, scroller);
      if (scoped.length !== 1 || isPalmSizedTouch(scoped[0])) {
        tapValid = false;
        return;
      }
      const t = scoped[0];
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest('button, input, textarea, select, a, .canvas-textbox')) {
        tapValid = false;
        return;
      }
      tapStartX = t.clientX;
      tapStartY = t.clientY;
      tapStartAt = performance.now();
      tapValid = true;
    };

    const onDoubleTapTouchEnd = (e: TouchEvent) => {
      const remaining = getScopedFingerTouches(e.touches, scroller);
      if (!tapValid || remaining.length !== 0 || e.changedTouches.length !== 1) {
        tapValid = false;
        return;
      }
      tapValid = false;
      const t = e.changedTouches[0] as Touch & { touchType?: string };
      if (
        t.touchType === 'stylus' ||
        isPalmSizedTouch(t) ||
        palmGuardRef.current.isSuppressedNow()
      ) {
        return;
      }
      const now = performance.now();
      const drift = Math.hypot(t.clientX - tapStartX, t.clientY - tapStartY);
      if (drift > 12 || now - tapStartAt > 240) return;

      if (now - lastTapAt <= 280 && Math.hypot(t.clientX - lastTapX, t.clientY - lastTapY) <= 32) {
        lastTapAt = 0;
        cancelZoomSettle();
        const anchor = captureViewAnchor(t.clientX, t.clientY);
        if (!anchor) return;
        const curZoom = zoomRef.current;
        const fitZoom = getFitWidthForScroller();
        const isNearFit = fitWidthModeRef.current || Math.abs(curZoom - fitZoom) / fitZoom < 0.08;
        const nextZoom = isNearFit ? clampZoom(fitZoom * 2) : fitZoom;
        setFitWidthMode(!isNearFit);
        // Keep the tapped spot under the finger as far as the new layout allows
        // (at the zoom limit nothing changes: an unused anchor would misplace the next zoom)
        if (nextZoom !== curZoom) pendingScrollRestoreRef.current = { anchor, settle: false };
        setZoom(nextZoom);
        inputTraceRecorder.recordDecision(
          ArbitrationDecision.DOUBLE_TAP_ZOOM,
          t.identifier,
          t.clientX,
          t.clientY,
          InputTypeCode.TOUCH
        );
      } else {
        lastTapAt = now;
        lastTapX = t.clientX;
        lastTapY = t.clientY;
      }
    };

    const onDoubleTapTouchCancel = () => {
      tapValid = false;
    };

    // Safari's proprietary gesture* events drive TRACKPAD pinches only. On a touchscreen WebKit
    // can fire `gesturestart` before the second finger's own touchstart; letting it begin a
    // pinch there pre-empts the per-finger touch recognizer (and with it the two-finger tap).
    // Counted at window capture so fingers on UI chrome (toolbar, header) are seen too.
    let touchContactCount = 0;
    const onTouchContactChange = (e: TouchEvent) => {
      touchContactCount = e.touches.length;
    };

    type SafariGestureEvent = Event & { scale?: number; clientX?: number; clientY?: number };
    const onGestureStart = (ev: Event) => {
      const e = ev as SafariGestureEvent;
      e.preventDefault();
      if (touchContactCount > 0) return;
      if (palmGuardRef.current.isSuppressedNow() || activeStrokeRef.current?.pointerType === 'pen') {
        inputTraceRecorder.recordDecision(
          ArbitrationDecision.GESTURE_SUPPRESSED,
          0,
          e.clientX ?? 0,
          e.clientY ?? 0,
          InputTypeCode.TOUCH
        );
        return;
      }
      if (!pinch.active) {
        const sr = scroller.getBoundingClientRect();
        beginPinch(
          'gesture',
          e.clientX ?? sr.left + sr.width / 2,
          e.clientY ?? sr.top + sr.height / 2,
          100
        );
      }
    };
    const onGestureChange = (ev: Event) => {
      const e = ev as SafariGestureEvent;
      e.preventDefault();
      if (pinch.active && pinch.source === 'gesture' && typeof e.scale === 'number') {
        previewPinch(
          pinch.startZoom * e.scale,
          e.clientX ?? pinch.curMidX,
          e.clientY ?? pinch.curMidY
        );
      }
    };
    const onGestureEnd = (ev: Event) => {
      ev.preventDefault();
      if (pinch.active && pinch.source === 'gesture') {
        commitPinch();
      }
    };

    const onPinchWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      if (!pinch.active) {
        beginPinch('wheel', e.clientX, e.clientY, 100);
      }
      const factor = Math.exp(-e.deltaY * 0.01);
      previewPinch(pinch.targetZoom * factor, e.clientX, e.clientY);
      window.clearTimeout(pinch.wheelTimer);
      pinch.wheelTimer = window.setTimeout(() => {
        if (pinch.active && pinch.source === 'wheel') {
          commitPinch();
        }
      }, 100);
    };

    const onWindowBlurOrHidden = () => {
      palmGuardRef.current.reset();
      touchContactCount = 0;
      // Any source: a trackpad pinch interrupted by an app switch never gets its `gestureend`,
      // and a pinch left active makes handlePointerDown reject every pointer, pen included.
      if (pinch.active) {
        detachTempTouchPinch();
        commitPinch();
      }
    };
    // Suspending the app mid-contact can swallow the pointerup/pointercancel, and the next
    // pointerdown would then overwrite the unfinished stroke. Replay the page's own pointercancel
    // path instead: it commits pen ink, drops touch dots and releases the eraser or lasso.
    const cancelLivePointer = () => {
      const active = activeStrokeRef.current;
      const drag = lassoDragRef.current;
      if (active) {
        active.pageEl.dispatchEvent(
          new PointerEvent('pointercancel', {
            pointerId: active.pointerId,
            pointerType: active.pointerType,
          })
        );
      } else if (drag.active && drag.pageEl && drag.pointerId !== null) {
        drag.pageEl.dispatchEvent(
          new PointerEvent('pointercancel', { pointerId: drag.pointerId })
        );
      } else if (lassoDrawingRef.current && lassoPointerIdRef.current !== null) {
        window.dispatchEvent(
          new PointerEvent('pointercancel', { pointerId: lassoPointerIdRef.current })
        );
      }
    };
    const onPageHide = () => {
      cancelLivePointer();
      onWindowBlurOrHidden();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') onPageHide();
    };

    const contactOpts: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener('touchstart', onTouchContactChange, contactOpts);
    window.addEventListener('touchend', onTouchContactChange, contactOpts);
    window.addEventListener('touchcancel', onTouchContactChange, contactOpts);
    scroller.addEventListener('pointerdown', onPenDownCapture, contactOpts);
    scroller.addEventListener('touchstart', onPinchTouchStart, { passive: true });
    scroller.addEventListener('touchstart', onDoubleTapTouchStart, { passive: true });
    scroller.addEventListener('touchend', onDoubleTapTouchEnd, { passive: true });
    scroller.addEventListener('touchcancel', onDoubleTapTouchCancel, { passive: true });
    scroller.addEventListener('gesturestart', onGestureStart, { passive: false });
    scroller.addEventListener('gesturechange', onGestureChange, { passive: false });
    scroller.addEventListener('gestureend', onGestureEnd, { passive: false });
    scroller.addEventListener('wheel', onPinchWheel, { passive: false });
    window.addEventListener('blur', onWindowBlurOrHidden);
    // Window capture: must run before App's own hidden/pagehide listeners flush pending saves,
    // so the stroke committed here is part of that flush.
    window.addEventListener('visibilitychange', onVisibilityChange, true);
    window.addEventListener('pagehide', onPageHide, true);

    const detachMultiFinger = attachMultiFingerUndoRedo(scroller, {
      onUndo: () => {
        inputTraceRecorder.recordDecision(ArbitrationDecision.UNDO_2F, 0, 0, 0, InputTypeCode.TOUCH);
        performUndo(true);
        inputTraceRecorder.recordHistoryTiming();
      },
      onRedo: () => {
        inputTraceRecorder.recordDecision(ArbitrationDecision.REDO_3F, 0, 0, 0, InputTypeCode.TOUCH);
        performRedo(true);
        inputTraceRecorder.recordHistoryTiming();
      },
      // Every two-finger tap also arms the pinch on the same touchstart, and a glancing tap can
      // nudge it into a scroll, so only a pinch that is really zooming may veto the tap (the
      // recognizer itself rejects fingers that travelled too far to be a tap).
      shouldSuppress: () =>
        palmGuardRef.current.isSuppressedNow() || (pinch.active && pinch.zooming),
      getMaxTapMs: () => MULTI_FINGER_TAP_MAX_MS[settingsRef.current.tapGestureTiming],
    });

    return () => {
      detachTempTouchPinch();
      pinchActiveRef.current = false;
      window.clearTimeout(pinch.wheelTimer);
      window.removeEventListener('touchstart', onTouchContactChange, true);
      window.removeEventListener('touchend', onTouchContactChange, true);
      window.removeEventListener('touchcancel', onTouchContactChange, true);
      scroller.removeEventListener('pointerdown', onPenDownCapture, true);
      scroller.removeEventListener('touchstart', onPinchTouchStart);
      scroller.removeEventListener('touchstart', onDoubleTapTouchStart);
      scroller.removeEventListener('touchend', onDoubleTapTouchEnd);
      scroller.removeEventListener('touchcancel', onDoubleTapTouchCancel);
      scroller.removeEventListener('gesturestart', onGestureStart);
      scroller.removeEventListener('gesturechange', onGestureChange);
      scroller.removeEventListener('gestureend', onGestureEnd);
      scroller.removeEventListener('wheel', onPinchWheel);
      window.removeEventListener('blur', onWindowBlurOrHidden);
      window.removeEventListener('visibilitychange', onVisibilityChange, true);
      window.removeEventListener('pagehide', onPageHide, true);
      detachMultiFinger();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('touchstart', onScrollTouchStart);
      scroller.removeEventListener('wheel', onScroll);
      scrollBus.dispose();
      resizeObs.disconnect();
      window.clearTimeout(wetResizeTimer);
      flushWetResizeRef.current = null;
      workerRef.current?.terminate();
      workerRef.current = null;
      if (fallbackWetCtxRef.current) {
        // WebKit keeps a removed canvas's backing store until GC and counts it against the
        // page's canvas memory limit
        fallbackWetCtxRef.current = null;
        fallbackCanvas.width = 1;
        fallbackCanvas.height = 1;
      }
      if (fallbackCanvas !== wetCanvas) fallbackCanvas.remove();
      governor.dispose();
    };
  }, []);

  // Opt-in Dedicated Input Telemetry Recorder Worker (zero listeners / zero cost when disabled)
  useEffect(() => {
    const shell = editorShellRef.current;
    if (!settings.recordInputTrace || !shell) {
      inputTraceRecorder.detach();
      return;
    }
    inputTraceRecorder.attach(shell, () => {
      let flags = 0;
      if (palmGuardRef.current.isPenActive()) flags |= InputFlagBits.PEN_ACTIVE;
      if (palmGuardRef.current.isInCooldown()) flags |= InputFlagBits.IN_COOLDOWN;
      if (pinchActiveRef.current) flags |= InputFlagBits.PINCH_ACTIVE;
      if (settingsRef.current.fingerDrawMode) flags |= InputFlagBits.FINGER_DRAW_MODE;
      return flags;
    });
    return () => {
      inputTraceRecorder.detach();
    };
  }, [settings.recordInputTrace]);

  // A pen contact that began on a page can end elsewhere (the text and hand tools do not capture
  // the pointer, and a page can be removed under it). The page then never sees the lift, and the
  // palm guard would reject every finger, pinch and undo tap from there on.
  useEffect(() => {
    const onPenLift = (e: PointerEvent) => {
      if (e.pointerType === 'pen' && palmGuardRef.current.isPenActive()) {
        palmGuardRef.current.notePenUp();
      }
    };
    window.addEventListener('pointerup', onPenLift, true);
    window.addEventListener('pointercancel', onPenLift, true);
    return () => {
      window.removeEventListener('pointerup', onPenLift, true);
      window.removeEventListener('pointercancel', onPenLift, true);
    };
  }, []);

  const computeFitWidthZoom = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return 1;
    const page = noteRef.current.pages[activePageIndexRef.current] ?? noteRef.current.pages[0];
    const pageW = page?.widthPt ?? 612;
    const horizontalMargin = 72; // 36px margin on either side
    const availableW = Math.max(240, scroller.clientWidth - horizontalMargin);
    return Math.max(0.5, Math.min(4, Number((availableW / pageW).toFixed(3))));
  }, []);

  // Default every newly opened note synchronously to Fit Width before first paint
  useLayoutEffect(() => {
    setZoom(computeFitWidthZoom());
  }, [computeFitWidthZoom]);

  // Re-sync Fit Width after the 220ms sidebar CSS width transition completes (WebKit can
  // coalesce/drop the final ResizeObserver callback if the main thread is busy during mount)
  useEffect(() => {
    if (!fitWidthModeRef.current) return;
    const syncFit = () => {
      if (fitWidthModeRef.current) {
        setZoom(computeFitWidthZoom());
      }
    };
    const rafId = window.requestAnimationFrame(syncFit);
    const timerId = window.setTimeout(syncFit, 260);
    const sidebarEl = document.querySelector<HTMLElement>('.sidebar');
    const onTransitionEnd = (ev: TransitionEvent) => {
      if (ev.propertyName === 'width') syncFit();
    };
    sidebarEl?.addEventListener('transitionend', onTransitionEnd);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timerId);
      sidebarEl?.removeEventListener('transitionend', onTransitionEnd);
    };
  }, [sidebarCollapsed, computeFitWidthZoom]);

  // Zoom changes that bring no anchor of their own (rotation, sidebar, Fit and zoom buttons) must
  // hold the place too. Left alone, the scroll offset would point at a page many pages away, and
  // as it does not change no scroll event would report that page active: it would stay blank.
  // During render the DOM still has the old layout, so this records what is on screen now.
  const laidOutZoomRef = useRef(zoom);
  if (laidOutZoomRef.current !== zoom && !pendingScrollRestoreRef.current) {
    const scroller = scrollerRef.current;
    if (scroller && (scroller.scrollTop > 0 || scroller.scrollLeft > 0)) {
      const view = scroller.getBoundingClientRect();
      const anchor = captureViewAnchor(
        view.left + view.width / 2,
        note.scrollDirection === 'vertical' ? view.top : view.top + view.height / 2
      );
      if (anchor) pendingScrollRestoreRef.current = { anchor, settle: false };
    }
  }
  laidOutZoomRef.current = zoom;

  // Restore scroll anchor synchronously after a pinch-to-zoom or double-tap zoom commit updates page layout
  useLayoutEffect(() => {
    const restore = pendingScrollRestoreRef.current;
    if (!restore) return;
    pendingScrollRestoreRef.current = null;
    applyZoomAnchor(restore.anchor, restore.settle);
  }, [zoom, applyZoomAnchor]);

  useEffect(() => cancelZoomSettle, [cancelZoomSettle]);

  const toggleFitWidth = useCallback(() => {
    setFitWidthMode((prev) => {
      const next = !prev;
      if (next) {
        setZoom(computeFitWidthZoom());
      }
      return next;
    });
  }, [computeFitWidthZoom]);

  // Jump to requested page from Page Manager or PDF internal link
  useEffect(() => {
    if (jumpToPageRequest === null || !scrollerRef.current) return;
    const slot = scrollerRef.current.querySelector<HTMLElement>(
      `[data-page-index="${jumpToPageRequest}"]`
    );
    slot?.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'center' });
    setActivePageIndex(jumpToPageRequest);
    onClearJumpRequest();
  }, [jumpToPageRequest, onClearJumpRequest]);

  // Debounced thumbnail refreshes by page id (editing page 2 must not cancel page 1's)
  const pendingThumbsRef = useRef(new Map<string, { timer: number; run: () => void }>());

  // Clean up playback audio ObjectURL & flush debounced thumbnail refreshes on unmount
  useEffect(() => {
    return () => {
      // Leaving within the debounce window must not drop the refresh: the library card would
      // keep showing the page as it was before the last edits.
      const pending = [...pendingThumbsRef.current.values()];
      pendingThumbsRef.current.clear();
      for (const { timer, run } of pending) {
        window.clearTimeout(timer);
        run();
      }
      if (audioElRef.current) {
        audioElRef.current.pause();
        audioElRef.current.src = '';
      }
      if (audioObjectUrlRef.current) {
        URL.revokeObjectURL(audioObjectUrlRef.current);
        audioObjectUrlRef.current = null;
      }
    };
  }, []);

  // Wipes replayed ink off the wet surface, which live strokes and the lasso share
  const clearReplaySurface = useCallback(() => {
    // An unconditional clear drops the worker's points of a stroke being drawn right now, and
    // the rest of that stroke would stay invisible until pen-up. Its next sample repaints anyway.
    if (activeStrokeRef.current) return;
    // A selection's strokes are hidden on the page and shown only by the overlay wiped here,
    // so it has to be dropped with it or the selected ink vanishes.
    if (lassoBBoxRef.current) clearLasso();
    else sendToWetWorker({ type: 'clear' });
  }, [sendToWetWorker]);

  // 120 FPS Audio-Synced Progressive Ink Replay Loop (FR-AUD-03)
  useEffect(() => {
    if (!isPlaying || !playbackSessionId) {
      clearReplaySurface();
      return;
    }
    governorRef.current?.setPinned(true);
    let stopped = false;
    const ch = new MessageChannel();

    // Committing the time re-renders the editor and repaints the visible dry layers, so it
    // happens only when a ghosted stroke turns solid or the timeline UI is due.
    let sampledMs = -1;
    let committedMs = -1;
    let committedAt = -Infinity;
    let revealSource: NoteDocument['strokesByPage'] | null = null;
    let revealTimes: Float64Array = new Float64Array(0);
    const commitTime = (ms: number) => {
      const { strokesByPage, pages } = noteRef.current;
      if (revealSource !== strokesByPage) {
        revealSource = strokesByPage;
        revealTimes = collectRevealTimes(
          pages
            .slice(Math.max(0, activePageIndex - 2), activePageIndex + 3)
            .map((p) => strokesByPage[p.pageId]),
          playbackSessionId
        );
      }
      sampledMs = ms;
      const now = performance.now();
      if (
        ms >= committedMs &&
        now - committedAt < PLAYBACK_UI_INTERVAL_MS &&
        countRevealed(revealTimes, ms) === countRevealed(revealTimes, committedMs)
      ) {
        return;
      }
      committedMs = ms;
      committedAt = now;
      setPlaybackTimeMs(ms);
    };

    let pageEl: HTMLDivElement | null = null;
    let lookupStrokes: VectorStroke[] | null = null;
    let activeStrokesAt = createActiveStrokeLookup(EMPTY_STROKES, playbackSessionId);
    let replayShown = false;

    const step = () => {
      if (stopped) return;
      const el = audioElRef.current;
      if (el?.paused) {
        // Paused from outside (phone call, Siri, app switch, lock screen) or never started
        // (play() refused): without this the loop and the 120 Hz governor would run forever.
        setIsPlaying(false);
        return;
      }
      if (el) {
        const ms = el.currentTime * 1000;
        commitTime(ms);
        const curPage = noteRef.current.pages[activePageIndex];
        const strokes = (curPage && noteRef.current.strokesByPage[curPage.pageId]) ?? EMPTY_STROKES;
        if (lookupStrokes !== strokes) {
          lookupStrokes = strokes;
          activeStrokesAt = createActiveStrokeLookup(strokes, playbackSessionId);
        }
        const active = activeStrokesAt(ms);
        // Nothing being written now and nothing left on the wet layer: no frame to send.
        if (curPage && (active.length > 0 || replayShown)) {
          if (!pageEl?.isConnected || pageEl.dataset.pageId !== curPage.pageId) {
            pageEl =
              scrollerRef.current?.querySelector<HTMLDivElement>(
                `[data-page-id="${curPage.pageId}"]`
              ) ?? null;
          }
          const wrapRect = stageWrapperRef.current?.getBoundingClientRect();
          if (pageEl && wrapRect) {
            const pRect = pageEl.getBoundingClientRect();
            replayShown = active.length > 0;
            sendToWetWorker({
              type: 'replay-frame',
              offsetX: pRect.left - wrapRect.left,
              offsetY: pRect.top - wrapRect.top,
              zoom,
              paperTheme: getEffectivePaperTheme(curPage),
              activeStrokes: active.map((stroke) => ({
                stroke,
                elapsedDtMs: Math.max(0, ms - (stroke.startAudioMs ?? 0)),
              })),
            });
          }
        }
      }
      window.setTimeout(() => {
        if (!stopped) ch.port2.postMessage(null);
      }, 8);
    };

    ch.port1.onmessage = step;
    ch.port1.start();
    step();

    return () => {
      stopped = true;
      ch.port1.close();
      ch.port2.close();
      // Pausing leaves the timeline on the last sampled position, not the last UI refresh.
      // An unloaded or switched recording has already set its own.
      if (
        sampledMs !== committedMs &&
        audioElRef.current?.dataset.sessionId === playbackSessionId
      ) {
        setPlaybackTimeMs(sampledMs);
      }
      governorRef.current?.setPinned(false);
      if (replayShown && activeStrokeRef.current) {
        // The clear below spares the live stroke; take only the replayed ink off the surface.
        sendToWetWorker({
          type: 'replay-frame',
          offsetX: 0,
          offsetY: 0,
          zoom,
          paperTheme: 'light',
          activeStrokes: [],
        });
      }
      clearReplaySurface();
    };
  }, [isPlaying, playbackSessionId, activePageIndex, zoom, sendToWetWorker, clearReplaySurface]);

  // Undo / Redo helpers (50+ steps per session, CUJ 2)
  const pushCommand = useCallback((cmd: UndoCommand) => {
    undoStackRef.current.push(cmd);
    if (undoStackRef.current.length > 100) undoStackRef.current.shift();
    redoStackRef.current = [];
  }, []);

  // An open lasso selection shows its strokes on the wet overlay and hides them on the page, so
  // undoing under it would leave the old ink on screen (and transform it on the next drag).
  const dropSelectionBeforeHistory = () => {
    if (lassoBBoxRef.current) clearLasso();
  };

  const performUndo = useCallback(
    (fromGesture = false) => {
      const cmd = popApplicableCommand(undoStackRef.current, noteRef.current.pages);
      if (!cmd) return;
      dropSelectionBeforeHistory();
      cmd.undo();
      redoStackRef.current.push(cmd);
      if (fromGesture) onToast(`Undo: ${cmd.description}`, 1400);
    },
    [onToast]
  );

  const performRedo = useCallback(
    (fromGesture = false) => {
      const cmd = popApplicableCommand(redoStackRef.current, noteRef.current.pages);
      if (!cmd) return;
      dropSelectionBeforeHistory();
      cmd.redo();
      undoStackRef.current.push(cmd);
      if (fromGesture) onToast(`Redo: ${cmd.description}`, 1400);
    },
    [onToast]
  );

  // Keyboard shortcuts (Cmd+Z / Cmd+Shift+Z)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        if (document.activeElement?.tagName === 'TEXTAREA' || document.activeElement?.tagName === 'INPUT') {
          return;
        }
        // Behind a dialog (Page Manager, or "open in another tab" while storage is handed over)
        // the page is out of sight: never change ink the user cannot see
        if (document.querySelector('[aria-modal="true"]')) return;
        e.preventDefault();
        if (e.shiftKey) performRedo();
        else performUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [performUndo, performRedo]);

  // Undo step of the current eraser sweep, null until its first dab removes something. Also lets a
  // pinch take back what its first finger rubbed out on landing.
  const eraserSweepRef = useRef<{ command: UndoCommand } | null>(null);
  // Newest pushed edit; lets one eraser sweep collapse into a single undo step (see below)
  const lastEditRef = useRef<StrokeEdit | null>(null);

  const mutatePageStrokes = useCallback(
    (
      pageId: string,
      updater: (prev: VectorStroke[]) => VectorStroke[],
      label: string,
      /** Set when `updater` only appends this stroke: undo then keeps it, not two page snapshots. */
      appended?: VectorStroke
    ) => {
      const before = noteRef.current.strokesByPage[pageId] ?? [];
      const after = updater(before);
      const apply = (list: VectorStroke[]) => {
        const cur = noteRef.current;
        const lastPage = cur.pages[cur.pages.length - 1];
        const shouldAppendNextPage =
          list.length > 0 && lastPage !== undefined && lastPage.pageId === pageId;

        let nextPages = cur.pages;
        const nextStrokesByPage = { ...cur.strokesByPage, [pageId]: list };
        let nextTextBoxesByPage = cur.textBoxesByPage;
        let nextImagesByPage = cur.imagesByPage;

        if (shouldAppendNextPage) {
          const tpl =
            lastPage.source.kind === 'template'
              ? lastPage.source.template
              : settings.defaultTemplate;
          const theme =
            lastPage.source.kind === 'template'
              ? lastPage.source.theme
              : settings.defaultPaperTheme;
          const nextPage = createBlankPage(tpl, theme, generateOrderKey(lastPage.orderKey));
          nextPages = [...cur.pages, nextPage];
          nextStrokesByPage[nextPage.pageId] = [];
          nextTextBoxesByPage = { ...cur.textBoxesByPage, [nextPage.pageId]: [] };
          nextImagesByPage = { ...cur.imagesByPage, [nextPage.pageId]: [] };
        }

        const next: NoteDocument = {
          ...cur,
          updatedAt: Date.now(),
          pages: nextPages,
          strokesByPage: nextStrokesByPage,
          textBoxesByPage: nextTextBoxesByPage,
          imagesByPage: nextImagesByPage,
        };
        const dirtyIds = shouldAppendNextPage
          ? [pageId, nextPages[nextPages.length - 1].pageId]
          : [pageId];
        noteRef.current = next;
        onUpdateNote(next, dirtyIds);

        // Schedule debounced OPFS thumbnail refresh for the modified page
        const targetPageDesc = nextPages.find((p) => p.pageId === pageId);
        if (targetPageDesc) {
          const pendingThumbs = pendingThumbsRef.current;
          window.clearTimeout(pendingThumbs.get(pageId)?.timer);
          const run = () => {
            pendingThumbs.delete(pageId);
            generateAndCacheThumbnail(
              targetPageDesc,
              nextStrokesByPage[pageId] ?? [],
              nextTextBoxesByPage[pageId] ?? []
            ).catch((err) => {
              // Only a preview cache, redrawn on the next edit; the ink is saved separately
              logDiagnostic('warn', 'thumbnails', 'Thumbnail refresh failed', err);
            });
          };
          const refresh = () => {
            // Redrawing a dense page here would drop frames under a stroke, erase or lasso still
            // in contact: wait for a quiet moment.
            if (
              activeStrokeRef.current ||
              lassoDrawingRef.current ||
              lassoDragRef.current.active
            ) {
              entry.timer = window.setTimeout(refresh, 900);
              return;
            }
            run();
          };
          const entry = { timer: window.setTimeout(refresh, 900), run };
          pendingThumbs.set(pageId, entry);
        }
      };
      apply(after);
      // A sweep of the eraser edits the page on nearly every pointermove. As one command each,
      // a single long sweep would push all earlier history (and its own first erasures) off
      // the capped stack, leaving that ink unrecoverable: extend the sweep's command instead.
      const sweep = activeStrokeRef.current?.color === 'eraser';
      const last = lastEditRef.current;
      if (
        sweep &&
        last &&
        last.pageId === pageId &&
        eraserSweepRef.current?.command === last.cmd &&
        undoStackRef.current[undoStackRef.current.length - 1] === last.cmd
      ) {
        last.after = after;
        redoStackRef.current = [];
        return;
      }
      const current = () => noteRef.current.strokesByPage[pageId] ?? [];
      if (appended) {
        const others = () => current().filter((s) => s.id !== appended.id);
        lastEditRef.current = null;
        pushCommand({
          description: label,
          pageId,
          undo: () => apply(others()),
          redo: () => apply([...others(), appended]),
        });
        return;
      }
      const edit = createSnapshotEdit(label, pageId, current, apply, before, after);
      lastEditRef.current = edit;
      pushCommand(edit.cmd);
    },
    [onUpdateNote, pushCommand, settings.defaultTemplate, settings.defaultPaperTheme]
  );

  const getPageOffsets = (pageEl: HTMLDivElement) => {
    const wrapRect = stageWrapperRef.current!.getBoundingClientRect();
    const pRect = pageEl.getBoundingClientRect();
    return { offsetX: pRect.left - wrapRect.left, offsetY: pRect.top - wrapRect.top, pRect };
  };

  // Page geometry for the lasso's per-move path. Anything that can move the page drops it: a
  // re-render (zoom, layout), any scroll, a resize, or a new contact (see handlePointerDown).
  const lassoGeomRef = useRef<
    (ReturnType<typeof getPageOffsets> & { pageEl: HTMLDivElement }) | null
  >(null);
  lassoGeomRef.current = null;
  useEffect(() => {
    const drop = () => {
      lassoGeomRef.current = null;
    };
    window.addEventListener('scroll', drop, { capture: true, passive: true });
    window.addEventListener('resize', drop);
    return () => {
      window.removeEventListener('scroll', drop, { capture: true });
      window.removeEventListener('resize', drop);
    };
  }, []);
  const getLassoPageOffsets = (pageEl: HTMLDivElement) => {
    // A pinch or its settle glide transforms the track every frame: always measure then.
    if (pinchActiveRef.current || zoomSettleRef.current) return getPageOffsets(pageEl);
    const cached = lassoGeomRef.current;
    if (cached && cached.pageEl === pageEl) return cached;
    return (lassoGeomRef.current = { ...getPageOffsets(pageEl), pageEl });
  };

  // Lifted selection, cached so a drag does not re-filter the whole page on every pointermove.
  const lassoLiftedRef = useRef<{
    strokes: VectorStroke[];
    ids: Set<string>;
    lifted: VectorStroke[];
  } | null>(null);
  const getLassoLiftedStrokes = (pageId: string): VectorStroke[] => {
    const strokes = noteRef.current.strokesByPage[pageId] ?? EMPTY_STROKES;
    const cached = lassoLiftedRef.current;
    if (cached && cached.strokes === strokes && cached.ids === hiddenStrokeIds) {
      return cached.lifted;
    }
    // Every drag message structured-clones these points, so leave out the per-point stylus angles
    // and timing that the overlay never draws.
    const lifted = strokes
      .filter((s) => hiddenStrokeIds.has(s.id))
      .map((s) => ({
        ...s,
        points: s.points.map((p) => ({ x: p.x, y: p.y, pressure: p.pressure }) as StrokePoint),
      }));
    lassoLiftedRef.current = { strokes, ids: hiddenStrokeIds, lifted };
    return lifted;
  };

  const getEraserRadiusPt = () =>
    (ERASER_SIZE_PX[settingsRef.current.eraserSize ?? 'medium'] ?? 16) / zoomRef.current;

  /** Unpadded bounds of every point, without materializing one page-sized point array. */
  const computeStrokesBBox = (strokes: VectorStroke[]): BBox => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of strokes) {
      if (s.points.length === 0) continue;
      const b = computeBBox(s.points, 0);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }
    return { minX, minY, maxX, maxY };
  };

  const commitLassoMarquee = (page: PageDescriptor, pageEl: HTMLDivElement, cancelled = false) => {
    const cleanup = lassoWindowCleanupRef.current;
    lassoWindowCleanupRef.current = null;
    cleanup?.();
    if (!lassoDrawingRef.current) return;
    lassoDrawingRef.current = false;
    lassoPointerIdRef.current = null;
    const poly = lassoPolygonRef.current;
    if (!cancelled && poly.length >= 3) {
      const strokes = noteRef.current.strokesByPage[page.pageId] ?? [];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of poly) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const candidates = getSpatialIndex(page.pageId, strokes).queryBBox({
        minX,
        minY,
        maxX,
        maxY,
      });
      const matched = candidates.filter((s) => strokeInLasso(s, poly));
      if (matched.length > 0) {
        const ids = matched.map((s) => s.id);
        const box = computeStrokesBBox(matched);
        lassoBBoxRef.current = box;
        lassoDragRef.current.anchorX = (box.minX + box.maxX) / 2;
        lassoDragRef.current.anchorY = (box.minY + box.maxY) / 2;
        lassoDragRef.current.scale = 1;
        setLassoStrokeIds(ids);
        const { offsetX, offsetY } = getPageOffsets(pageEl);
        sendToWetWorker({
          type: 'lasso-overlay',
          offsetX,
          offsetY,
          zoom: zoomRef.current,
          paperTheme: getEffectivePaperTheme(page),
          polygon: [],
          bbox: box,
          liftedStrokes: matched,
          dx: 0,
          dy: 0,
          scale: 1,
          anchorX: lassoDragRef.current.anchorX,
          anchorY: lassoDragRef.current.anchorY,
        });
        return;
      }
    }
    lassoPolygonRef.current = [];
    lassoBBoxRef.current = null;
    wetSeqRef.current += 1;
    sendToWetWorker({ type: 'clear' });
  };

  /** Commits an in-progress ink stroke to the page it was started on. */
  const commitInkStroke = (active: NonNullable<typeof activeStrokeRef.current>) => {
    // Trim transient lookahead tip on the Wet surface while keeping the exact stroke
    // visible until WebKit's next Page::updateRendering() -> CommitLayerTree presents the Dry layer!
    const finishedSeq = active.seq;
    sendToWetWorker({
      type: 'wet-trim',
      seq: finishedSeq,
      offsetX: active.offsetX,
      offsetY: active.offsetY,
      zoom,
    });
    activeStrokeRef.current = null;

    const endAudioMs =
      active.audioSessionId && isRecordingThisNote && recordingState === 'recording'
        ? getRecordingElapsedMs()
        : active.startAudioMs !== undefined
        ? active.startAudioMs + (active.points[active.points.length - 1]?.dtMs ?? 0)
        : undefined;

    const committed: VectorStroke = {
      id: createId('str'),
      pageId: active.page.pageId,
      tool: active.tool,
      color: active.color,
      width: active.width,
      points: active.points,
      bbox: computeBBox(active.points, active.width),
      shapeKind: 'freehand',
      audioSessionId: active.audioSessionId,
      startAudioMs: active.startAudioMs,
      endAudioMs,
    };

    mutatePageStrokes(active.page.pageId, (prev) => [...prev, committed], 'Add stroke', committed);

    // Clear Wet OffscreenCanvas in a post-rAF macrotask strictly AFTER WebKit flushes the Dry CommitLayerTree
    window.requestAnimationFrame(() => {
      window.setTimeout(() => {
        sendToWetWorker({ type: 'clear', seq: finishedSeq });
      }, 0);
    });
  };

  /**
   * Closes a stroke whose pointerup has not arrived (and may never arrive) without losing its ink.
   * Finger strokes are discarded, exactly like a touch pointercancel.
   */
  const settleInterruptedStroke = () => {
    const active = activeStrokeRef.current;
    if (!active) return;
    // A single-point pen "stroke" here can be a replayed pointerdown, not ink worth keeping.
    if (active.color !== 'eraser' && active.pointerType !== 'touch' && active.points.length > 1) {
      commitInkStroke(active);
      return;
    }
    activeStrokeRef.current = null;
    wetSeqRef.current += 1;
    sendToWetWorker({ type: 'clear' });
  };

  // Zoom changed under a live stroke (rotation, Split View resize refitting the width): re-measure
  // the cached page origin, or every further sample maps to the wrong spot on the page.
  useLayoutEffect(() => {
    const active = activeStrokeRef.current;
    if (!active || !stageWrapperRef.current) return;
    const { offsetX, offsetY, pRect } = getPageOffsets(active.pageEl);
    active.pageLeft = pRect.left;
    active.pageTop = pRect.top;
    active.offsetX = offsetX;
    active.offsetY = offsetY;
  }, [zoom]);

  // Suspending or leaving the note mid-stroke: iPadOS may never deliver the pointerup, so settle the
  // stroke now. Window capture runs ahead of App's own hidden/pagehide listeners, which flush saves.
  const settleInterruptedStrokeRef = useRef(settleInterruptedStroke);
  settleInterruptedStrokeRef.current = settleInterruptedStroke;

  /** Finishes a gesture whose pointerup did not reach the page slot it started on. */
  const finishStrayGesture = (e: PointerEvent) => {
    const cancelled = e.type === 'pointercancel';
    const active = activeStrokeRef.current;
    if (active) {
      if (active.pointerId === e.pointerId) handlePointerUp(e, active.page, active.pageEl, cancelled);
      return;
    }
    const drag = lassoDragRef.current;
    if (!drag.active || drag.pointerId !== e.pointerId || !drag.pageEl) return;
    const page = noteRef.current.pages.find((p) => p.pageId === lassoPageId);
    if (page) handlePointerUp(e, page, drag.pageEl, cancelled);
    else drag.active = false;
  };
  const finishStrayGestureRef = useRef(finishStrayGesture);
  finishStrayGestureRef.current = finishStrayGesture;
  useEffect(() => {
    // Bubble phase: the slot's own handler runs first and normally leaves nothing to finish.
    const onEnd = (e: PointerEvent) => finishStrayGestureRef.current(e);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
  }, []);

  useEffect(() => {
    const onHidden = (e: Event) => {
      if (e.type === 'pagehide' || document.visibilityState === 'hidden') {
        settleInterruptedStrokeRef.current();
      }
    };
    window.addEventListener('visibilitychange', onHidden, true);
    window.addEventListener('pagehide', onHidden, true);
    return () => {
      window.removeEventListener('visibilitychange', onHidden, true);
      window.removeEventListener('pagehide', onHidden, true);
      settleInterruptedStrokeRef.current();
      // A marquee still being drawn would keep its window listeners firing into the dead editor.
      lassoWindowCleanupRef.current?.();
      lassoWindowCleanupRef.current = null;
    };
  }, []);

  /* ============================================================================
     Pointer Input Handling (240 Hz Coalesced + Predicted + Palm Rejection)
     ============================================================================ */
  const handlePointerDown = (e: PointerEvent, page: PageDescriptor, pageEl: HTMLDivElement) => {
    // A right/middle click opens a context menu that swallows its pointerup: never start a gesture.
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    governorRef.current?.wake();
    // Page rects are measured below; a zoom glide still in flight would offset them.
    cancelZoomSettle();
    lassoGeomRef.current = null;

    if (pinchActiveRef.current) {
      inputTraceRecorder.recordDecision(
        ArbitrationDecision.REJECTED_PINCH_ACTIVE,
        e.pointerId,
        e.clientX,
        e.clientY,
        encodePointerType(e.pointerType)
      );
      return;
    }

    if (e.pointerType === 'pen') {
      palmGuardRef.current.notePenDown();
      // If a resting palm touched down moments before the Apple Pencil nib, preempt it immediately!
      if (activeStrokeRef.current && activeStrokeRef.current.pointerType !== 'pen') {
        activeStrokeRef.current = null;
        wetSeqRef.current += 1;
        sendToWetWorker({ type: 'clear' });
        inputTraceRecorder.recordDecision(
          ArbitrationDecision.PREEMPTED_TOUCH_FOR_PEN,
          e.pointerId,
          e.clientX,
          e.clientY,
          InputTypeCode.PEN
        );
      } else {
        inputTraceRecorder.recordDecision(
          ArbitrationDecision.ACCEPTED_PEN,
          e.pointerId,
          e.clientX,
          e.clientY,
          InputTypeCode.PEN
        );
      }
    } else if (palmGuardRef.current.shouldRejectTouch(e)) {
      inputTraceRecorder.recordDecision(
        ArbitrationDecision.REJECTED_PALM_GUARD,
        e.pointerId,
        e.clientX,
        e.clientY,
        InputTypeCode.TOUCH
      );
      return;
    } else if (e.pointerType === 'touch' && isPalmSizedContact(e.width, e.height)) {
      inputTraceRecorder.recordDecision(
        ArbitrationDecision.REJECTED_CONTACT_SIZE,
        e.pointerId,
        e.clientX,
        e.clientY,
        InputTypeCode.TOUCH
      );
      return;
    }

    // If finger-draw is off and user touches with finger, let native UIScrollView pan!
    if (e.pointerType === 'touch' && !settings.fingerDrawMode && tool !== 'pan') {
      inputTraceRecorder.recordDecision(
        ArbitrationDecision.REJECTED_FINGER_DRAW_OFF,
        e.pointerId,
        e.clientX,
        e.clientY,
        InputTypeCode.TOUCH
      );
      return;
    }

    // A second finger landing on a finger-eraser contact starts a pinch or two-finger tap, which
    // must not erase: skip its dab and take back what the first finger rubbed out on landing.
    const sweeping = activeStrokeRef.current;
    if (
      sweeping?.color === 'eraser' &&
      sweeping.pointerType === 'touch' &&
      sweeping.pointerId !== e.pointerId &&
      e.pointerType === 'touch'
    ) {
      settleInterruptedStroke();
      const sweep = eraserSweepRef.current;
      if (
        sweep &&
        undoStackRef.current.at(-1) === sweep.command &&
        (e.timeStamp || performance.now()) - sweeping.startPerf < 350
      ) {
        performUndo();
      }
      return;
    }

    // The previous stroke never got its pointerup: keep its ink instead of overwriting it.
    settleInterruptedStroke();

    // Bumping the signal re-renders the whole editor in the middle of a pen-down, so only do it
    // when the toolbar actually has a popover or edit mode to dismiss.
    if (
      document.getElementsByClassName('toolbar-popover').length > 0 ||
      document.getElementsByClassName('is-editing').length > 0
    ) {
      setClosePopoverSignal((n) => n + 1);
    }

    // Plain panning needs no page coordinates: do not force layout at the start of a scroll.
    if (tool === 'pan' && !playbackSessionId) {
      setSelectedTextBoxId(null);
      setSelectedImageId(null);
      return;
    }

    const { offsetX, offsetY, pRect } = getPageOffsets(pageEl);
    const xPt = (e.clientX - pRect.left) / zoom;
    const yPt = (e.clientY - pRect.top) / zoom;

    // Audio Playback Tap-Stroke-to-Jump (FR-AUD-02) via O(1) spatial index
    if (tool === 'pan' && playbackSessionId) {
      const strokes = noteRef.current.strokesByPage[page.pageId] ?? [];
      const radius = 12 / zoom;
      const candidates = getSpatialIndex(page.pageId, strokes).queryPoint(xPt, yPt, radius);
      const hit = candidates.find(
        (s) => s.audioSessionId && hitTestStroke(s, xPt, yPt, radius)
      );
      if (hit && hit.startAudioMs !== undefined) {
        void jumpAudioToStroke(hit.audioSessionId!, hit.startAudioMs);
        return;
      }
    }

    if (tool === 'pan') {
      setSelectedTextBoxId(null);
      setSelectedImageId(null);
      return;
    }

    // Text Box tool: drop a new typed text box at tap point (FR-INK-06)
    if (tool === 'text') {
      const textPenPreset =
        activePreset.tool === 'pen'
          ? activePreset
          : settings.toolPresets.find((p) => p.tool === 'pen');
      const newBox: TextBoxItem = {
        id: createId('txt'),
        pageId: page.pageId,
        x: Math.max(12, Math.min(page.widthPt - 180, xPt)),
        y: Math.max(12, Math.min(page.heightPt - 60, yPt)),
        width: 210,
        height: 44,
        plainText: '',
        fontFamily: 'sans',
        fontSize: 15,
        color: textPenPreset?.color ?? '#18181b',
        bold: false,
        italic: false,
        underline: false,
        listMode: 'none',
        audioSessionId: isRecordingThisNote ? recordingSessionId ?? undefined : undefined,
        startAudioMs:
          isRecordingThisNote && recordingState === 'recording'
            ? getRecordingElapsedMs()
            : undefined,
      };
      const prevBoxes = noteRef.current.textBoxesByPage[page.pageId] ?? [];
      onUpdateNote(
        {
          ...noteRef.current,
          updatedAt: Date.now(),
          textBoxesByPage: {
            ...noteRef.current.textBoxesByPage,
            [page.pageId]: [...prevBoxes, newBox],
          },
        },
        [page.pageId]
      );
      setSelectedTextBoxId(newBox.id);
      return;
    }

    try {
      pageEl.setPointerCapture?.(e.pointerId);
    } catch {
      // WebKit may throw or reject pointer capture on synthetic/transient pointers
    }

    // Eraser tool (Analytical Precision Partial or Whole-Stroke + live 120 Hz cursor ring)
    if (tool === 'eraser') {
      const radiusPt = getEraserRadiusPt();
      eraserSweepRef.current = null;
      applyEraserAt(page.pageId, xPt, yPt);
      sendToWetWorker({
        type: 'eraser-cursor',
        offsetX,
        offsetY,
        zoom,
        x: xPt,
        y: yPt,
        radiusPt,
      });
      const nowPerf = e.timeStamp || performance.now();
      activeStrokeRef.current = {
        seq: 0,
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        page,
        pageEl,
        pageLeft: pRect.left,
        pageTop: pRect.top,
        offsetX,
        offsetY,
        tool: 'pen',
        color: 'eraser',
        width: radiusPt,
        paperTheme: 'light',
        points: [],
        startPerf: nowPerf,
        lastBatchPerf: nowPerf,
        lastRawTimeStamp: e.timeStamp || 0,
      };
      return;
    }

    // Lasso tool: hit-test corner resize handles, inside bbox move, or tap-outside dismiss
    if (tool === 'lasso') {
      if (lassoPageId === page.pageId && lassoStrokeIds.length > 0 && lassoBBoxRef.current) {
        const box = lassoBBoxRef.current;
        const pad = 6 / Math.max(0.5, zoom);
        const cornerHitR = 18 / Math.max(0.5, zoom);
        const corners = [
          { x: box.minX - pad, y: box.minY - pad, oppX: box.maxX, oppY: box.maxY },
          { x: box.maxX + pad, y: box.minY - pad, oppX: box.minX, oppY: box.maxY },
          { x: box.maxX + pad, y: box.maxY + pad, oppX: box.minX, oppY: box.minY },
          { x: box.minX - pad, y: box.maxY + pad, oppX: box.maxX, oppY: box.minY },
        ];
        const hitCorner = corners.find((c) => Math.hypot(xPt - c.x, yPt - c.y) <= cornerHitR);
        if (hitCorner) {
          lassoDragRef.current = {
            active: true,
            pointerId: e.pointerId,
            mode: 'resize',
            startX: xPt,
            startY: yPt,
            dx: 0,
            dy: 0,
            scale: 1,
            anchorX: hitCorner.oppX,
            anchorY: hitCorner.oppY,
            startCornerDist: Math.max(12, Math.hypot(xPt - hitCorner.oppX, yPt - hitCorner.oppY)),
            pageEl,
          };
          return;
        }
        const insidePad = 10 / Math.max(0.5, zoom);
        if (
          xPt >= box.minX - insidePad &&
          xPt <= box.maxX + insidePad &&
          yPt >= box.minY - insidePad &&
          yPt <= box.maxY + insidePad
        ) {
          lassoDragRef.current = {
            active: true,
            pointerId: e.pointerId,
            mode: 'move',
            startX: xPt,
            startY: yPt,
            dx: 0,
            dy: 0,
            scale: 1,
            anchorX: (box.minX + box.maxX) / 2,
            anchorY: (box.minY + box.maxY) / 2,
            startCornerDist: 1,
            pageEl,
          };
          return;
        }
        // Tapped outside selection: dismiss cleanly (and allow starting a new marquee if dragged)
        clearLasso();
      }
      lassoWindowCleanupRef.current?.();
      lassoWindowCleanupRef.current = null;
      // A drag that lost its pointerup on another page would otherwise swallow this marquee.
      lassoDragRef.current.active = false;
      setLassoPageId(page.pageId);
      // A fresh [] would re-render the whole editor on every marquee pen-down.
      setLassoStrokeIds((prev) => (prev.length === 0 ? prev : []));
      lassoPolygonRef.current = [{ x: xPt, y: yPt }];
      lassoDrawingRef.current = true;
      lassoPointerIdRef.current = e.pointerId;

      // WebKit fallback: if setPointerCapture is dropped/ignored on the page slot,
      // window-level listeners guarantee lasso points & pointerup always complete cleanly.
      const drawPointerId = e.pointerId;
      const onWinMove = (we: PointerEvent) => {
        if (!lassoDrawingRef.current || we.pointerId !== drawPointerId) return;
        if (pageEl.contains(we.target as Node | null)) return;
        const { offsetX: ox, offsetY: oy, pRect: pr } = getLassoPageOffsets(pageEl);
        const curZoom = zoomRef.current;
        const pt = { x: (we.clientX - pr.left) / curZoom, y: (we.clientY - pr.top) / curZoom };
        const last = lassoPolygonRef.current[lassoPolygonRef.current.length - 1];
        if (last && last.x === pt.x && last.y === pt.y) return;
        lassoPolygonRef.current.push(pt);
        sendToWetWorker({
          type: 'lasso-overlay',
          offsetX: ox,
          offsetY: oy,
          zoom: curZoom,
          paperTheme: getEffectivePaperTheme(page),
          polygon: lassoPolygonRef.current,
          bbox: null,
          liftedStrokes: [],
          dx: 0,
          dy: 0,
          scale: 1,
          anchorX: 0,
          anchorY: 0,
        });
      };
      const onWinUp = (we: PointerEvent) => {
        if (we.pointerId !== drawPointerId) return;
        const cleanup = lassoWindowCleanupRef.current;
        lassoWindowCleanupRef.current = null;
        cleanup?.();
        if (!lassoDrawingRef.current) return;
        commitLassoMarquee(page, pageEl, we.type === 'pointercancel');
      };
      window.addEventListener('pointermove', onWinMove);
      window.addEventListener('pointerup', onWinUp);
      window.addEventListener('pointercancel', onWinUp);
      lassoWindowCleanupRef.current = () => {
        window.removeEventListener('pointermove', onWinMove);
        window.removeEventListener('pointerup', onWinUp);
        window.removeEventListener('pointercancel', onWinUp);
      };
      return;
    }

    // Pen or Highlighter stroke start — ZERO filter lag on Apple Pencil!
    const inkTool = activePreset.tool;
    const color = activePreset.color;
    const width = activePreset.width;
    const paperTheme: PaperTheme = getEffectivePaperTheme(page);
    const startPerf = e.timeStamp || performance.now();

    const isPen = e.pointerType === 'pen';
    filterXRef.current.reset();
    filterYRef.current.reset();
    predictorRef.current.reset();

    const fx = isPen ? xPt : filterXRef.current.filter(xPt, startPerf);
    const fy = isPen ? yPt : filterYRef.current.filter(yPt, startPerf);

    const anyE = e as PointerEvent & { altitudeAngle?: number; azimuthAngle?: number };
    const firstPt: StrokePoint = {
      x: fx,
      y: fy,
      pressure: isPen ? e.pressure || 0.5 : 0.5,
      altitude: anyE.altitudeAngle ?? Math.PI / 2,
      azimuth: anyE.azimuthAngle ?? 0,
      dtMs: 0,
    };
    predictorRef.current.pushSample(firstPt, startPerf);

    const audioSessionId =
      isRecordingThisNote && recordingState === 'recording'
        ? recordingSessionId ?? undefined
        : undefined;
    const startAudioMs =
      isRecordingThisNote && recordingState === 'recording'
        ? getRecordingElapsedMs()
        : undefined;

    const seq = ++wetSeqRef.current;

    activeStrokeRef.current = {
      seq,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      page,
      pageEl,
      pageLeft: pRect.left,
      pageTop: pRect.top,
      offsetX,
      offsetY,
      tool: inkTool,
      color,
      width,
      paperTheme,
      points: [firstPt],
      startPerf,
      lastBatchPerf: startPerf,
      lastRawTimeStamp: e.timeStamp || 0,
      audioSessionId,
      startAudioMs,
    };

    // Dispatch wet-start immediately (<0.1ms) so initial pen-down dot renders on the very next 120 Hz scanout!
    sendToWetWorker({
      type: 'wet-start',
      seq,
      tool: inkTool,
      color,
      width,
      paperTheme,
      offsetX,
      offsetY,
      zoom,
      point: firstPt,
    });
  };

  const lastEraserSampleRef = useRef<{
    stroke: object | null;
    ink: VectorStroke[] | undefined;
    x: number;
    y: number;
  }>({ stroke: null, ink: undefined, x: 0, y: 0 });

  const handlePointerMove = (e: PointerEvent, page: PageDescriptor, pageEl: HTMLDivElement) => {
    if (e.pointerType === 'touch' && palmGuardRef.current.shouldRejectTouch(e)) return;

    // Hovering mouse with no button held: if its pointerup was lost (released outside the window,
    // over a dialog), end the gesture here instead of inking along with the hover.
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      handlePointerUp(e, page, pageEl);
      return;
    }

    // Safari 27 dispatches every Apple Pencil pointermove a second time right after the matching
    // touchmove, carrying the identical coalesced batch (45% of all pen moves in device traces).
    // Drop the replay before paying for coalesced/predicted unpacking, eraser sweeps or lasso posts.
    const lastMove = lastPointerMoveRef.current;
    if (
      e.timeStamp > 0 &&
      lastMove.pointerId === e.pointerId &&
      lastMove.timeStamp === e.timeStamp &&
      lastMove.x === e.clientX &&
      lastMove.y === e.clientY
    ) {
      return;
    }
    lastMove.pointerId = e.pointerId;
    lastMove.timeStamp = e.timeStamp;
    lastMove.x = e.clientX;
    lastMove.y = e.clientY;

    // Active Lasso marquee, move, or corner resize. A stroke that was already down when the tool
    // was switched to Lasso keeps ownership of its pointer until it lifts.
    if (tool === 'lasso' && activeStrokeRef.current?.pointerId !== e.pointerId) {
      // Hovering (Pencil or mouse) with no drag or marquee in progress: nothing to measure.
      if (!lassoDragRef.current.active && !lassoDrawingRef.current) return;
      // A second finger turned this into a pinch / two-finger scroll: drop the lasso gesture, or
      // lifting the fingers would commit their travel as a move of the selected ink.
      if (pinchActiveRef.current && e.pointerType === 'touch') {
        handlePointerUp(e, page, pageEl, true);
        return;
      }
      // Without pointer capture the move can land on another page: its coordinates do not apply.
      if (page.pageId !== lassoPageId) return;
      const pageMayHaveMoved = lassoGeomRef.current === null || pinchActiveRef.current;
      const { offsetX, offsetY, pRect } = getLassoPageOffsets(pageEl);
      const pt = { x: (e.clientX - pRect.left) / zoom, y: (e.clientY - pRect.top) / zoom };
      const paperTheme: PaperTheme = getEffectivePaperTheme(page);
      if (lassoDragRef.current.active) {
        if (lassoDragRef.current.pointerId !== e.pointerId) return;
        const { dx: sentDx, dy: sentDy, scale: sentScale } = lassoDragRef.current;
        if (lassoDragRef.current.mode === 'resize') {
          const curDist = Math.max(
            8,
            Math.hypot(pt.x - lassoDragRef.current.anchorX, pt.y - lassoDragRef.current.anchorY)
          );
          lassoDragRef.current.scale = Math.max(
            0.25,
            Math.min(4, curDist / lassoDragRef.current.startCornerDist)
          );
          lassoDragRef.current.dx = 0;
          lassoDragRef.current.dy = 0;
        } else {
          lassoDragRef.current.dx = pt.x - lassoDragRef.current.startX;
          lassoDragRef.current.dy = pt.y - lassoDragRef.current.startY;
          lassoDragRef.current.scale = 1;
        }
        // Pressure/tilt-only moves would re-send and redraw the identical overlay.
        if (
          !pageMayHaveMoved &&
          lassoDragRef.current.dx === sentDx &&
          lassoDragRef.current.dy === sentDy &&
          lassoDragRef.current.scale === sentScale
        ) {
          return;
        }
        const lifted = getLassoLiftedStrokes(page.pageId);
        sendToWetWorker({
          type: 'lasso-overlay',
          offsetX,
          offsetY,
          zoom,
          paperTheme,
          // The marquee is not drawn while strokes are lifted: do not clone it on every move.
          polygon: lifted.length > 0 && lassoBBoxRef.current ? [] : lassoPolygonRef.current,
          bbox: lassoBBoxRef.current,
          liftedStrokes: lifted,
          dx: lassoDragRef.current.dx,
          dy: lassoDragRef.current.dy,
          scale: lassoDragRef.current.scale,
          anchorX: lassoDragRef.current.anchorX,
          anchorY: lassoDragRef.current.anchorY,
        });
        return;
      }
      if (
        lassoDrawingRef.current &&
        lassoPointerIdRef.current === e.pointerId &&
        lassoPolygonRef.current.length > 0
      ) {
        // A Pencil held still keeps firing pressure/tilt moves: they add nothing to the outline.
        const last = lassoPolygonRef.current[lassoPolygonRef.current.length - 1];
        if (last.x === pt.x && last.y === pt.y) return;
        lassoPolygonRef.current.push(pt);
        sendToWetWorker({
          type: 'lasso-overlay',
          offsetX,
          offsetY,
          zoom,
          paperTheme,
          polygon: lassoPolygonRef.current,
          bbox: null,
          liftedStrokes: [],
          dx: 0,
          dy: 0,
          scale: 1,
          anchorX: 0,
          anchorY: 0,
        });
      }
      return;
    }

    const active = activeStrokeRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    governorRef.current?.wake();

    // ZERO DOM reflows on the hot ink path: use cached pageLeft / pageTop from pointerdown!
    const toPageCoords = (cx: number, cy: number) => ({
      x: (cx - active.pageLeft) / zoom,
      y: (cy - active.pageTop) / zoom,
    });

    // Active Eraser sweep + live 120 Hz circular cursor ring
    if (active.color === 'eraser') {
      const pt = toPageCoords(e.clientX, e.clientY);
      // Coordinates are relative to the page the sweep started on, so erase only there.
      // Pressure/tilt-only moves of a still Pencil: this exact spot was just swept, so there is
      // nothing left to test, commit or redraw unless the page's ink changed since.
      const inkNow = noteRef.current.strokesByPage[active.page.pageId];
      const swept = lastEraserSampleRef.current;
      if (
        swept.stroke === active &&
        swept.ink === inkNow &&
        swept.x === pt.x &&
        swept.y === pt.y
      ) {
        return;
      }
      lastEraserSampleRef.current = { stroke: active, ink: inkNow, x: pt.x, y: pt.y };
      applyEraserAt(active.page.pageId, pt.x, pt.y);
      sendToWetWorker({
        type: 'eraser-cursor',
        offsetX: active.offsetX,
        offsetY: active.offsetY,
        zoom,
        x: pt.x,
        y: pt.y,
        radiusPt: getEraserRadiusPt(),
      });
      return;
    }

    // Unpack 240 Hz coalesced + UIKit predicted samples with overlap/backtrack deduplication
    const {
      coalesced,
      predicted: nativePredicted,
      maxRawTimeStamp,
    } = unpackPointerSamples(
      e,
      toPageCoords,
      active.startPerf,
      active.lastBatchPerf,
      active.lastRawTimeStamp,
      active.points
    );
    active.lastBatchPerf = e.timeStamp || performance.now();
    active.lastRawTimeStamp = maxRawTimeStamp;

    const isPen = active.pointerType === 'pen';
    const newPoints: StrokePoint[] = [];

    for (const item of coalesced) {
      const raw = item.point;
      // Zero filter delay for Apple Pencil; fast 22Hz micro-smoothing only for mouse/finger
      const fx = isPen ? raw.x : filterXRef.current.filter(raw.x, item.exactTimeMs);
      const fy = isPen ? raw.y : filterYRef.current.filter(raw.y, item.exactTimeMs);
      const prev = active.points[active.points.length - 1];
      const d = Math.hypot(fx - prev.x, fy - prev.y);
      if (d >= 0.35) {
        // `raw` was built for this batch alone, so keep it instead of copying every 240 Hz sample.
        raw.x = fx;
        raw.y = fy;
        active.points.push(raw);
        newPoints.push(raw);
        predictorRef.current.pushSample(raw, item.exactTimeMs);
      }
    }

    if (newPoints.length === 0) return;

    // Compute 2nd-order curvature-damped kinematic predicted tip (solves WebKit Bug 284852 + pipeline lag!)
    const lastCommitted = active.points[active.points.length - 1];
    const predictedTip = predictorRef.current.predict(
      lastCommitted,
      nativePredicted,
      settings.predictionLookaheadMs ?? 10
    );

    // Stream ONLY O(1) delta points + transient predicted tip to 2D OffscreenCanvas worker!
    sendToWetWorker({
      type: 'wet-append',
      seq: active.seq,
      offsetX: active.offsetX,
      offsetY: active.offsetY,
      zoom,
      newPoints,
      predicted: predictedTip,
    });
  };

  const handlePointerUp = (
    e: PointerEvent,
    page: PageDescriptor,
    pageEl: HTMLDivElement,
    cancelled = false
  ) => {
    if (e.pointerType === 'pen') {
      palmGuardRef.current.notePenUp();
    }

    // Finish Lasso selection or commit Lasso move/resize (never swallow the pointerup of a stroke
    // that was already down when the tool was switched to Lasso: its ink would be lost)
    if (tool === 'lasso' && activeStrokeRef.current?.pointerId !== e.pointerId) {
      // Lifted over another page (no pointer capture): the window pointerup listeners finish the
      // gesture on the page it belongs to.
      if (page.pageId !== lassoPageId) return;
      if (lassoDragRef.current.active) {
        if (lassoDragRef.current.pointerId !== e.pointerId) return;
        const { dx, dy, scale, anchorX, anchorY } = lassoDragRef.current;
        lassoDragRef.current.active = false;
        lassoDragRef.current.pointerId = null;
        lassoLiftedRef.current = null;
        const idSet = new Set(lassoStrokeIds);
        let updatedLifted: VectorStroke[] = (noteRef.current.strokesByPage[page.pageId] ?? []).filter(
          (s) => idSet.has(s.id)
        );
        if (!cancelled && (Math.abs(dx) > 1 || Math.abs(dy) > 1 || Math.abs(scale - 1) > 0.01)) {
          updatedLifted = updatedLifted.map((s) => {
            const pts = s.points.map((p) => ({
              ...p,
              x: anchorX + (p.x - anchorX) * scale + dx,
              y: anchorY + (p.y - anchorY) * scale + dy,
            }));
            return { ...s, points: pts, bbox: computeBBox(pts, s.width) };
          });
          const updatedMap = new Map(updatedLifted.map((s) => [s.id, s]));
          mutatePageStrokes(
            page.pageId,
            (prev) => prev.map((s) => updatedMap.get(s.id) ?? s),
            'Transform Lasso selection'
          );
          if (updatedLifted.some((s) => s.points.length > 0)) {
            const newBox = computeStrokesBBox(updatedLifted);
            lassoBBoxRef.current = newBox;
            lassoDragRef.current.anchorX = (newBox.minX + newBox.maxX) / 2;
            lassoDragRef.current.anchorY = (newBox.minY + newBox.maxY) / 2;
          }
          lassoDragRef.current.dx = 0;
          lassoDragRef.current.dy = 0;
          lassoDragRef.current.scale = 1;
        }
        // Keep the lifted selection & bounding box visible until the user taps outside!
        const { offsetX, offsetY } = getPageOffsets(pageEl);
        sendToWetWorker({
          type: 'lasso-overlay',
          offsetX,
          offsetY,
          zoom,
          paperTheme: getEffectivePaperTheme(page),
          polygon: [],
          bbox: lassoBBoxRef.current,
          liftedStrokes: updatedLifted,
          dx: 0,
          dy: 0,
          scale: 1,
          anchorX: lassoDragRef.current.anchorX,
          anchorY: lassoDragRef.current.anchorY,
        });
        return;
      }

      if (lassoPointerIdRef.current !== null && lassoPointerIdRef.current !== e.pointerId) return;
      commitLassoMarquee(page, pageEl, cancelled);
      return;
    }

    const active = activeStrokeRef.current;
    if (!active || active.pointerId !== e.pointerId) return;

    if (active.color === 'eraser') {
      activeStrokeRef.current = null;
      wetSeqRef.current += 1;
      sendToWetWorker({ type: 'clear' });
      if (settings.eraserAutoReturn && tool === 'eraser') {
        setTool(activePreset.tool);
      }
      return;
    }

    // If Safari cancelled a touch pointer (e.g. OS scroll/gesture takeover), discard the accidental dot
    if (cancelled && active.pointerType === 'touch') {
      activeStrokeRef.current = null;
      wetSeqRef.current += 1;
      sendToWetWorker({ type: 'clear' });
      inputTraceRecorder.recordDecision(
        ArbitrationDecision.TOUCH_STROKE_CANCELLED,
        e.pointerId,
        e.clientX,
        e.clientY,
        InputTypeCode.TOUCH
      );
      return;
    }

    commitInkStroke(active);
  };

  const eraseStrokes = (
    pageId: string,
    updater: (prev: VectorStroke[]) => VectorStroke[],
    label: string
  ) => {
    mutatePageStrokes(pageId, updater, label);
    const command = undoStackRef.current.at(-1);
    eraserSweepRef.current = command ? { command } : null;
  };

  const liveStrokesRef = useRef<{ list: VectorStroke[]; set: Set<VectorStroke> } | null>(null);

  const applyEraserAt = (pageId: string, xPt: number, yPt: number) => {
    const radius = getEraserRadiusPt();
    const strokes = noteRef.current.strokesByPage[pageId] ?? [];
    if (strokes.length === 0) return;

    // O(1) spatial hash lookup so 5,000+ stroke pages erase at 120 FPS (<0.15ms)
    let candidates = getSpatialIndex(pageId, strokes).queryPoint(xPt, yPt, radius);
    if (candidates.length === 0) return;
    // The index's append shortcut can keep objects that were since replaced (recolor or move,
    // then write): rebuild it rather than clip stale geometry. The set is built once per edit.
    let live = liveStrokesRef.current;
    if (live?.list !== strokes) {
      liveStrokesRef.current = live = { list: strokes, set: new Set(strokes) };
    }
    const { set } = live;
    if (candidates.some((c) => !set.has(c))) {
      spatialIndexMapRef.current.delete(pageId);
      candidates = getSpatialIndex(pageId, strokes).queryPoint(xPt, yPt, radius);
    }

    if (settingsRef.current.eraserMode === 'stroke') {
      const hitIds = new Set<string>();
      for (const s of candidates) {
        if (hitTestStroke(s, xPt, yPt, radius)) hitIds.add(s.id);
      }
      if (hitIds.size === 0) return;
      eraseStrokes(pageId, (prev) => prev.filter((s) => !hitIds.has(s.id)), 'Erase stroke');
    } else {
      // Clip the few candidates first: most sweep moves only pass near ink, and must not
      // rebuild the whole 5,000-stroke list just to find out nothing changed.
      let splits: Map<VectorStroke, VectorStroke[]> | null = null;
      for (const s of candidates) {
        const split = partialEraseStroke(s, xPt, yPt, radius, () => createId('str'));
        if (split !== null) (splits ??= new Map()).set(s, split);
      }
      if (splits === null) return;
      const next: VectorStroke[] = [];
      for (const s of strokes) {
        const split = splits.get(s);
        if (split === undefined) next.push(s);
        else next.push(...split);
      }
      eraseStrokes(pageId, () => next, 'Partial vector erase');
    }
  };

  /* ============================================================================
     Lasso Batch Actions (Recolor / Scale / Duplicate / Delete)
     ============================================================================ */
  const clearLasso = () => {
    const cleanup = lassoWindowCleanupRef.current;
    lassoWindowCleanupRef.current = null;
    cleanup?.();
    lassoDrawingRef.current = false;
    if (
      lassoStrokeIds.length === 0 &&
      lassoPolygonRef.current.length === 0 &&
      lassoPageId === null &&
      lassoBBoxRef.current === null
    ) {
      return;
    }
    lassoBBoxRef.current = null;
    lassoLiftedRef.current = null;
    lassoDragRef.current.active = false;
    lassoPolygonRef.current = [];
    setLassoStrokeIds((prev) => (prev.length === 0 ? prev : []));
    setLassoPageId(null);
    wetSeqRef.current += 1;
    sendToWetWorker({ type: 'clear' });
  };

  // Selected strokes are hidden on the page and exist only on the wet overlay, which is wiped by
  // the replay effect above (zoom, page change, playback) and by a resize, and does not scroll.
  // Lift them again from the note after any of these, and after undo/redo changed them; let go
  // of the selection when they are gone or a replay needs the overlay.
  const lassoStrokes = lassoPageId ? note.strokesByPage[lassoPageId] : undefined;
  useEffect(() => {
    if (!lassoPageId || lassoStrokeIds.length === 0) return;
    const wrapper = stageWrapperRef.current;
    const scroller = scrollerRef.current;
    const page = noteRef.current.pages.find((p) => p.pageId === lassoPageId);
    const lifted = (lassoStrokes ?? []).filter((s) => hiddenStrokeIds.has(s.id));
    if (isPlaying || !page || !wrapper || !scroller || lifted.length === 0) {
      clearLasso();
      return;
    }
    const box = computeStrokesBBox(lifted);
    const lift = () => {
      if (lassoDragRef.current.active) return;
      const pageEl = scroller.querySelector<HTMLDivElement>(`[data-page-id="${page.pageId}"]`);
      if (!pageEl) return;
      lassoBBoxRef.current = box;
      lassoDragRef.current.anchorX = (box.minX + box.maxX) / 2;
      lassoDragRef.current.anchorY = (box.minY + box.maxY) / 2;
      const { offsetX, offsetY } = getPageOffsets(pageEl);
      sendToWetWorker({
        type: 'lasso-overlay',
        offsetX,
        offsetY,
        zoom: zoomRef.current,
        paperTheme: getEffectivePaperTheme(page),
        polygon: [],
        bbox: box,
        liftedStrokes: lifted,
        dx: 0,
        dy: 0,
        scale: 1,
        anchorX: lassoDragRef.current.anchorX,
        anchorY: lassoDragRef.current.anchorY,
      });
    };
    lift();
    scroller.addEventListener('scroll', lift, { passive: true });
    const resizeObs = new ResizeObserver(lift);
    resizeObs.observe(wrapper);
    return () => {
      scroller.removeEventListener('scroll', lift);
      resizeObs.disconnect();
    };
  }, [lassoPageId, lassoStrokeIds, lassoStrokes, isPlaying, activePageIndex, zoom]);

  const recolorLasso = (newColor: string) => {
    if (!lassoPageId || lassoStrokeIds.length === 0) return;
    const idSet = new Set(lassoStrokeIds);
    mutatePageStrokes(
      lassoPageId,
      (prev) => prev.map((s) => (idSet.has(s.id) ? { ...s, color: newColor } : s)),
      'Recolor Lasso selection'
    );
    clearLasso();
  };

  const scaleLasso = (factor: number) => {
    if (!lassoPageId || lassoStrokeIds.length === 0) return;
    const idSet = new Set(lassoStrokeIds);
    const { anchorX, anchorY } = lassoDragRef.current;
    mutatePageStrokes(
      lassoPageId,
      (prev) =>
        prev.map((s) => {
          if (!idSet.has(s.id)) return s;
          const pts = s.points.map((p) => ({
            ...p,
            x: anchorX + (p.x - anchorX) * factor,
            y: anchorY + (p.y - anchorY) * factor,
          }));
          return { ...s, points: pts, bbox: computeBBox(pts, s.width) };
        }),
      'Resize Lasso selection'
    );
    clearLasso();
  };

  const duplicateLasso = () => {
    if (!lassoPageId || lassoStrokeIds.length === 0) return;
    const idSet = new Set(lassoStrokeIds);
    mutatePageStrokes(
      lassoPageId,
      (prev) => {
        const copies = prev
          .filter((s) => idSet.has(s.id))
          .map((s) => {
            const pts = s.points.map((p) => ({ ...p, x: p.x + 24, y: p.y + 24 }));
            return { ...s, id: createId('str'), points: pts, bbox: computeBBox(pts, s.width) };
          });
        return [...prev, ...copies];
      },
      'Duplicate Lasso selection'
    );
    clearLasso();
  };

  const deleteLasso = () => {
    if (!lassoPageId || lassoStrokeIds.length === 0) return;
    const idSet = new Set(lassoStrokeIds);
    mutatePageStrokes(
      lassoPageId,
      (prev) => prev.filter((s) => !idSet.has(s.id)),
      'Delete Lasso selection'
    );
    clearLasso();
  };

  /* ============================================================================
     Audio Recording & Playback Controls (FR-AUD-01..04)
     ============================================================================ */
  // Bumped whenever an audio load still in flight must not touch the player any more: a newer
  // load, a recording that was switched, deleted or started, or the editor unmounting.
  const audioLoadSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  // Layout effect: Preact defers useEffect cleanups until after the next paint.
  useLayoutEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      audioLoadSeqRef.current += 1;
    };
  }, []);

  /** Stops playback for good (not a pause): the next Play loads the selected recording afresh. */
  const unloadPlayback = () => {
    audioLoadSeqRef.current += 1;
    const el = audioElRef.current;
    if (el) {
      delete el.dataset.sessionId;
      el.pause();
      el.src = '';
    }
    if (audioObjectUrlRef.current) {
      URL.revokeObjectURL(audioObjectUrlRef.current);
      audioObjectUrlRef.current = null;
    }
    setIsPlaying(false);
    setPlaybackTimeMs(0);
  };

  // A start (mic permission prompt) or stop (final flush) takes a while. A second tap meanwhile
  // must not run it again: that would open a second recorder nothing can stop any more.
  const recordingBusyRef = useRef(false);

  const toggleRecording = async () => {
    if (recordingBusyRef.current) return;
    recordingBusyRef.current = true;
    let startedSessionId: string | null = null;
    try {
      startedSessionId = await onToggleRecording(note.id);
    } finally {
      recordingBusyRef.current = false;
    }
    if (startedSessionId) {
      // The bar swaps its playback controls for recording ones: audio left running could not be
      // stopped, would be picked up by the mic, and would replay (ghost) the ink being written.
      unloadPlayback();
      setPlaybackSessionId(startedSessionId);
      setAudioBarOpen(true);
    }
  };

  const stopRecording = async () => {
    if (recordingBusyRef.current) return;
    recordingBusyRef.current = true;
    try {
      await onStopRecording();
    } catch (err) {
      // The recorder keeps its state, so Stop can be tapped again
      onToast(`Could not finish the recording: ${(err as Error)?.message || 'storage error'}. Tap Stop again.`);
    } finally {
      recordingBusyRef.current = false;
      setDimCurtain(false);
    }
  };

  const handleRenameAudioSession = (sessionId: string, nextName: string) => {
    const clean = nextName.trim();
    if (!clean) return;
    onUpdateNote({
      ...noteRef.current,
      updatedAt: Date.now(),
      audioSessions: noteRef.current.audioSessions.map((s) =>
        s.id === sessionId ? { ...s, name: clean } : s
      ),
    });
    setRenamingSessionId(null);
  };

  const handleDeleteAudioSession = async (sessionId: string) => {
    const target = noteRef.current.audioSessions.find((s) => s.id === sessionId);
    if (!target) return;
    unloadPlayback();
    const remaining = noteRef.current.audioSessions.filter((s) => s.id !== sessionId);
    onUpdateNote({
      ...noteRef.current,
      updatedAt: Date.now(),
      audioSessions: remaining,
    });
    setPlaybackSessionId(remaining[0]?.id ?? null);
    if (remaining.length === 0) setAudioBarOpen(false);
    onToast(`Deleted audio "${target.name}"`);
    // Conflict copies made by a .quire import point at the same audio file, so it may only go
    // with its last user. If that cannot be established it stays: blob GC reclaims orphans.
    try {
      const noteId = noteRef.current.id;
      const others = await quireStorage.loadNoteSummaries();
      const stillUsed = others.some(
        (n) => n.id !== noteId && n.audioSessions?.some((s) => s.blobKey === target.blobKey)
      );
      if (!stillUsed) await quireStorage.deleteBlob(target.blobKey);
    } catch {
      // The recording is already gone from the note; only its storage is still held.
    }
  };

  const handleDownloadAudioSession = async (sessionId: string) => {
    const target = noteRef.current.audioSessions.find((s) => s.id === sessionId);
    if (!target) return;
    try {
      const bytes = await quireStorage.loadBlob(target.blobKey);
      if (!bytes) {
        onToast('Audio recording data not found.');
        return;
      }
      const { shareOrDownloadFile } = await import('../engine/exportEngine');
      const ext = target.mimeType.includes('mp4') ? 'm4a' : 'webm';
      const safe = target.name.replace(/[^a-z0-9\-_ ]/gi, '_').slice(0, 48) || 'recording';
      await shareOrDownloadFile(bytes, `${safe}.${ext}`, target.mimeType, false);
      onToast(`Exported "${target.name}.${ext}"`);
    } catch (err) {
      onToast(`Could not export audio: ${(err as Error)?.message || 'storage error'}`);
    }
  };

  const ensurePlaybackAudioLoaded = async (sessionId: string): Promise<HTMLAudioElement | null> => {
    const session = noteRef.current.audioSessions.find((s) => s.id === sessionId);
    if (!session) return null;
    if (!audioElRef.current) {
      const created = new Audio();
      created.onended = () => setIsPlaying(false);
      // iPadOS pauses media by itself (screen lock, app switch, calls, unplugged headphones) and
      // may resume it afterwards: follow the element, or the replay stays stuck over the page.
      created.onpause = () => setIsPlaying(false);
      created.onplay = () => setIsPlaying(true);
      created.onerror = () => {
        if (!created.dataset.sessionId) return;
        delete created.dataset.sessionId; // Reload from storage on the next attempt
        setIsPlaying(false);
      };
      audioElRef.current = created;
    }
    const el = audioElRef.current;
    const seq = ++audioLoadSeqRef.current;
    if (el.dataset.sessionId !== sessionId) {
      el.pause();
      let bytes: Uint8Array | null = null;
      let failure = 'Audio recording data not found.';
      try {
        bytes = await quireStorage.loadBlob(session.blobKey);
      } catch (err) {
        failure = `Could not load audio: ${(err as Error)?.message || 'storage error'}`;
      }
      if (seq !== audioLoadSeqRef.current) return null;
      if (!bytes || bytes.byteLength === 0) {
        onToast(failure);
        return null;
      }
      if (audioObjectUrlRef.current) {
        URL.revokeObjectURL(audioObjectUrlRef.current);
      }
      // No intermediate copy: an hour-long recording is tens of MB.
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: session.mimeType }));
      audioObjectUrlRef.current = url;
      el.src = url;
      el.dataset.sessionId = sessionId;
    }
    el.playbackRate = playbackRate;
    (el as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
    return el;
  };

  const startPlayback = async (el: HTMLAudioElement) => {
    try {
      await el.play();
      setIsPlaying(!el.paused);
    } catch (err) {
      const reason = (err as Error).name;
      // Paused or given a new source before it started: whoever did that owns the state now.
      if (reason === 'AbortError') return;
      setIsPlaying(false);
      onToast(
        reason === 'NotAllowedError'
          ? 'Audio is ready. Tap play to start it.'
          : 'This recording could not be played.'
      );
    }
  };

  const jumpAudioToStroke = async (sessionId: string, startAudioMs: number) => {
    // While recording, the bar has no control that could stop the playback again.
    if (isRecordingThisNote) return;
    // Ink outlives a deleted recording; selecting that one would leave Play without a target.
    if (!noteRef.current.audioSessions.some((s) => s.id === sessionId)) return;
    setPlaybackSessionId(sessionId);
    setAudioBarOpen(true);
    const el = await ensurePlaybackAudioLoaded(sessionId);
    if (!el) return;
    const targetSec = Math.max(0, (startAudioMs - settings.audioPreRollMs) / 1000);
    el.currentTime = targetSec;
    setPlaybackTimeMs(targetSec * 1000);
    await startPlayback(el);
  };

  const togglePlayback = async () => {
    // The recording the bar shows: the stored id may be unset or no longer exist
    const sid = activeSession?.id;
    if (!sid) return;
    if (sid !== playbackSessionId) setPlaybackSessionId(sid);
    const el = await ensurePlaybackAudioLoaded(sid);
    if (!el) return;
    if (isPlaying) {
      el.pause();
      setIsPlaying(false);
    } else {
      await startPlayback(el);
    }
  };

  const skipAudio = (deltaSec: number) => {
    const el = audioElRef.current;
    if (!el) return;
    el.currentTime = Math.max(0, Math.min(el.duration || 0, el.currentTime + deltaSec));
    setPlaybackTimeMs(el.currentTime * 1000);
  };

  /* ============================================================================
     Image Insertion & Cropping (FR-PDF-03)
     ============================================================================ */
  const handleInsertImageFile = async (file: File, targetPageId?: string, xPt = 80, yPt = 100) => {
    const page = note.pages.find((p) => p.pageId === targetPageId) ?? note.pages[activePageIndex];
    if (!page) return;
    const blobKey = `img_${createId('blob')}`;
    try {
      await quireStorage.saveBlob(blobKey, file);
    } catch (err) {
      onToast(`Could not insert image: ${(err as Error)?.message || 'storage error'}`);
      return;
    }
    if (unmountedRef.current) {
      // `noteRef` stopped following the note when this editor closed. Saving that snapshot would
      // overwrite anything written since, e.g. ink added after opening the note again.
      onToast('Image not inserted: the note was closed before it was saved.');
      void quireStorage.deleteBlob(blobKey).catch(() => {});
      return;
    }
    const newImg: ImageItem = {
      id: createId('img'),
      pageId: page.pageId,
      blobKey,
      x: xPt,
      y: yPt,
      width: 240,
      height: 180,
      rotation: 0,
      crop: { x: 0, y: 0, w: 1, h: 1 },
    };
    const prev = noteRef.current.imagesByPage[page.pageId] ?? [];
    onUpdateNote(
      {
        ...noteRef.current,
        updatedAt: Date.now(),
        imagesByPage: { ...noteRef.current.imagesByPage, [page.pageId]: [...prev, newImg] },
      },
      [page.pageId]
    );
    setSelectedImageId(newImg.id);
    onToast('Inserted image onto page');
  };

  const addTag = (e: Event) => {
    e.preventDefault();
    const clean = tagDraft.trim().replace(/^#/, '');
    if (!clean || note.tags.includes(clean)) {
      setTagDraft('');
      setTagInputOpen(false);
      return;
    }
    onUpdateNote({ ...note, updatedAt: Date.now(), tags: [...note.tags, clean] });
    setTagDraft('');
    setTagInputOpen(false);
  };

  const activeSession = note.audioSessions.find((s) => s.id === playbackSessionId) ?? note.audioSessions[0];
  const activePage = note.pages[activePageIndex] ?? note.pages[0];
  const activePagePaperTheme: PaperTheme = activePage ? getEffectivePaperTheme(activePage) : 'light';

  const canZoomOut = !fitWidthMode && zoom > computeFitWidthZoom() * 1.01;

  // Size previews use the thickness this note's pen ink really renders at (pressure-dependent),
  // falling back to the last note measured this session.
  const getPenWidthFactor = () => {
    const current = noteRef.current;
    const page = current.pages[activePageIndexRef.current] ?? current.pages[0];
    let factor = page ? estimatePenWidthFactor(current.strokesByPage[page.pageId] ?? []) : null;
    for (let i = 0; factor === null && i < current.pages.length; i++) {
      factor = estimatePenWidthFactor(current.strokesByPage[current.pages[i].pageId] ?? []);
    }
    if (factor !== null) lastPenWidthFactor = factor;
    return lastPenWidthFactor ?? DEFAULT_PEN_WIDTH_FACTOR;
  };

  const handleSelectPreset = (preset: ToolPreset, skipSettingsUpdate = false) => {
    clearLasso();
    setTool(preset.tool);
    if (!skipSettingsUpdate && settingsRef.current.activePresetId !== preset.id) {
      onUpdateSettings({
        ...settingsRef.current,
        activePresetId: preset.id,
      });
    }
  };

  const handleSelectUtilityTool = (nextTool: 'eraser' | 'lasso' | 'text' | 'pan') => {
    if (nextTool !== 'lasso') {
      clearLasso();
    }
    setTool(nextTool);
  };

  /** Pages mounted with canvases on either side of the active one. */
  const PAGE_WINDOW = 2;

  // PageSlot and FloatingToolbar are memo()'d: hand them callbacks that never change identity and
  // read this render's handlers through a ref, or every tick, keystroke and scrolled-past page
  // would re-render all 300 slots.
  const handlers = {
    onUpdateNote,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleInsertImageFile,
    handleSelectPreset,
    handleSelectUtilityTool,
    getPenWidthFactor,
    performUndo,
    performRedo,
  };
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const stable = useMemo(() => {
    const updatePageTextBoxes = (pid: string, edit: (prev: TextBoxItem[]) => TextBoxItem[]) => {
      const cur = noteRef.current;
      handlersRef.current.onUpdateNote(
        {
          ...cur,
          updatedAt: Date.now(),
          textBoxesByPage: {
            ...cur.textBoxesByPage,
            [pid]: edit(cur.textBoxesByPage[pid] ?? []),
          },
        },
        [pid]
      );
    };
    const updatePageImages = (pid: string, edit: (prev: ImageItem[]) => ImageItem[]) => {
      const cur = noteRef.current;
      handlersRef.current.onUpdateNote(
        {
          ...cur,
          updatedAt: Date.now(),
          imagesByPage: { ...cur.imagesByPage, [pid]: edit(cur.imagesByPage[pid] ?? []) },
        },
        [pid]
      );
    };
    return {
      pointerDown: (e: PointerEvent, page: PageDescriptor, el: HTMLDivElement) =>
        handlersRef.current.handlePointerDown(e, page, el),
      pointerMove: (e: PointerEvent, page: PageDescriptor, el: HTMLDivElement) =>
        handlersRef.current.handlePointerMove(e, page, el),
      pointerUp: (e: PointerEvent, page: PageDescriptor, el: HTMLDivElement, cancelled?: boolean) =>
        handlersRef.current.handlePointerUp(e, page, el, cancelled),
      updateTextBox: (pid: string, box: TextBoxItem) =>
        updatePageTextBoxes(pid, (prev) => prev.map((b) => (b.id === box.id ? box : b))),
      deleteTextBox: (pid: string, id: string) => {
        updatePageTextBoxes(pid, (prev) => prev.filter((b) => b.id !== id));
        setSelectedTextBoxId(null);
      },
      updateImage: (pid: string, img: ImageItem) =>
        updatePageImages(pid, (prev) => prev.map((i) => (i.id === img.id ? img : i))),
      deleteImage: (pid: string, id: string) => {
        updatePageImages(pid, (prev) => prev.filter((i) => i.id !== id));
        setSelectedImageId(null);
      },
      jumpToPdfPage: (pdfPageNum: number) => {
        const targetIdx = noteRef.current.pages.findIndex(
          (p) => p.source.kind === 'pdf' && p.source.pdfPageNumber === pdfPageNum
        );
        if (targetIdx >= 0) {
          const slot = scrollerRef.current?.querySelector<HTMLElement>(
            `[data-page-index="${targetIdx}"]`
          );
          slot?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      },
      dropFile: (file: File, pid: string, xPt: number, yPt: number) => {
        if (file.type.startsWith('image/')) {
          void handlersRef.current.handleInsertImageFile(file, pid, xPt, yPt);
        }
      },
      getPenWidthFactor: () => handlersRef.current.getPenWidthFactor(),
      selectPreset: (preset: ToolPreset, skipSettingsUpdate?: boolean) =>
        handlersRef.current.handleSelectPreset(preset, skipSettingsUpdate),
      selectUtilityTool: (next: 'eraser' | 'lasso' | 'text' | 'pan') =>
        handlersRef.current.handleSelectUtilityTool(next),
      undo: () => handlersRef.current.performUndo(),
      redo: () => handlersRef.current.performRedo(),
    };
  }, []);

  // Pages with no ink from the playing session keep a null replay session and are left alone.
  const replayTrackerRef = useRef<ReplayTimeTracker | null>(null);
  const replayTimes = (replayTrackerRef.current ??= new ReplayTimeTracker()).resolve(
    isPlaying
      ? note.pages
          .slice(Math.max(0, activePageIndex - PAGE_WINDOW), activePageIndex + PAGE_WINDOW + 1)
          .map((p) => p.pageId)
      : [],
    note.strokesByPage,
    isPlaying ? playbackSessionId : null,
    playbackTimeMs
  );

  // Pages outside the window use the tool only to decide whether a finger draws or scrolls, so
  // switching between ink tools (or the eraser's auto-return) need not touch all 300 of them.
  const { fingerDrawMode, nightCanvasMode } = settings;
  const offWindowTool: ToolKind =
    fingerDrawMode && tool !== 'pan' && tool !== 'text' ? 'pen' : 'pan';

  // Same vnodes, no diff: playback and recording ticks, title/tag typing, popovers and audio-bar
  // state re-render this component without changing anything a page shows.
  const { pages, strokesByPage, textBoxesByPage, imagesByPage } = note;
  const pageSlots = useMemo(
    () => (
      <>
        {pages.map((page, idx) => {
          const isVisible = Math.abs(idx - activePageIndex) <= PAGE_WINDOW;
          const textBoxes = textBoxesByPage[page.pageId] ?? EMPTY_TEXTBOXES;
          const images = imagesByPage[page.pageId] ?? EMPTY_IMAGES;
          const effectivePaperTheme = getEffectivePaperTheme(page);
          const invertPdf = shouldInvertPdfCanvas(page.source, resolvedTheme, nightCanvasMode);
          return (
            <PageSlot
              key={page.pageId}
              page={page}
              pageIndex={idx}
              zoom={zoom}
              isVisible={isVisible}
              effectivePaperTheme={effectivePaperTheme}
              invertPdf={invertPdf}
              activeTool={isVisible ? tool : offWindowTool}
              fingerDrawMode={fingerDrawMode}
              strokes={strokesByPage[page.pageId] ?? EMPTY_STROKES}
              textBoxes={textBoxes}
              images={images}
              hiddenStrokeIds={page.pageId === lassoPageId ? hiddenStrokeIds : EMPTY_HIDDEN_IDS}
              selectedTextBoxId={
                textBoxes.some((b) => b.id === selectedTextBoxId) ? selectedTextBoxId : null
              }
              selectedImageId={images.some((i) => i.id === selectedImageId) ? selectedImageId : null}
              replaySessionId={replayTimes[page.pageId] !== undefined ? playbackSessionId : null}
              replayTimeMs={replayTimes[page.pageId] ?? 0}
              onPointerDown={stable.pointerDown}
              onPointerMove={stable.pointerMove}
              onPointerUp={stable.pointerUp}
              onSelectTextBox={setSelectedTextBoxId}
              onUpdateTextBox={stable.updateTextBox}
              onDeleteTextBox={stable.deleteTextBox}
              onSelectImage={setSelectedImageId}
              onUpdateImage={stable.updateImage}
              onDeleteImage={stable.deleteImage}
              onJumpToPdfPage={stable.jumpToPdfPage}
              onDropFile={stable.dropFile}
            />
          );
        })}
      </>
    ),
    [
      pages,
      strokesByPage,
      textBoxesByPage,
      imagesByPage,
      zoom,
      activePageIndex,
      resolvedTheme,
      nightCanvasMode,
      getEffectivePaperTheme,
      tool,
      offWindowTool,
      fingerDrawMode,
      lassoPageId,
      hiddenStrokeIds,
      selectedTextBoxId,
      selectedImageId,
      playbackSessionId,
      replayTimes,
      stable,
    ]
  );

  return (
    <div ref={editorShellRef} class="editor-shell">
      {/* Top Editor Header */}
      <header class="editor-header">
        <div class="editor-header-left">
          <button
            id="btn-back-library"
            type="button"
            class="btn-icon"
            title="Back to Library"
            aria-label="Back to Library"
            onClick={onBackToLibrary}
          >
            <ChevronLeft size={20} />
          </button>
          <input
            id="input-note-title"
            class="note-title-input"
            type="text"
            aria-label="Note title"
            value={note.title}
            onInput={(e) =>
              onUpdateNote({
                ...note,
                updatedAt: Date.now(),
                title: (e.target as HTMLInputElement).value,
              })
            }
          />
          <button
            type="button"
            class={`btn-icon ${note.isFavorite ? 'active' : ''}`}
            title="Favorite note"
            aria-label="Toggle favorite"
            onClick={() => onUpdateNote({ ...note, isFavorite: !note.isFavorite })}
          >
            <Star size={16} fill={note.isFavorite ? 'currentColor' : 'none'} />
          </button>
          <button
            id="btn-toggle-tag"
            type="button"
            class="btn-icon"
            title="Add tag"
            aria-label="Add tag"
            onClick={() => setTagInputOpen((v) => !v)}
          >
            <Tag size={15} />
          </button>
          {tagInputOpen && (
            <form onSubmit={addTag} style={{ display: 'flex', gap: '4px' }}>
              <input
                id="input-add-tag"
                type="text"
                placeholder="#tag"
                value={tagDraft}
                onInput={(e) => setTagDraft((e.target as HTMLInputElement).value)}
                style={{
                  width: '92px',
                  padding: '3px 7px',
                  borderRadius: '6px',
                  border: '1px solid var(--border-strong)',
                  background: 'var(--surface-2)',
                  fontSize: '12px',
                }}
              />
            </form>
          )}
        </div>

        <div class="editor-header-right">
          {settings.recordInputTrace && (
            <span
              id="input-trace-rec-pill"
              class="hz-pill boosted"
              title="Dedicated Worker is recording raw touch, pen & gesture events (export in Settings → Diagnostics)"
            >
              <span class="rec-dot" style={{ width: '6px', height: '6px' }} />
              Trace REC
            </span>
          )}
          {settings.showTelemetryHud && (
            <span
              ref={hzPillRef}
              id="telemetry-hz-pill"
              class={`hz-pill ${telemetry.boostActive ? 'boosted' : ''}`}
              title={`Backend: ${telemetry.rendererBackend} | Prediction: ${settings.predictionLookaheadMs}ms`}
            >
              <span class="hz-dot" />
              {telemetry.offscreenCanvasActive
                ? telemetry.rendererBackend === 'webgl2'
                  ? '120Hz WebGL2'
                  : '120Hz Offscreen'
                : 'Canvas'}
              <span ref={hzLatencySpanRef} />
            </span>
          )}

          <button
            id="btn-audio-record"
            type="button"
            class={`btn-icon ${recordingState !== 'idle' ? 'active' : ''}`}
            title={recordingState === 'idle' ? 'Record Audio Sync' : 'Pause / Resume Recording'}
            aria-label="Record Audio"
            onClick={toggleRecording}
          >
            {recordingState === 'recording' ? <Mic size={17} color="#dc2626" /> : <MicOff size={17} />}
          </button>

          <button
            id="btn-open-page-manager"
            type="button"
            class="btn-icon"
            title="Page Manager & Per-Page Templates"
            aria-label="Open Page Manager"
            onClick={() => onOpenPageManager(activePageIndex)}
          >
            <Layers size={17} />
          </button>

          <button
            type="button"
            class="btn-icon"
            title="Insert Image"
            aria-label="Insert Image"
            onClick={() => imageInputRef.current?.click()}
          >
            <ImagePlus size={17} />
          </button>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = (e.target as HTMLInputElement).files?.[0];
              if (file) void handleInsertImageFile(file);
              (e.target as HTMLInputElement).value = '';
            }}
          />

          <button
            type="button"
            class="btn-icon"
            title={`Switch to ${note.scrollDirection === 'vertical' ? 'Horizontal' : 'Vertical'} Scroll`}
            aria-label="Toggle Scroll Direction"
            onClick={() =>
              onUpdateNote({
                ...note,
                scrollDirection: note.scrollDirection === 'vertical' ? 'horizontal' : 'vertical',
              })
            }
          >
            {note.scrollDirection === 'vertical' ? '↕' : '↔'}
          </button>

          <button
            id="btn-zoom-out"
            type="button"
            class="btn-icon"
            title={canZoomOut ? 'Zoom Out' : 'Zoom Out (already at Fit Width)'}
            aria-label="Zoom Out"
            disabled={!canZoomOut}
            onClick={() => {
              // Zooming out stops at Fit Width
              const fit = computeFitWidthZoom();
              const target = Number((zoom - 0.25).toFixed(2));
              if (target <= fit * 1.01) {
                if (zoom > fit) {
                  setFitWidthMode(true);
                  setZoom(fit);
                }
                return;
              }
              setFitWidthMode(false);
              setZoom(target);
            }}
          >
            <ZoomOut size={16} />
          </button>
          <span
            id="zoom-percent-label"
            style={{ fontSize: '11.5px', fontFamily: 'var(--font-mono)', minWidth: '38px', textAlign: 'center' }}
          >
            {Math.round(zoom * 100)}%
          </span>
          <button
            id="btn-zoom-in"
            type="button"
            class="btn-icon"
            title="Zoom In"
            aria-label="Zoom In"
            onClick={() => {
              setFitWidthMode(false);
              setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))));
            }}
          >
            <ZoomIn size={16} />
          </button>
          <button
            id="btn-zoom-fit-width"
            type="button"
            class={`btn-secondary ${fitWidthMode ? 'active' : ''}`}
            title="Zoom to fit page width (with side margins)"
            aria-label="Fit Width"
            aria-pressed={fitWidthMode}
            style={{
              padding: '4px 8px',
              fontSize: '11.5px',
              ...(fitWidthMode
                ? {
                    background: 'var(--accent)',
                    color: 'var(--accent-ink)',
                    borderColor: 'var(--accent)',
                  }
                : {}),
            }}
            onClick={toggleFitWidth}
          >
            Fit
          </button>

          <button
            id="btn-open-export"
            type="button"
            class="btn-secondary"
            style={{ padding: '6px 10px', fontSize: '12.5px' }}
            onClick={() => onOpenExport(activePageIndex)}
          >
            <Download size={14} /> Export
          </button>
        </div>
      </header>

      {/* Floating / Dockable Ink Toolbar (FR-INK-09) */}
      <FloatingToolbar
        settings={settings}
        effectiveTool={tool}
        activePreset={activePreset}
        activePagePaperTheme={activePagePaperTheme}
        zoom={zoom}
        getPenWidthFactor={stable.getPenWidthFactor}
        closePopoverSignal={closePopoverSignal}
        onSelectPreset={stable.selectPreset}
        onSelectUtilityTool={stable.selectUtilityTool}
        onUpdateSettings={onUpdateSettings}
        onUndo={stable.undo}
        onRedo={stable.redo}
      />

      {/* Lasso Contextual Actions */}
      {lassoStrokeIds.length > 0 && (
        <div class="lasso-actions" role="toolbar" aria-label="Lasso Selection Actions">
          <span style={{ fontWeight: 600 }}>{lassoStrokeIds.length} selected</span>
          <span class="toolbar-divider" />
          {settings.penColorPresets.slice(0, 4).map((hex) => {
            const displayHex = resolveStrokeColor(hex, activePagePaperTheme, 'pen');
            return (
              <button
                key={hex}
                type="button"
                class="color-swatch"
                style={{ background: displayHex, width: '16px', height: '16px' }}
                aria-label={`Recolor selection to ${displayHex}`}
                onClick={() => recolorLasso(hex)}
              />
            );
          })}
          <button type="button" class="btn-secondary" style={{ padding: '3px 7px', fontSize: '11.5px' }} onClick={() => scaleLasso(1.15)}>
            +Size
          </button>
          <button type="button" class="btn-secondary" style={{ padding: '3px 7px', fontSize: '11.5px' }} onClick={() => scaleLasso(0.85)}>
            -Size
          </button>
          <button type="button" class="btn-secondary" style={{ padding: '3px 7px', fontSize: '11.5px' }} onClick={duplicateLasso}>
            Duplicate
          </button>
          <button
            type="button"
            class="btn-secondary"
            style={{ padding: '3px 7px', fontSize: '11.5px', color: 'var(--danger)' }}
            onClick={deleteLasso}
          >
            Delete
          </button>
        </div>
      )}

      {/* Two-Plane 120 Hz Hybrid Stage */}
      <div ref={stageWrapperRef} class="stage-wrapper">
        {/* 120 Hz Dedicated OffscreenCanvas Wet Ink & Replay Plane */}
        <canvas ref={wetCanvasRef} class="wet-canvas-overlay" />

        {/* Native Compositor Scroll Stage (Vertical Continuous or Horizontal Snap) */}
        <div
          ref={scrollerRef}
          id="stage-scroller"
          class={`stage-scroller dir-${note.scrollDirection}`}
        >
          <div
            ref={pagesTrackRef}
            class={`stage-pages-track dir-${note.scrollDirection} ${
              !fitWidthMode && zoom > computeFitWidthZoom() * 1.03 ? 'is-zoomed-in' : ''
            }`}
          >
            {pageSlots}
          </div>
        </div>
      </div>

      {/* Audio Recording & Synced Playback Bar (FR-AUD-01..04) */}
      {(audioBarOpen || isRecordingThisNote) && (
        <div class="audio-bar" role="region" aria-label="Audio Recording and Synced Playback">
          {isRecordingThisNote ? (
            <>
              <span class="rec-dot" />
              <strong style={{ fontFamily: 'var(--font-mono)' }}>
                {formatDuration(recordingElapsedMs)}
              </strong>
              <button
                type="button"
                class="btn-secondary"
                style={{ padding: '4px 9px', fontSize: '12px' }}
                onClick={() => void toggleRecording()}
              >
                {recordingState === 'recording' ? 'Pause' : 'Resume'}
              </button>
              <button
                type="button"
                class="btn-icon"
                title="OLED Dim Curtain (saves battery while Wake Lock stays active)"
                aria-label="Dim screen while recording"
                onClick={() => setDimCurtain(true)}
              >
                <Moon size={15} />
              </button>
              <button
                id="btn-stop-recording"
                type="button"
                class="btn-primary"
                style={{ padding: '4px 10px', fontSize: '12px' }}
                onClick={() => void stopRecording()}
              >
                <Square size={12} /> Stop
              </button>
            </>
          ) : (
            activeSession && (
              <>
                {note.audioSessions.length > 1 && (
                  <select
                    aria-label="Select audio recording"
                    value={activeSession.id}
                    onChange={(e) => {
                      // The player still holds the previous recording
                      unloadPlayback();
                      setPlaybackSessionId((e.target as HTMLSelectElement).value);
                    }}
                    style={{
                      padding: '3px 6px',
                      borderRadius: '6px',
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--surface-2)',
                      fontSize: '11.5px',
                      maxWidth: '110px',
                    }}
                  >
                    {note.audioSessions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                )}
                {renamingSessionId === activeSession.id ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleRenameAudioSession(activeSession.id, sessionNameDraft);
                    }}
                    style={{ display: 'inline-flex', gap: '4px' }}
                  >
                    <input
                      type="text"
                      value={sessionNameDraft}
                      onInput={(e) => setSessionNameDraft((e.target as HTMLInputElement).value)}
                      onBlur={() => handleRenameAudioSession(activeSession.id, sessionNameDraft)}
                      style={{
                        width: '100px',
                        padding: '2px 6px',
                        borderRadius: '6px',
                        border: '1px solid var(--border-strong)',
                        background: 'var(--surface-1)',
                        fontSize: '11.5px',
                      }}
                    />
                  </form>
                ) : (
                  <button
                    type="button"
                    class="btn-secondary"
                    style={{ padding: '3px 7px', fontSize: '11px' }}
                    title="Rename audio recording"
                    onClick={() => {
                      setRenamingSessionId(activeSession.id);
                      setSessionNameDraft(activeSession.name);
                    }}
                  >
                    {activeSession.name}
                  </button>
                )}
                <button
                  type="button"
                  class="btn-icon"
                  aria-label={isPlaying ? 'Pause audio' : 'Play audio'}
                  onClick={togglePlayback}
                >
                  {isPlaying ? <Pause size={16} /> : <Play size={16} />}
                </button>
                <button
                  type="button"
                  class="btn-icon"
                  title="Skip back 15s"
                  aria-label="Skip back 15 seconds"
                  onClick={() => skipAudio(-15)}
                >
                  <RotateCcw size={15} />
                </button>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11.5px' }}>
                  {formatDuration(playbackTimeMs)} / {formatDuration(activeSession.durationMs)}
                </span>
                <input
                  class="audio-scrubber"
                  type="range"
                  aria-label="Audio timeline"
                  min={0}
                  max={Math.max(1000, activeSession.durationMs)}
                  value={playbackTimeMs}
                  onInput={(e) => {
                    const ms = parseFloat((e.target as HTMLInputElement).value);
                    setPlaybackTimeMs(ms);
                    if (audioElRef.current) audioElRef.current.currentTime = ms / 1000;
                  }}
                />
                <button
                  type="button"
                  class="btn-icon"
                  title="Skip forward 15s"
                  aria-label="Skip forward 15 seconds"
                  onClick={() => skipAudio(15)}
                >
                  <RotateCw size={15} />
                </button>
                <select
                  aria-label="Playback speed"
                  value={playbackRate}
                  onChange={(e) => {
                    const r = parseFloat((e.target as HTMLSelectElement).value);
                    setPlaybackRate(r);
                    if (audioElRef.current) {
                      audioElRef.current.playbackRate = r;
                      (audioElRef.current as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
                    }
                  }}
                  style={{
                    padding: '3px 6px',
                    borderRadius: '6px',
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--surface-2)',
                    fontSize: '12px',
                  }}
                >
                  {[0.5, 1.0, 1.25, 1.5, 2.0].map((r) => (
                    <option key={r} value={r}>
                      {r}x
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  class="btn-icon"
                  title="Download audio file"
                  aria-label="Download audio"
                  onClick={() => void handleDownloadAudioSession(activeSession.id)}
                >
                  <Download size={14} />
                </button>
                <button
                  type="button"
                  class="btn-icon"
                  style={{ color: 'var(--danger)' }}
                  title="Delete audio recording"
                  aria-label="Delete audio recording"
                  onClick={() => void handleDeleteAudioSession(activeSession.id)}
                >
                  ×
                </button>
              </>
            )
          )}
        </div>
      )}

      {/* OLED Battery-Saver Dim Curtain while Wake Lock Recording is Active */}
      {dimCurtain && isRecordingThisNote && (
        <div
          class="oled-dim-curtain"
          onPointerDown={() => setDimCurtain(false)}
          role="button"
          tabIndex={0}
        >
          {recordingState === 'recording' && <span class="rec-dot" />}
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: '26px' }}>
            {formatDuration(recordingElapsedMs)}
          </div>
          <div style={{ fontSize: '13px', opacity: 0.72 }}>
            {/* The curtain covers the toast that announces an interruption */}
            {recordingState === 'recording'
              ? 'Recording audio safely (10s OPFS flush). Tap or touch Pencil anywhere to wake.'
              : 'Recording is PAUSED. Tap anywhere to wake, then tap Resume.'}
          </div>
        </div>
      )}
    </div>
  );
}
