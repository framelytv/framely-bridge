/** Filename generation and sanitisation (shared so the UI previews the real name). */

import { timestampForFilename } from './time.js';

// Characters Windows forbids outright, plus control characters.
const ILLEGAL_RE = /[<>:"/\\|?*\u0000-\u001f]/g;
// Names Windows reserves regardless of extension.
const RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const TRAILING_RE = /[. ]+$/;

const MAX_BASENAME = 150;

/**
 * Makes an arbitrary string safe as a filename on Windows, macOS and Linux.
 * Never returns an empty string.
 */
export function sanitizeFilename(input: string, fallback = 'video'): string {
  let name = (input ?? '')
    .replace(ILLEGAL_RE, ' ')
    // Collapse whitespace so stripped characters do not leave ragged gaps.
    .replace(/\s+/g, ' ')
    .trim()
    // Windows silently drops trailing dots and spaces; do it explicitly.
    .replace(TRAILING_RE, '');

  if (RESERVED_RE.test(name)) name = `_${name}`;
  if (name.length > MAX_BASENAME) {
    name = name.slice(0, MAX_BASENAME).replace(TRAILING_RE, '');
  }
  return name.length > 0 ? name : fallback;
}

export interface FilenameVars {
  title: string;
  videoId: string;
  uploader?: string | null;
  quality?: string;
  format?: string;
  clip?: { start: number; end: number } | null;
  date?: Date;
}

/**
 * Renders a filename template. Unknown placeholders are left untouched so a
 * typo stays visible in the UI instead of silently producing an empty segment.
 *
 * Supported: {title} {id} {uploader} {quality} {format} {start} {end}
 *            {clip} {date} {time}
 */
export function applyFilenameTemplate(template: string, vars: FilenameVars): string {
  const date = vars.date ?? new Date();
  const clipSuffix = vars.clip
    ? `[${timestampForFilename(vars.clip.start)} to ${timestampForFilename(vars.clip.end)}]`
    : '';
  const replacements: Record<string, string> = {
    title: vars.title ?? '',
    id: vars.videoId ?? '',
    uploader: vars.uploader ?? '',
    quality: vars.quality ?? '',
    format: vars.format ?? '',
    start: vars.clip ? timestampForFilename(vars.clip.start) : '',
    end: vars.clip ? timestampForFilename(vars.clip.end) : '',
    clip: clipSuffix,
    date: `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`,
    time: `${two(date.getHours())}-${two(date.getMinutes())}-${two(date.getSeconds())}`,
  };

  const rendered = template.replace(/\{(\w+)\}/g, (match: string, key: string) =>
    key in replacements ? replacements[key]! : match,
  );
  return sanitizeFilename(rendered, sanitizeFilename(vars.title || vars.videoId));
}

/**
 * Appends ` (2)`, ` (3)`, ... until `exists` reports the name is free, so a
 * second clip of the same range never silently overwrites the first.
 */
export function uniqueFilename(
  basename: string,
  ext: string,
  exists: (name: string) => boolean,
): string {
  const first = `${basename}.${ext}`;
  if (!exists(first)) return first;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${basename} (${n}).${ext}`;
    if (!exists(candidate)) return candidate;
  }
  return `${basename} (${Date.now()}).${ext}`;
}

function two(value: number): string {
  return String(value).padStart(2, '0');
}

/* ---------- Export file-name patterns (Batch, Export) ---------- */

export const FILENAME_TOKENS: ReadonlyArray<{ token: string; label: string }> = [
  { token: '{name}', label: 'Project name' },
  { token: '{original}', label: 'Original file name' },
  { token: '{template}', label: 'Template' },
  { token: '{preset}', label: 'Preset' },
  { token: '{aspect}', label: 'Shape' },
  { token: '{date}', label: 'Date' },
  { token: '{n}', label: 'Number in the batch' },
];

export interface FilenameValues {
  name: string;
  original: string;
  template: string | null;
  preset: string;
  aspect: string;
  date: Date;
  n: number;
}

/** Fills a pattern like `{name}_{template}_{date}`; empty tokens and their separators fall away. */
export function buildFilename(pattern: string, values: FilenameValues): string {
  const date = `${values.date.getFullYear()}-${String(values.date.getMonth() + 1).padStart(2, '0')}-${String(values.date.getDate()).padStart(2, '0')}`;
  const map: Record<string, string> = {
    '{name}': values.name,
    '{original}': values.original,
    '{template}': values.template ?? '',
    '{preset}': values.preset,
    '{aspect}': values.aspect.replace(':', 'x'),
    '{date}': date,
    '{n}': String(values.n).padStart(2, '0'),
  };
  const filled = (pattern.trim() || '{name}').replace(/\{[a-z]+\}/g, (token) => map[token] ?? token);
  // Separators left dangling by an empty token ("__", "-_" or at either end) are tidied away.
  const tidy = filled.replace(/([_\-. ])[_\-. ]+/g, '$1').replace(/^[_\-. ]+|[_\-. ]+$/g, '');
  return sanitizeFilename(tidy || values.name, 'video');
}
