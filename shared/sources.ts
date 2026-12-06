/**
 * Media sources.
 *
 * A source is where a video comes from. Each one declares what it accepts and
 * how it is handled, so the UI can present every platform the same way while
 * being honest about what each one needs. Links are read with yt-dlp; local
 * files are read with ffprobe and served straight from disk.
 */

import { parseMediaUrl } from './url.js';

export type SourceId = 'youtube' | 'shorts' | 'instagram' | 'tiktok' | 'x' | 'upload';

export interface MediaSourceInfo {
  id: SourceId;
  label: string;
  /** How the video gets in: a pasted link, or a file picked from disk. */
  entry: 'link' | 'file';
  /** Short description shown on the source tile. */
  hint: string;
  placeholder: string;
  /** Example link shown when nothing has been pasted yet. */
  example: string | null;
  /** Whether videos from this source are vertical by default. */
  vertical: boolean;
  /** What to expect, shown under the paste box. */
  note: string;
}

export const SOURCES: readonly MediaSourceInfo[] = [
  { id: 'youtube', label: 'YouTube', entry: 'link', hint: 'Public videos', placeholder: 'Paste a YouTube link…', example: 'https://www.youtube.com/watch?v=…', vertical: false, note: 'Videos and dubbed audio tracks. Chapters, captions and storyboards come along.' },
  { id: 'shorts', label: 'YouTube Shorts', entry: 'link', hint: 'Vertical 9:16', placeholder: 'Paste a YouTube Shorts link…', example: 'https://www.youtube.com/shorts/…', vertical: true, note: 'Opens in a vertical frame. Everything from YouTube applies.' },
  { id: 'tiktok', label: 'TikTok', entry: 'link', hint: 'Public videos', placeholder: 'Paste a TikTok video link…', example: 'https://www.tiktok.com/@name/video/…', vertical: true, note: 'Public videos only. Private accounts and age-gated posts cannot be read.' },
  { id: 'instagram', label: 'Instagram', entry: 'link', hint: 'Public reels & posts', placeholder: 'Paste an Instagram reel or post link…', example: 'https://www.instagram.com/reel/…', vertical: true, note: 'Public reels and video posts only. Instagram often blocks anonymous requests; if a link fails, the reason is shown.' },
  { id: 'x', label: 'X / Twitter', entry: 'link', hint: 'Public posts', placeholder: 'Paste an X post link…', example: 'https://x.com/name/status/…', vertical: false, note: 'Public posts that contain a video. Protected accounts cannot be read.' },
  { id: 'upload', label: 'Upload a file', entry: 'file', hint: 'From this computer', placeholder: 'Choose a video file on this computer', example: null, vertical: false, note: 'MP4 and WebM preview in the browser; other containers can still be trimmed and exported.' },
];

export function sourceInfo(id: SourceId | string | null | undefined): MediaSourceInfo {
  return SOURCES.find((source) => source.id === id) ?? SOURCES[0]!;
}

export function isSourceId(value: unknown): value is SourceId {
  return SOURCES.some((source) => source.id === value);
}

/** Which source a link (or path) belongs to, or `null` when none handles it. */
export function detectSource(url: string): SourceId | null {
  const parsed = parseMediaUrl(url);
  return parsed.source;
}
