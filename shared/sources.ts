/**
 * Media sources.
 *
 * A source is where a video comes from. Each one declares what it accepts and
 * how it is handled. Links are read with yt-dlp; local files are read with
 * ffprobe and served straight from disk.
 *
 * The screens never name the sites: a person pastes a link to a video, and
 * Framely says whether it can bring it in (`IMPORT_WAYS`). The names here are
 * for what is kept with something already imported, and for nothing else.
 */

import { parseMediaUrl } from './url.js';

export type SourceId = 'youtube' | 'shorts' | 'instagram' | 'tiktok' | 'x' | 'upload';

export interface MediaSourceInfo {
  id: SourceId;
  label: string;
  /** How the video gets in: a pasted link, or a file picked from disk. */
  entry: ImportWay;
  /** Whether videos from this source are vertical by default. */
  vertical: boolean;
}

/** The two ways a video gets in, as the local app's Home offers them. */
export type ImportWay = 'link' | 'file';

export interface ImportWayInfo {
  id: ImportWay;
  label: string;
  /** Short description shown on the tile. */
  hint: string;
  placeholder: string;
  /** What to expect, shown under the paste box. */
  note: string;
}

export const IMPORT_WAYS: readonly ImportWayInfo[] = [
  { id: 'link', label: 'Video link', hint: 'Paste a link', placeholder: 'Paste a link to a video…', note: 'Public videos only. Chapters, captions and dubbed sound come along when the site offers them.' },
  { id: 'file', label: 'Upload a file', hint: 'From this computer', placeholder: 'Choose a video file on this computer', note: 'MP4 and WebM preview in the browser; other containers can still be trimmed and exported.' },
];

export const SOURCES: readonly MediaSourceInfo[] = [
  { id: 'youtube', label: 'YouTube', entry: 'link', vertical: false },
  { id: 'shorts', label: 'YouTube Shorts', entry: 'link', vertical: true },
  { id: 'tiktok', label: 'TikTok', entry: 'link', vertical: true },
  { id: 'instagram', label: 'Instagram', entry: 'link', vertical: true },
  { id: 'x', label: 'X / Twitter', entry: 'link', vertical: false },
  { id: 'upload', label: 'Upload a file', entry: 'file', vertical: false },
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
