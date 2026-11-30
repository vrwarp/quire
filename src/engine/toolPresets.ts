import type { ToolPreset } from '../types';

export const PEN_SIZE_STEPS = [1, 1.8, 2.8, 4.2, 6.5, 10] as const;
export const HIGHLIGHTER_SIZE_STEPS = [10, 14, 18, 24, 32] as const;
export const MAX_TOOL_PRESETS = 8;

export const CURATED_PEN_COLORS = [
  '#18181b', // Ink Black (adapts to light cream on dark paper)
  '#c85a32', // Terracotta Accent
  '#1d4ed8', // Cobalt Blue
  '#15803d', // Forest Green
  '#7c2d12', // Espresso Brown
  '#475569', // Slate Gray
  '#9333ea', // Violet
  '#db2777', // Rose
  '#0f766e', // Teal
] as const;

export const CURATED_HIGHLIGHTER_COLORS = [
  '#facc15', // Sun Yellow
  '#4ade80', // Mint Green
  '#60a5fa', // Sky Blue
  '#fb7185', // Coral Pink
  '#f59e0b', // Amber Orange
  '#a78bfa', // Lavender
  '#2dd4bf', // Aqua Teal
  '#f472b6', // Berry Pink
  '#a3e635', // Lime
] as const;

export const DEFAULT_TOOL_PRESETS: ToolPreset[] = [
  { id: 'preset-pen-fine', tool: 'pen', color: '#18181b', width: 1.8 },
  { id: 'preset-pen-accent', tool: 'pen', color: '#c85a32', width: 2.8 },
  { id: 'preset-pen-blue', tool: 'pen', color: '#1d4ed8', width: 2.8 },
  { id: 'preset-hl-yellow', tool: 'highlighter', color: '#facc15', width: 18 },
];

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function cloneDefaultToolPresets(): ToolPreset[] {
  return DEFAULT_TOOL_PRESETS.map((p) => ({ ...p }));
}

export function getSizeStepsForTool(tool: 'pen' | 'highlighter'): readonly number[] {
  return tool === 'highlighter' ? HIGHLIGHTER_SIZE_STEPS : PEN_SIZE_STEPS;
}

export function getCuratedColorsForTool(tool: 'pen' | 'highlighter'): readonly string[] {
  return tool === 'highlighter' ? CURATED_HIGHLIGHTER_COLORS : CURATED_PEN_COLORS;
}

export function snapWidthToStep(tool: 'pen' | 'highlighter', width: number): number {
  const steps = getSizeStepsForTool(tool);
  if (!Number.isFinite(width)) return steps[1] ?? steps[0];
  let best = steps[0];
  let bestDist = Math.abs(width - best);
  for (let i = 1; i < steps.length; i++) {
    const dist = Math.abs(width - steps[i]);
    if (dist < bestDist) {
      best = steps[i];
      bestDist = dist;
    }
  }
  return best;
}

export function sanitizeToolPresets(raw: unknown): ToolPreset[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return cloneDefaultToolPresets();
  }
  const seenIds = new Set<string>();
  const out: ToolPreset[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_TOOL_PRESETS; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const tool = obj.tool === 'highlighter' ? 'highlighter' : obj.tool === 'pen' ? 'pen' : null;
    if (!tool) continue;
    const rawId = typeof obj.id === 'string' && obj.id.trim().length > 0 ? obj.id.trim() : `preset-${tool}-${i + 1}`;
    const id = seenIds.has(rawId) ? `${rawId}-${i + 1}` : rawId;
    seenIds.add(id);

    const rawColor = typeof obj.color === 'string' ? obj.color.trim() : '';
    const color = HEX_COLOR_RE.test(rawColor)
      ? rawColor.toLowerCase()
      : getCuratedColorsForTool(tool)[0];
    const rawWidth = typeof obj.width === 'number' && Number.isFinite(obj.width) ? obj.width : tool === 'highlighter' ? 18 : 2.8;
    const width = snapWidthToStep(tool, rawWidth);
    out.push({ id, tool, color, width });
  }
  return out.length > 0 ? out : cloneDefaultToolPresets();
}

export function resolveActivePreset(
  presets: ToolPreset[],
  activePresetId: string | null | undefined
): ToolPreset {
  if (activePresetId) {
    const found = presets.find((p) => p.id === activePresetId);
    if (found) return found;
  }
  return presets[0] ?? DEFAULT_TOOL_PRESETS[0];
}

export function reorderPresets(
  presets: ToolPreset[],
  fromIndex: number,
  toIndex: number
): ToolPreset[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= presets.length ||
    toIndex >= presets.length
  ) {
    return presets;
  }
  const next = presets.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function createNewPreset(existing: ToolPreset[], id: string): ToolPreset {
  const usedPenColors = new Set(
    existing.filter((p) => p.tool === 'pen').map((p) => p.color.toLowerCase())
  );
  const nextColor =
    CURATED_PEN_COLORS.find((c) => !usedPenColors.has(c.toLowerCase())) ??
    CURATED_PEN_COLORS[existing.length % CURATED_PEN_COLORS.length];
  return {
    id,
    tool: 'pen',
    color: nextColor,
    width: 2.8,
  };
}

export function convertPresetTool(
  preset: ToolPreset,
  nextTool: 'pen' | 'highlighter'
): ToolPreset {
  if (preset.tool === nextTool) return preset;
  const targetColors = getCuratedColorsForTool(nextTool);
  const nextWidth = nextTool === 'highlighter' ? 18 : 2.8;
  const keepColor = targetColors.some((c) => c.toLowerCase() === preset.color.toLowerCase());
  return {
    ...preset,
    tool: nextTool,
    color: keepColor ? preset.color : targetColors[0],
    width: nextWidth,
  };
}

/**
 * Maps a preset's stroke width to a proportional indicator thickness (px) for the
 * compact dot/bar shown on the toolbar slot button.
 */
export function computeThicknessIndicatorPx(
  tool: 'pen' | 'highlighter',
  width: number
): number {
  const steps = getSizeStepsForTool(tool);
  const min = steps[0];
  const max = steps[steps.length - 1];
  const t = max > min ? Math.max(0, Math.min(1, (width - min) / (max - min))) : 0.5;
  return Number((2.5 + t * 5.5).toFixed(1));
}

/**
 * Computes the 1:1 zoom-matched stroke thickness in CSS pixels for the live preview
 * inside the preset popover, clamping gracefully at extreme zoom levels.
 */
export function computeLivePreviewMetrics(
  tool: 'pen' | 'highlighter',
  width: number,
  zoom: number,
  maxPreviewPx = 40
): { displayPx: number; rawPx: number; clamped: boolean } {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  // Pen ribbon strokes visually render close to ~0.95x base width at nominal pressure;
  // highlighter renders at exact lineWidth = width.
  const nominalFactor = tool === 'pen' ? 0.95 : 1.0;
  const rawPx = Math.max(0.75, width * nominalFactor * safeZoom);
  const clamped = rawPx > maxPreviewPx;
  const displayPx = Number(Math.min(rawPx, maxPreviewPx).toFixed(2));
  return {
    displayPx,
    rawPx: Number(rawPx.toFixed(2)),
    clamped,
  };
}
