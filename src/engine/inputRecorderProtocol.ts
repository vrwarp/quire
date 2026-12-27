/**
 * Zero-Copy Binary Protocol for Dedicated 120 Hz Input Telemetry Recorder Worker.
 *
 * Each recorded event occupies `RECORD_STRIDE` (16) IEEE-754 Float64 slots (128 bytes)
 * inside a pre-allocated Transferable `Float64Array` chunk (`CHUNK_CAPACITY = 512` records,
 * 64 KB per buffer). Writing an event on the main thread does zero heap allocations,
 * zero string creation, and zero structured-clone serialization.
 */

export const RECORD_STRIDE = 16;
export const CHUNK_CAPACITY = 512;
export const MAX_RETAINED_RECORDS = 1_500_000; // >1 hour of continuous 240 Hz pen + touch input

export const OPFS_TRACE_FILENAME = 'quire-input-trace.bin';

export const InputEventKind = {
  POINTER_DOWN: 1,
  POINTER_MOVE: 2,
  POINTER_UP: 3,
  POINTER_CANCEL: 4,
  POINTER_ENTER: 5,
  POINTER_LEAVE: 6,
  TOUCH_START: 7,
  TOUCH_MOVE: 8,
  TOUCH_END: 9,
  TOUCH_CANCEL: 10,
  GESTURE_START: 11,
  GESTURE_CHANGE: 12,
  GESTURE_END: 13,
  DECISION: 14,
} as const;

export type InputEventKindCode = (typeof InputEventKind)[keyof typeof InputEventKind];

export const INPUT_EVENT_KIND_NAMES: Record<number, string> = {
  [InputEventKind.POINTER_DOWN]: 'pointerdown',
  [InputEventKind.POINTER_MOVE]: 'pointermove',
  [InputEventKind.POINTER_UP]: 'pointerup',
  [InputEventKind.POINTER_CANCEL]: 'pointercancel',
  [InputEventKind.POINTER_ENTER]: 'pointerenter',
  [InputEventKind.POINTER_LEAVE]: 'pointerleave',
  [InputEventKind.TOUCH_START]: 'touchstart',
  [InputEventKind.TOUCH_MOVE]: 'touchmove',
  [InputEventKind.TOUCH_END]: 'touchend',
  [InputEventKind.TOUCH_CANCEL]: 'touchcancel',
  [InputEventKind.GESTURE_START]: 'gesturestart',
  [InputEventKind.GESTURE_CHANGE]: 'gesturechange',
  [InputEventKind.GESTURE_END]: 'gestureend',
  [InputEventKind.DECISION]: 'decision',
};

export const InputTypeCode = {
  UNKNOWN: 0,
  PEN: 1,
  TOUCH: 2,
  MOUSE: 3,
  STYLUS_TOUCH: 4,
} as const;

export type InputTypeCodeValue = (typeof InputTypeCode)[keyof typeof InputTypeCode];

export const INPUT_TYPE_NAMES: Record<number, string> = {
  [InputTypeCode.UNKNOWN]: 'unknown',
  [InputTypeCode.PEN]: 'pen',
  [InputTypeCode.TOUCH]: 'touch',
  [InputTypeCode.MOUSE]: 'mouse',
  [InputTypeCode.STYLUS_TOUCH]: 'stylus',
};

export const InputFlagBits = {
  IS_PRIMARY: 1 << 0,
  IS_COALESCED: 1 << 1,
  PEN_ACTIVE: 1 << 2,
  PEN_HOVER: 1 << 3,
  IN_COOLDOWN: 1 << 4,
  PINCH_ACTIVE: 1 << 5,
  FINGER_DRAW_MODE: 1 << 6,
  DEFAULT_PREVENTED: 1 << 7,
  /** Legacy: the thumb eraser pill was removed. Kept so older traces still decode. */
  THUMB_ERASER_HELD: 1 << 8,
} as const;

