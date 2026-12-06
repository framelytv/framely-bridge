/**
 * Output frames.
 *
 * A frame is the shape of the exported picture. The source can be kept as-is,
 * or fitted into a preset shape by cropping the centre (fill) or by adding
 * bars (fit). Both are plain ffmpeg filters, so the preview can show exactly
 * what the export will contain.
 */

import type { AspectPreset, FrameFit, FrameSpec } from './bridgeTypes.js';

export interface AspectPresetInfo {
  id: AspectPreset;
  label: string;
  /** Where this shape is typically used. */
  hint: string;
  /** Width / height, or `null` for the source shape. */
  ratio: number | null;
}

export const ASPECT_PRESETS: readonly AspectPresetInfo[] = [
  { id: 'source', label: 'Original', hint: 'Keep the source shape', ratio: null },
  { id: '16:9', label: '16:9', hint: 'YouTube · landscape', ratio: 16 / 9 },
  { id: '9:16', label: '9:16', hint: 'Shorts · TikTok · Reels', ratio: 9 / 16 },
  { id: '1:1', label: '1:1', hint: 'Square', ratio: 1 },
  { id: '4:5', label: '4:5', hint: 'Instagram feed', ratio: 4 / 5 },
  { id: '4:3', label: '4:3', hint: 'Classic TV · slides', ratio: 4 / 3 },
];

export const FRAME_FITS: ReadonlyArray<{ id: FrameFit; label: string; hint: string }> = [
  { id: 'crop', label: 'Fill', hint: 'Crop the centre so the picture fills the frame' },
  { id: 'pad', label: 'Fit', hint: 'Keep the whole picture and add bars' },
];

export function isAspectPreset(value: unknown): value is AspectPreset {
  return ASPECT_PRESETS.some((preset) => preset.id === value);
}

export function isFrameFit(value: unknown): value is FrameFit {
  return FRAME_FITS.some((fit) => fit.id === value);
}

/** Coerces anything into a valid frame, or `null` when it means "source". */
export function normalizeFrame(raw: unknown): FrameSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as { aspect?: unknown; fit?: unknown };
  if (!isAspectPreset(input.aspect) || input.aspect === 'source') return null;
  return { aspect: input.aspect, fit: isFrameFit(input.fit) ? input.fit : 'crop' };
}

/** The aspect ratio the export will have, given the source's. */
export function frameAspect(frame: FrameSpec | null, sourceAspect: number): number {
  const preset = frame ? ASPECT_PRESETS.find((candidate) => candidate.id === frame.aspect) : undefined;
  return preset?.ratio ?? sourceAspect;
}

/** True when the frame actually changes the picture's shape. */
export function frameChangesShape(frame: FrameSpec | null, sourceAspect: number): boolean {
  if (!frame) return false;
  return Math.abs(frameAspect(frame, sourceAspect) - sourceAspect) > 0.005;
}

/**
 * The ffmpeg video filter that produces the frame, written with expressions
 * so it works whatever the source resolution is. Dimensions are forced even,
 * which H.264 requires. Returns `null` when nothing needs doing.
 */
export function frameFilter(frame: FrameSpec | null): string | null {
  if (!frame || frame.aspect === 'source') return null;
  const ratio = frameAspect(frame, 1);
  const r = ratio.toFixed(6);
  if (frame.fit === 'crop') {
    // The larger dimension is trimmed until the shape matches.
    return `crop=trunc(min(iw\\,ih*${r})/2)*2:trunc(min(ih\\,iw/${r})/2)*2`;
  }
  // Bars are added on the shorter dimension; the picture stays centred.
  return `pad=trunc(max(iw\\,ih*${r})/2)*2:trunc(max(ih\\,iw/${r})/2)*2:(ow-iw)/2:(oh-ih)/2:black`;
}

export function frameLabel(frame: FrameSpec | null): string {
  if (!frame) return 'Original';
  const preset = ASPECT_PRESETS.find((candidate) => candidate.id === frame.aspect);
  const fit = FRAME_FITS.find((candidate) => candidate.id === frame.fit);
  return `${preset?.label ?? frame.aspect} · ${fit?.label ?? frame.fit}`;
}
