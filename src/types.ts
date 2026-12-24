export type PaperTemplate = 'blank' | 'lined' | 'grid' | 'dotted';
export type PaperTheme = 'light' | 'cream' | 'dark';
export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
export type NightCanvasMode = 'off' | 'paper' | 'paper-and-pdf';
export type ScrollDirection = 'vertical' | 'horizontal';
export type ToolbarDock = 'top' | 'left' | 'right';
export type ToolKind = 'pen' | 'highlighter' | 'eraser' | 'lasso' | 'text' | 'pan';
export type EraserMode = 'stroke' | 'partial';
export type EraserSizePreset = 'small' | 'medium' | 'large';
export type ShapeKind = 'freehand' | 'line' | 'arrow' | 'rectangle' | 'ellipse' | 'triangle';

export interface ToolPreset {
  id: string;
  tool: 'pen' | 'highlighter';
  color: string;
  width: number;
}

export interface StrokePoint {
  x: number;
  y: number;
  pressure: number;
  altitude: number;
  azimuth: number;
  dtMs: number;
}

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface VectorStroke {
  id: string;
  pageId: string;
  tool: 'pen' | 'highlighter';
  color: string;
  width: number;
  points: StrokePoint[];
  bbox: BBox;
  shapeKind?: ShapeKind;
  audioSessionId?: string;
  startAudioMs?: number;
  endAudioMs?: number;
}

export interface TextBoxItem {
  id: string;
  pageId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  plainText: string;
  fontFamily: 'sans' | 'serif' | 'mono';
  fontSize: number;
  color: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  listMode: 'none' | 'bullet' | 'numbered';
  audioSessionId?: string;
  startAudioMs?: number;
}

export interface ImageCrop {
  x: number; // 0..1 normalized
  y: number; // 0..1 normalized
  w: number; // 0..1 normalized
  h: number; // 0..1 normalized
}

export interface ImageItem {
  id: string;
  pageId: string;
  blobKey: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  crop: ImageCrop;
}

export type PageSource =
  | { kind: 'template'; template: PaperTemplate; theme: PaperTheme }
  | { kind: 'pdf'; blobKey: string; pdfPageNumber: number; rotation: 0 | 90 | 180 | 270; fileName: string };

export interface PageDescriptor {
  pageId: string;
  orderKey: string;
  widthPt: number;
  heightPt: number;
  source: PageSource;
}

export interface PagePayload {
  pageId: string;
  strokes: VectorStroke[];
  textBoxes: TextBoxItem[];
  images: ImageItem[];
}

export interface AudioSegment {
  startMs: number;
  endMs: number;
}

export interface AudioSession {
  id: string;
  name: string;
  createdAt: number;
  durationMs: number;
  mimeType: string;
  blobKey: string;
  segments: AudioSegment[];
}

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  color: string;
  createdAt: number;
  deletedAt?: number | null;
}

export interface HLC {
  ts: number;
  counter: number;
  deviceId: string;
}

export interface NoteSummary {
  id: string;
  title: string;
  folderId: string | null;
  tags: string[];
  isFavorite: boolean;
  scrollDirection: ScrollDirection;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
  pages: PageDescriptor[];
  audioSessions: AudioSession[];
  hlc: HLC;
}

export interface NoteDocument extends NoteSummary {
  strokesByPage: Record<string, VectorStroke[]>;
  textBoxesByPage: Record<string, TextBoxItem[]>;
  imagesByPage: Record<string, ImageItem[]>;
}

/** Google Drive backup preferences (Firebase-hosted build only). */
export interface DriveBackupConfig {
  /** Back up automatically after edits while connected. */
  autoBackup: boolean;
  lastBackupAt: number | null;
  /** Display cache of the connected Google account; the session itself is an HttpOnly cookie. */
  accountEmail: string | null;
}

export interface LocalBackupConfig {
  lastBackupAt: number | null;
  reminderIntervalDays: number; // 0 = off, 7 = weekly, 30 = monthly
  localFolderName: string | null;
  autoBackupLocalFolder: boolean;
  drive: DriveBackupConfig;
}

/** How long fingers may stay down and still count as a 2/3-finger tap (Undo / Redo). */
export type TapGestureTiming = 'short' | 'medium' | 'long' | 'longest';

export interface AppSettings {
  hasCompletedOnboarding: boolean;
  defaultTemplate: PaperTemplate;
  defaultPaperTheme: PaperTheme;
  defaultScrollDirection: ScrollDirection;
  themeMode: ThemeMode;
  nightCanvasMode: NightCanvasMode;
  toolbarDock: ToolbarDock;
  fingerDrawMode: boolean;
  eraserMode: EraserMode;
  eraserSize: EraserSizePreset;
  eraserAutoReturn: boolean;
  tapGestureTiming: TapGestureTiming;
  predictionLookaheadMs: number;
  audioPreRollMs: number;
  showTelemetryHud: boolean;
  recordInputTrace: boolean;
  lastOpenedNoteId: string | null;
  penColorPresets: string[];
  highlighterColorPresets: string[];
  toolPresets: ToolPreset[];
  activePresetId: string;
  backup: LocalBackupConfig;
}

export interface StorageHealth {
  backend: 'sqlite-opfs' | 'indexeddb-fallback';
  privateModeWarning: boolean;
  persisted: boolean;
  usageBytes: number;
  quotaBytes: number;
  noteCount: number;
  blobCount: number;
  migratedFromV1: boolean;
}

export interface DiagnosticEntry {
  ts: number;
  level: 'info' | 'warn' | 'error';
  source: string;
  message: string;
  detail?: string;
}

export interface UndoCommand {
  description: string;
  undo: () => void;
  redo: () => void;
}

export interface TelemetrySnapshot {
  boostActive: boolean;
  offscreenCanvasActive: boolean;
  rendererBackend: 'webgl2' | '2d-offscreen' | '2d-main';
  estimatedHz: number;
  lastInkLatencyMs: number;
  activeStrokesOnPage: number;
  cachedPdfTiles: number;
}