export const ArbitrationDecision = {
  NONE: 0,
  ACCEPTED_PEN: 1,
  PREEMPTED_TOUCH_FOR_PEN: 2,
  REJECTED_PALM_GUARD: 3,
  REJECTED_CONTACT_SIZE: 4,
  REJECTED_FINGER_DRAW_OFF: 5,
  REJECTED_PINCH_ACTIVE: 6,
  PINCH_STARTED: 7,
  PINCH_SUPPRESSED_PALM: 8,
  PINCH_SUPPRESSED_STYLUS: 9,
  GESTURE_SUPPRESSED: 10,
  DOUBLE_TAP_ZOOM: 11,
  UNDO_2F: 12,
  REDO_3F: 13,
  SCRIBBLE_PREVENTED: 14,
  TOUCH_STROKE_CANCELLED: 15,
  // 16-18 are legacy (thumb eraser pill, removed): no longer recorded, kept so older traces
  // still decode. Do not reuse these codes.
  THUMB_ERASER_DOWN: 16,
  THUMB_ERASER_UP: 17,
  THUMB_ERASER_CANCEL: 18,
  /** A two-finger drag (already `PINCH_STARTED`, scrolling) crossed the slop and began zooming. */
  PINCH_ZOOM_BEGAN: 19,
  // 20-25 time what follows an Undo/Redo tap and any freeze, to tell slow app code from slow
  // painting and from touches that were delivered late.
  /** The undo/redo handler returned (the re-render may still be pending). */
  HISTORY_APPLIED: 20,
  /** First animation frame after it: the re-render is done, style and paint come next. */
  HISTORY_FRAME: 21,
  /** First task after that frame was painted. */
  HISTORY_PAINTED: 22,
  /** The main thread did not run between `ets` and `t`; `x` is that time in ms. */
  MAIN_THREAD_STALL: 23,
  /** Live ink was painted late: `x` is ms from sending it to the ink worker, `y` the paint alone. */
  INK_LATE: 24,
  /** A frame was dropped while the pen was down: `x` is the ms between two animation frames. */
  FRAME_LATE: 25,
} as const;

export type ArbitrationDecisionCode =
  (typeof ArbitrationDecision)[keyof typeof ArbitrationDecision];

export const DECISION_NAMES: Record<number, string> = {
  [ArbitrationDecision.NONE]: 'none',
  [ArbitrationDecision.ACCEPTED_PEN]: 'accepted-pen',
  [ArbitrationDecision.PREEMPTED_TOUCH_FOR_PEN]: 'preempted-touch-for-pen',
  [ArbitrationDecision.REJECTED_PALM_GUARD]: 'rejected-palm-guard',
  [ArbitrationDecision.REJECTED_CONTACT_SIZE]: 'rejected-contact-size',
  [ArbitrationDecision.REJECTED_FINGER_DRAW_OFF]: 'rejected-finger-draw-off',
  [ArbitrationDecision.REJECTED_PINCH_ACTIVE]: 'rejected-pinch-active',
  [ArbitrationDecision.PINCH_STARTED]: 'pinch-started',
  [ArbitrationDecision.PINCH_SUPPRESSED_PALM]: 'pinch-suppressed-palm',
  [ArbitrationDecision.PINCH_SUPPRESSED_STYLUS]: 'pinch-suppressed-stylus',
  [ArbitrationDecision.GESTURE_SUPPRESSED]: 'gesture-suppressed',
  [ArbitrationDecision.DOUBLE_TAP_ZOOM]: 'double-tap-zoom',
  [ArbitrationDecision.UNDO_2F]: 'undo-2f',
  [ArbitrationDecision.REDO_3F]: 'redo-3f',
  [ArbitrationDecision.SCRIBBLE_PREVENTED]: 'scribble-prevented',
  [ArbitrationDecision.TOUCH_STROKE_CANCELLED]: 'touch-stroke-cancelled',
  [ArbitrationDecision.THUMB_ERASER_DOWN]: 'thumb-eraser-down',
  [ArbitrationDecision.THUMB_ERASER_UP]: 'thumb-eraser-up',
  [ArbitrationDecision.THUMB_ERASER_CANCEL]: 'thumb-eraser-cancel',
  [ArbitrationDecision.PINCH_ZOOM_BEGAN]: 'pinch-zoom-began',
  [ArbitrationDecision.HISTORY_APPLIED]: 'history-applied',
  [ArbitrationDecision.HISTORY_FRAME]: 'history-frame',
  [ArbitrationDecision.HISTORY_PAINTED]: 'history-painted',
  [ArbitrationDecision.MAIN_THREAD_STALL]: 'main-thread-stall',
  [ArbitrationDecision.INK_LATE]: 'ink-late',
  [ArbitrationDecision.FRAME_LATE]: 'frame-late',
};

