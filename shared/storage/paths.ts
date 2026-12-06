/**
 * Paths inside a workspace folder: the only form a workspace location ever takes ("Footage/Day 01/A001.mp4").
 *
 * Every path read from a manifest, a project or a request is untrusted. `workspacePath` accepts only a plain relative
 * path that stays inside the folder: forward slashes (a backslash is read as one, so "..\\x" is caught too), no leading
 * slash, no drive letter, no URL scheme, no "." or ".." segment at all (not even one that would stay inside), no empty
 * segment, no control character, nothing Windows cannot name (reserved names, <>:"|?*, a trailing dot or space), and
 * bounded lengths. It never resolves or collapses anything: a path is accepted as written or refused.
 *
 * Resolving against a real folder adds what a string cannot check - symbolic links - in the backend that opens it
 * (the Bridge compares real paths; a browser directory handle cannot leave its folder at all).
 */

export const MAX_PATH_LENGTH = 1024;
export const MAX_SEGMENT_LENGTH = 255;
export const MAX_DEPTH = 32;

/** Framely's own folder inside a workspace, for what it makes (recovery, editing copies, caches). */
export const FRAMELY_DIR = '.framely';

/** A workspace folder's manifest file ends in this (`<Name>.framelyws`, at the folder's root). */
export const FOLDER_EXTENSION = '.framelyws';

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const FORBIDDEN = /[<>:"|?*\u0000-\u001f\u007f]/;

/** One segment as Windows, macOS and Linux would all accept it, or null. */
export function safeSegment(segment: string): string | null {
  if (!segment || segment.length > MAX_SEGMENT_LENGTH) return null;
  if (segment === '.' || segment === '..') return null;
  if (FORBIDDEN.test(segment)) return null;
  if (/[. ]$/.test(segment) || /^ /.test(segment)) return null;
  if (RESERVED.test(segment)) return null;
  return segment;
}

/** A workspace-relative path, canonical, or null when it is not one Framely will open. */
export function workspacePath(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  if (!input || input.length > MAX_PATH_LENGTH) return null;
  const slashed = input.replace(/\\/g, '/');
  if (slashed.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(slashed)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(slashed)) return null;
  const segments = slashed.split('/');
  if (segments.length > MAX_DEPTH) return null;
  for (const segment of segments) if (safeSegment(segment) === null) return null;
  return segments.join('/');
}

/** The segments of a path already checked by `workspacePath`. */
export const segmentsOf = (path: string): string[] => path.split('/');

/** A file name made safe to create (a project or folder name the person typed), never empty. */
export function safeFileName(name: string, fallback = 'Untitled'): string {
  const cleaned = name
    .replace(/[<>:"|?*\\/\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 120)
    .trim();
  const named = cleaned || fallback;
  return RESERVED.test(named) ? `${named} (project)` : named;
}

/** A path inside Framely's own folder (".framely/recovery/…"), which the person's media never is. */
export const isFramelyPath = (path: string): boolean => path === FRAMELY_DIR || path.startsWith(`${FRAMELY_DIR}/`);

/** `child` joined under `folder` (both already checked), or the child alone at the root. */
export const joinPath = (folder: string, child: string): string => (folder ? `${folder}/${child}` : child);

/** A path's file name (its last segment). */
export const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** A path's folder ('' at the root). */
export const folderOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** The key two paths are compared by on file systems that ignore case (Windows, macOS). */
export const pathKey = (path: string): string => path.normalize('NFC').toLowerCase();
