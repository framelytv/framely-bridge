/**
 * What "Auto" preview quality resolves to.
 *
 * The preview and the export should agree: by default Auto follows the
 * project's export quality (the tallest rendition no taller than it, or the
 * best there is for "best"). The default preview quality setting can pin it
 * to a fixed height or to the best rendition instead. Nothing is upscaled:
 * the result is always a rendition the video really has.
 */

export interface PreviewChoice {
  /** The project's export quality: `best` or a height. */
  quality: string;
  /** Settings → Video → Preview quality: `match`, `best` or a height. */
  preference: string | null | undefined;
}

/** The rendition height Auto should play from `heights`, or null when there are none. */
export function autoPreviewHeight(heights: readonly number[], choice: PreviewChoice): number | null {
  const sorted = [...new Set(heights)].sort((a, b) => b - a);
  if (sorted.length === 0) return null;
  const preference = choice.preference && choice.preference !== 'match' ? choice.preference : choice.quality;
  if (preference === 'best') return sorted[0]!;
  const limit = Number.parseInt(preference, 10);
  if (!Number.isFinite(limit)) return sorted[0]!;
  return sorted.find((height) => height <= limit) ?? sorted.at(-1)!;
}
