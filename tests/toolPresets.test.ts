import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TOOL_PRESETS,
  HIGHLIGHTER_SIZE_STEPS,
  MAX_TOOL_PRESETS,
  PEN_SIZE_STEPS,
  computeLivePreviewMetrics,
  computeThicknessIndicatorPx,
  convertPresetTool,
  createNewPreset,
  reorderPresets,
  resolveActivePreset,
  sanitizeToolPresets,
  snapWidthToStep,
  DEFAULT_PEN_WIDTH_FACTOR,
  computeSizeStepDots,
  estimatePenWidthFactor,
  penWidthFactor,
} from '../src/engine/toolPresets';
import { normalizeLoadedSettings } from '../src/engine/storage';

describe('toolPresets engine', () => {
  it('snaps arbitrary widths to nearest discrete size step', () => {
    expect(snapWidthToStep('pen', 0.2)).toBe(PEN_SIZE_STEPS[0]);
    expect(snapWidthToStep('pen', 2.0)).toBe(1.8);
    expect(snapWidthToStep('pen', 3.0)).toBe(2.8);
    expect(snapWidthToStep('pen', 15)).toBe(PEN_SIZE_STEPS[PEN_SIZE_STEPS.length - 1]);
    expect(snapWidthToStep('highlighter', 17)).toBe(18);
    expect(snapWidthToStep('highlighter', 40)).toBe(HIGHLIGHTER_SIZE_STEPS[HIGHLIGHTER_SIZE_STEPS.length - 1]);
  });

  it('sanitizes invalid or empty preset lists to defaults and enforces MAX_TOOL_PRESETS', () => {
    expect(sanitizeToolPresets(null)).toEqual(DEFAULT_TOOL_PRESETS);
    expect(sanitizeToolPresets([])).toEqual(DEFAULT_TOOL_PRESETS);

    const bloated = Array.from({ length: MAX_TOOL_PRESETS + 4 }, (_, i) => ({
      id: 'dup',
      tool: i % 2 === 0 ? 'pen' : 'highlighter',
      color: i === 0 ? 'not-a-color' : '#1D4ED8',
      width: i === 0 ? 99 : 2.9,
    }));
    const cleaned = sanitizeToolPresets(bloated);
    expect(cleaned).toHaveLength(MAX_TOOL_PRESETS);
    expect(new Set(cleaned.map((p) => p.id)).size).toBe(MAX_TOOL_PRESETS);
    expect(cleaned[0].color).toBe('#18181b');
    expect(cleaned[0].width).toBe(10);
    expect(cleaned[2].color).toBe('#1d4ed8');
    expect(cleaned[2].width).toBe(2.8);
  });

  it('resolves active preset by id with fallback to first preset', () => {
    expect(resolveActivePreset(DEFAULT_TOOL_PRESETS, 'preset-hl-yellow').tool).toBe('highlighter');
    expect(resolveActivePreset(DEFAULT_TOOL_PRESETS, 'missing-id').id).toBe(DEFAULT_TOOL_PRESETS[0].id);
  });

  it('reorders presets cleanly without mutating the source array', () => {
    const orig = DEFAULT_TOOL_PRESETS.map((p) => ({ ...p }));
    const moved = reorderPresets(orig, 0, 2);
    expect(moved.map((p) => p.id)).toEqual([
      'preset-pen-accent',
      'preset-pen-blue',
      'preset-pen-fine',
      'preset-hl-yellow',
    ]);
    expect(orig[0].id).toBe('preset-pen-fine');
    expect(reorderPresets(orig, 1, 1)).toBe(orig);
    expect(reorderPresets(orig, -1, 2)).toBe(orig);
  });

  it('creates a new preset using an unused curated pen color', () => {
    const created = createNewPreset(DEFAULT_TOOL_PRESETS, 'preset-new');
    expect(created.id).toBe('preset-new');
    expect(created.tool).toBe('pen');
    expect(created.width).toBe(2.8);
    expect(DEFAULT_TOOL_PRESETS.some((p) => p.color === created.color)).toBe(false);
  });

  it('converts preset cleanly between pen and highlighter', () => {
    const pen = DEFAULT_TOOL_PRESETS[0];
    const hl = convertPresetTool(pen, 'highlighter');
    expect(hl.tool).toBe('highlighter');
    expect(hl.width).toBe(18);
    expect(hl.color).toBe('#facc15');

    const backToPen = convertPresetTool(hl, 'pen');
    expect(backToPen.tool).toBe('pen');
    expect(backToPen.width).toBe(2.8);
    expect(backToPen.color).toBe('#18181b');
  });

  it('computes monotonic thickness indicators and zoom-matched live preview metrics', () => {
    const thin = computeThicknessIndicatorPx('pen', 1);
    const med = computeThicknessIndicatorPx('pen', 4.2);
    const thick = computeThicknessIndicatorPx('pen', 10);
    expect(thin).toBeLessThan(med);
    expect(med).toBeLessThan(thick);

    const preview1x = computeLivePreviewMetrics('highlighter', 18, 1);
    expect(preview1x.displayPx).toBe(18);
    expect(preview1x.clamped).toBe(false);

    const preview2x = computeLivePreviewMetrics('highlighter', 18, 2);
    expect(preview2x.displayPx).toBe(36);
    expect(preview2x.clamped).toBe(false);

    const previewExtreme = computeLivePreviewMetrics('highlighter', 32, 3, 40);
    expect(previewExtreme.displayPx).toBe(40);
    expect(previewExtreme.clamped).toBe(true);
  });

  it('previews pen thickness from the pressure the ink was really drawn with', () => {
    // Same model as the renderer: a full-pressure stroke is the nominal width
    expect(penWidthFactor(1)).toBeCloseTo(1, 5);
    expect(DEFAULT_PEN_WIDTH_FACTOR).toBeCloseTo(0.724, 2);
    // Light Apple Pencil handwriting (median pressure 0.157 in the on-device trace) draws
    // about half the nominal width
    expect(penWidthFactor(0.157)).toBeCloseTo(0.508, 2);

    const stroke = (tool: 'pen' | 'highlighter', pressure: number, n = 10) => ({
      id: `s-${tool}-${pressure}-${n}`,
      pageId: 'p1',
      tool,
      color: '#18181b',
      width: 1.8,
      points: Array.from({ length: n }, (_, i) => ({ x: i, y: 0, pressure, t: i })),
      bbox: { minX: 0, minY: 0, maxX: n, maxY: 0 },
    });
    expect(estimatePenWidthFactor([])).toBeNull();
    // Highlighter strokes carry no information about pen pressure
    expect(estimatePenWidthFactor([stroke('highlighter', 0.9)] as never)).toBeNull();
    expect(estimatePenWidthFactor([stroke('pen', 0.157)] as never)).toBeCloseTo(0.508, 2);
    // Only the most recent strokes count: older heavy strokes drop out of the window
    const history = [stroke('pen', 1), stroke('pen', 1), stroke('pen', 0.157), stroke('pen', 0.157)];
    expect(estimatePenWidthFactor(history as never, 2)).toBeCloseTo(0.508, 2);
    expect(estimatePenWidthFactor(history as never, 4)).toBeGreaterThan(0.7);

    // 1.8 pt pen at 200% zoom: 1.83 px for that light hand, not the nominal 3.6 px
    const light = computeLivePreviewMetrics('pen', 1.8, 2, 40, penWidthFactor(0.157));
    expect(light.displayPx).toBeCloseTo(1.83, 1);
    const fallback = computeLivePreviewMetrics('pen', 1.8, 2);
    expect(fallback.displayPx).toBeCloseTo(1.8 * 2 * DEFAULT_PEN_WIDTH_FACTOR, 1);
  });

  it('sizes the stroke-size dots to the current zoom, shrinking them together when too big', () => {
    // Pen at 200% with the default factor: every dot is the real on-screen thickness
    const at200 = computeSizeStepDots('pen', 2);
    expect(at200.actualSize).toBe(true);
    expect(at200.px).toHaveLength(6);
    expect(at200.px[1]).toBeCloseTo(1.8 * 2 * DEFAULT_PEN_WIDTH_FACTOR, 1);
    expect(at200.px[5]).toBeCloseTo(10 * 2 * DEFAULT_PEN_WIDTH_FACTOR, 1);

    // Zooming in makes the dots grow in step with the page
    const at100 = computeSizeStepDots('pen', 1);
    expect(at200.px[3]).toBeCloseTo(at100.px[3] * 2, 1);

    // Thinnest step never vanishes
    expect(computeSizeStepDots('pen', 0.5, 26, 0.5).px[0]).toBe(1);

    // Highlighter at 200%: 32 pt would be 64 px, so all shrink by one factor and say so
    const hl = computeSizeStepDots('highlighter', 2);
    expect(hl.actualSize).toBe(false);
    expect(hl.px[hl.px.length - 1]).toBe(26);
    expect(hl.px[0] / hl.px[4]).toBeCloseTo(10 / 32, 2);
    for (let i = 1; i < hl.px.length; i++) expect(hl.px[i]).toBeGreaterThan(hl.px[i - 1]);
  });

  it('persists and migrates toolPresets, activePresetId, and eraserMode in normalizeLoadedSettings', () => {
    const migrated = normalizeLoadedSettings({
      themeMode: 'dark',
      eraserSize: 'large',
    });
    expect(migrated.toolPresets).toEqual(DEFAULT_TOOL_PRESETS);
    expect(migrated.activePresetId).toBe(DEFAULT_TOOL_PRESETS[0].id);
    expect(migrated.eraserMode).toBe('partial');

    const custom = normalizeLoadedSettings({
      eraserMode: 'stroke',
      toolPresets: [
        { id: 'my-pen', tool: 'pen', color: '#9333ea', width: 4.2 },
        { id: 'my-hl', tool: 'highlighter', color: '#4ade80', width: 24 },
      ],
      activePresetId: 'my-hl',
    });
    expect(custom.eraserMode).toBe('stroke');
    expect(custom.toolPresets).toHaveLength(2);
    expect(custom.toolPresets[0]).toEqual({
      id: 'my-pen',
      tool: 'pen',
      color: '#9333ea',
      width: 4.2,
    });
    expect(custom.activePresetId).toBe('my-hl');
  });
});
