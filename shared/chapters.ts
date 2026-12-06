/** Chapter selection: turning chosen chapters into one clip job each. */

import type { Chapter, ClipRange } from './bridgeTypes.js';
import { sanitizeFilename } from './filename.js';
import { roundMs } from './time.js';

/** Raw chapter entries as yt-dlp reports them. */
export interface RawChapter {
  start_time?: number | null;
  end_time?: number | null;
  title?: string | null;
}

/**
 * Normalises yt-dlp chapters: drops malformed entries, numbers them and gives
 * untitled ones a readable name.
 */
export function normalizeChapters(raw: RawChapter[] | null | undefined, duration: number | null): Chapter[] {
  const chapters: Chapter[] = [];
  for (const entry of raw ?? []) {
    const start = typeof entry.start_time === 'number' ? entry.start_time : null;
    let end = typeof entry.end_time === 'number' ? entry.end_time : null;
    if (start === null || start < 0) continue;
    if (end === null && duration !== null) end = duration;
    if (end === null || end <= start) continue;
    chapters.push({
      index: chapters.length,
      title: (entry.title ?? '').trim() || `Chapter ${chapters.length + 1}`,
      start: roundMs(start),
      end: roundMs(end),
    });
  }
  return chapters;
}

export interface ChapterJob {
  chapter: Chapter;
  clip: ClipRange;
  /** Filename stem, e.g. `My Video - 03 Intro`. */
  filename: string;
}

/**
 * Expands a chapter selection into per-chapter clips. `selected` holds chapter
 * indexes; an empty selection means nothing (callers decide whether that
 * falls back to the whole video).
 */
export function chapterJobs(title: string, chapters: Chapter[], selected: readonly number[]): ChapterJob[] {
  const wanted = new Set(selected);
  const width = String(chapters.length).length;
  return chapters
    .filter((chapter) => wanted.has(chapter.index))
    .map((chapter) => ({
      chapter,
      clip: { start: chapter.start, end: chapter.end },
      filename: sanitizeFilename(
        `${title} - ${String(chapter.index + 1).padStart(Math.max(width, 2), '0')} ${chapter.title}`,
      ),
    }));
}

/** The chapter containing `time`, if any. */
export function chapterAt(chapters: Chapter[], time: number): Chapter | null {
  return chapters.find((chapter) => time >= chapter.start && time < chapter.end) ?? null;
}
