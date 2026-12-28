/**
 * Timestamp helpers. The UI works in `HH:MM:SS.mmm`; everything internal
 * (and every ffmpeg argument) uses floating-point seconds.
 */

const TIMESTAMP_RE = /^(?:(?:(\d+):)?([0-5]?\d):)?([0-5]?\d)(?:[.,](\d{1,3}))?$/;

/** Formats seconds as `HH:MM:SS.mmm`. Negative/NaN input clamps to zero. */
export function formatTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  // Round to milliseconds first so 59.9996 becomes 1:00.000, not 59.1000.
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSeconds = (totalMs - ms) / 1000;
  const s = totalSeconds % 60;
  const totalMinutes = (totalSeconds - s) / 60;
  const m = totalMinutes % 60;
  const h = (totalMinutes - m) / 60;
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}.${pad(ms, 3)}`;
}

/**
 * An editor clock: `MM:SS.cc` under an hour, `H:MM:SS.cc` from an hour - the hours are never cut off (an hour-long video
 * read "00:00.00" when the clock took a fixed slice of formatTimestamp).
 */
export function clockTime(seconds: number): string {
  const full = formatTimestamp(seconds);
  return full.startsWith('00:') ? full.slice(3, 11) : `${Number(full.slice(0, full.indexOf(':')))}:${full.slice(full.indexOf(':') + 1, full.indexOf(':') + 9)}`;
}

/** The same in whole seconds: `MM:SS`, or `H:MM:SS` from an hour. */
export function clockSeconds(seconds: number): string {
  const full = formatTimestamp(seconds);
  return full.startsWith('00:') ? full.slice(3, 8) : `${Number(full.slice(0, full.indexOf(':')))}:${full.slice(full.indexOf(':') + 1, full.indexOf(':') + 6)}`;
}

/** Formats seconds as `M:SS` or `H:MM:SS` for compact display. */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  return h > 0 ? `${h}:${pad(m, 2)}:${pad(s, 2)}` : `${m}:${pad(s, 2)}`;
}

/**
 * Parses a flexible timestamp into seconds.
 * Accepts `SS`, `SS.mmm`, `MM:SS`, `MM:SS.mmm`, `HH:MM:SS`, `HH:MM:SS.mmm`.
 * Returns `null` when unparseable.
 */
export function parseTimestamp(input: string): number | null {
  const value = input.trim();
  if (value === '') return null;
  const match = TIMESTAMP_RE.exec(value);
  if (!match) return null;
  const [, hh, mm, ss, frac] = match;
  const hours = hh ? Number(hh) : 0;
  const minutes = mm ? Number(mm) : 0;
  const secs = Number(ss);
  // `.5` means 500ms and `.05` means 50ms, so pad on the right.
  const ms = frac ? Number(frac.padEnd(3, '0')) : 0;
  const total = hours * 3600 + minutes * 60 + secs + ms / 1000;
  return Number.isFinite(total) ? roundMs(total) : null;
}

/** Rounds to whole milliseconds, avoiding float dust like 1.2300000000000002. */
export function roundMs(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}

/** Clamps a value into [min, max], tolerating an inverted range. */
export function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Duration of a clip in seconds. Returns 0 for an empty or inverted range
 * rather than a negative number, which no downstream consumer can use.
 */
export function clipDuration(start: number, end: number): number {
  const d = roundMs(end - start);
  return d > 0 ? d : 0;
}

/** `01:23.450` becomes `01-23-450`, safe for use inside a filename. */
export function timestampForFilename(seconds: number): string {
  return formatTimestamp(seconds).replace(/[:.]/g, '-');
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/**
 * Seconds a frame may say it starts after the moment it is there for, and still be the one shown then. Many files (every
 * WebM) keep their times in thousandths: the frame for 0.0667 says 0.067. Without this the one before would be shown, and
 * everything that picks a frame by its time has to pick the same one.
 */
export const FRAME_SLACK = 1.5e-3;