export interface InputRecorderStats {
  backend: 'opfs' | 'memory-compressed';
  totalRecorded: number;
  retainedRecords: number;
  droppedRecords: number;
  retainedBytes: number;
  decisionCounts: Record<string, number>;
}

export interface InputTraceMeta {
  exportedAt: string;
  userAgent: string;
  platform: string;
  dpr: number;
  viewportW: number;
  viewportH: number;
  standalone: boolean;
  fingerDrawMode?: boolean;
  noteId?: string;
}

export interface DecodedInputRecord {
  t: number;
  ets: number;
  kind: string;
  id: number;
  type: string;
  x: number;
  y: number;
  p: number;
  w: number;
  h: number;
  alt: number;
  az: number;
  btn: number;
  n: number;
  flags: number;
  decision?: string;
}

export type InputRecorderToWorkerMessage =
  | { type: 'chunk'; buffer: ArrayBuffer; count: number }
  | { type: 'persist' }
  | { type: 'clear' }
  | { type: 'stats'; reqId: number }
  | { type: 'export'; reqId: number; compress: boolean; meta: InputTraceMeta };

export type InputRecorderFromWorkerMessage =
  | { type: 'recycle'; buffer: ArrayBuffer }
  | { type: 'stats'; reqId: number; stats: InputRecorderStats }
  | {
      type: 'export-result';
      reqId: number;
      /** Consecutive pieces of the file, transferred without joining them */
      buffers: ArrayBuffer[];
      compressed: boolean;
      recordCount: number;
    }
  | { type: 'export-error'; reqId: number; message: string };

export function encodePointerType(pointerType: string | undefined): InputTypeCodeValue {
  if (pointerType === 'pen') return InputTypeCode.PEN;
  if (pointerType === 'touch') return InputTypeCode.TOUCH;
  if (pointerType === 'mouse') return InputTypeCode.MOUSE;
  return InputTypeCode.UNKNOWN;
}

export function decodeRecordAt(arr: Float64Array, recordIndex: number): DecodedInputRecord {
  const o = recordIndex * RECORD_STRIDE;
  const decisionCode = arr[o + 15];
  const rec: DecodedInputRecord = {
    t: Math.round(arr[o] * 1000) / 1000,
    ets: Math.round(arr[o + 1] * 1000) / 1000,
    kind: INPUT_EVENT_KIND_NAMES[arr[o + 2]] ?? `kind_${arr[o + 2]}`,
    id: arr[o + 3],
    type: INPUT_TYPE_NAMES[arr[o + 4]] ?? 'unknown',
    x: Math.round(arr[o + 5] * 100) / 100,
    y: Math.round(arr[o + 6] * 100) / 100,
    p: Math.round(arr[o + 7] * 10000) / 10000,
    w: Math.round(arr[o + 8] * 100) / 100,
    h: Math.round(arr[o + 9] * 100) / 100,
    alt: Math.round(arr[o + 10] * 10000) / 10000,
    az: Math.round(arr[o + 11] * 10000) / 10000,
    btn: arr[o + 12],
    n: arr[o + 13],
    flags: arr[o + 14],
  };
  if (decisionCode !== ArbitrationDecision.NONE) {
    rec.decision = DECISION_NAMES[decisionCode] ?? `decision_${decisionCode}`;
  }
  return rec;
}
