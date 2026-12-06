/**
 * Caption files in, Framely cues out - and back out as SRT or WebVTT.
 *
 * Platforms return different things for "subtitles":
 *
 *   WebVTT          most platforms; styling tags and cue settings are dropped
 *   rolling WebVTT  YouTube's auto-generated captions: each cue repeats the
 *                   previous line, adds a new one with a timestamp on every
 *                   word, and is followed by a 10 ms "hold" cue. Only the new
 *                   line of each cue is kept, and its word timestamps are
 *                   kept too - real, measured word timings.
 *   SRT             numbered blocks, comma decimals, <i>/<b> tags
 *   TTML / DFXP     XML <p begin end> paragraphs
 *   json3           YouTube's own JSON, with word offsets
 *
 * Whatever the input, the output is the same: cues with plain text and,
 * only where the source measured them, word timings. Word timings are
 * never invented.
 */

import type { CaptionWord } from '../bridgeTypes.js';

export interface ParsedCue {
  start: number;
  end: number;
  text: string;
  words: CaptionWord[] | null;
}

/** `srv` is YouTube's own timed text (srv1, srv2 and srv3 XML), what yt-dlp hands over when nothing else is offered. */
export type CaptionFormat = 'vtt' | 'srt' | 'ttml' | 'json3' | 'srv';

const TIMING_RE = /^\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)/;
const INLINE_TS_RE = /<((?:\d+:)?\d{2}:\d{2}\.\d{3})>/g;
const HAS_INLINE_TS = /<(?:\d+:)?\d{2}:\d{2}\.\d{3}>/;
const MIN_CUE = 0.05;
export const MAX_CUES = 20_000;
/** A caption track's language key as platforms list it - `en`, `pt-BR`, `en-orig`, `zh-Hans`, or YouTube's `en-<id>` with `_` and `.`. */
export const CAPTION_LANG_RE = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/;
export const MAX_CUE_TEXT = 500;

export function detectFormat(text: string): CaptionFormat | null {
  const head = text.trimStart().slice(0, 400);
  if (/^WEBVTT/.test(head)) return 'vtt';
  if (/^\{/.test(head) && /"events"\s*:/.test(text.slice(0, 5000))) return 'json3';
  if (/<(?:timedtext|transcript)[\s>]/i.test(head)) return 'srv';
  if (/<tt[\s>]|<\?xml[\s\S]*<tt/i.test(head)) return 'ttml';
  if (/-->/.test(text.slice(0, 2000))) return /\d{2}:\d{2}:\d{2},\d{3}/.test(text.slice(0, 2000)) ? 'srt' : 'vtt';
  return null;
}

/**
 * The format a server named (`vtt`, `json3`, `srv3`, `xml`, ...) as one this
 * reader knows; anything else - an older Bridge, a missing header - is
 * recognised from the text itself rather than read as nothing.
 */
export function captionFormatFor(named: string | null | undefined, text: string): CaptionFormat | null {
  const value = (named ?? '').toLowerCase();
  if (value === 'vtt' || value === 'srt' || value === 'json3' || value === 'ttml' || value === 'srv') return value;
  if (value === 'xml' || value === 'dfxp') return 'ttml';
  if (/^srv[123]$/.test(value)) return 'srv';
  return detectFormat(text);
}

/** Reads any supported caption text; unknown formats give no cues. */
export function parseCaptions(text: string, format: CaptionFormat | null = detectFormat(text)): ParsedCue[] {
  switch (format) {
    case 'vtt':
    case 'srt':
      return finish(parseTimed(text));
    case 'ttml':
      return finish(parseTtml(text));
    case 'json3':
      return finish(parseJson3(text));
    case 'srv':
      return finish(parseSrv(text));
    default:
      return [];
  }
}

/** Seconds from `01:02:03.456`, `02:03.456`, `02:03,456` or `02:03`. */
export function parseTime(value: string): number {
  const parts = value.trim().replace(',', '.').split(':');
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + Number(part);
  return Number.isFinite(seconds) ? seconds : 0;
}

export function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Math.min(0x10ffff, Number(code))))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(code, 16))))
    .replace(/&amp;/g, '&');
}

function stripTags(line: string): string {
  return decodeEntities(line.replace(INLINE_TS_RE, '').replace(/<\/?[a-z][^>]*>/gi, '').replace(/\{\\[^}]*\}/g, '')).replace(/\s+/g, ' ').trim();
}

interface RawBlock {
  start: number;
  end: number;
  lines: string[];
}

function blocksOf(text: string): RawBlock[] {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const blocks: RawBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const timing = TIMING_RE.exec(lines[index] ?? '');
    if (!timing) {
      index += 1;
      continue;
    }
    const block: RawBlock = { start: parseTime(timing[1]!), end: parseTime(timing[2]!), lines: [] };
    index += 1;
    while (index < lines.length) {
      const raw = lines[index] ?? '';
      if (raw === '') break;
      if (TIMING_RE.test(raw)) break;
      // An SRT index line directly before the next timing line belongs to the next block.
      if (/^\d+$/.test(raw.trim()) && TIMING_RE.test(lines[index + 1] ?? '')) break;
      block.lines.push(raw);
      index += 1;
    }
    blocks.push(block);
  }
  return blocks;
}

function parseTimed(text: string): ParsedCue[] {
  const blocks = blocksOf(text);
  const rolling = blocks.some((block) => block.lines.some((line) => HAS_INLINE_TS.test(line)));
  return rolling ? parseRolling(blocks) : parsePlain(blocks);
}

function parsePlain(blocks: RawBlock[]): ParsedCue[] {
  const cues: ParsedCue[] = [];
  for (const block of blocks) {
    const lines = block.lines.map(stripTags).filter((line) => line.length > 0);
    if (lines.length === 0 || block.end - block.start < MIN_CUE) continue;
    // Lines were broken for someone else's screen width; keep only breaks that mean something (a new speaker).
    const text = lines.reduce((acc, line) => (acc === '' ? line : /^[-–—♪]/.test(line) ? `${acc}\n${line}` : `${acc} ${line}`), '');
    const previous = cues[cues.length - 1];
    if (previous && previous.text === text && block.start - previous.end < 0.25) {
      previous.end = Math.max(previous.end, block.end);
      continue;
    }
    cues.push({ start: block.start, end: block.end, text, words: null });
  }
  return cues;
}

/**
 * YouTube auto-captions: the last line of each real cue is the new text,
 * with `<ts><c> word</c>` giving each word's start. The first word starts
 * with the cue. A word ends where the next begins; the last one where the
 * cue does. Hold cues (10 ms repeats) are skipped.
 */
function parseRolling(blocks: RawBlock[]): ParsedCue[] {
  const cues: ParsedCue[] = [];
  for (const block of blocks) {
    if (block.end - block.start < MIN_CUE) continue;
    const content = block.lines.filter((line) => line.trim().length > 0);
    const last = content[content.length - 1];
    if (!last) continue;
    const words: CaptionWord[] = [];
    // Split the line into [text, ts, text, ts, text...].
    const pieces = last.split(INLINE_TS_RE);
    let wordStart = block.start;
    for (let index = 0; index < pieces.length; index += 2) {
      const chunk = stripTags(pieces[index] ?? '');
      const nextTs = pieces[index + 1];
      for (const word of chunk.split(' ').filter((w) => w.length > 0)) words.push({ start: wordStart, end: wordStart, text: word });
      if (nextTs !== undefined) wordStart = parseTime(nextTs);
    }
    if (words.length === 0) continue;
    for (let index = 0; index < words.length; index += 1) {
      const next = words[index + 1];
      words[index]!.end = next ? Math.max(words[index]!.start, next.start) : block.end;
    }
    // Words sharing a start (untimed words inside a chunk) share the time evenly - never beyond what was measured.
    spreadTies(words);
    const text = words.map((word) => word.text).join(' ');
    const previous = cues[cues.length - 1];
    if (previous && previous.text === text) {
      previous.end = Math.max(previous.end, block.end);
      continue;
    }
    cues.push({ start: block.start, end: block.end, text, words });
  }
  // A rolling cue stays on screen until the next line appears.
  for (let index = 0; index < cues.length - 1; index += 1) {
    const cue = cues[index]!;
    const next = cues[index + 1]!;
    if (next.start > cue.end && next.start - cue.end < 1.5) cue.end = next.start;
    if (cue.end > next.start) cue.end = next.start;
    const lastWord = cue.words?.[cue.words.length - 1];
    if (lastWord && lastWord.end > cue.end) lastWord.end = cue.end;
  }
  return cues;
}

/**
 * Consecutive words with the same start and end measured only as a group:
 * each gets an equal share of that group's measured span, so the group's
 * total stays exactly what the source said.
 */
function spreadTies(words: CaptionWord[]): void {
  let index = 0;
  while (index < words.length) {
    let end = index;
    while (end + 1 < words.length && words[end + 1]!.start === words[index]!.start) end += 1;
    if (end > index) {
      const from = words[index]!.start;
      const to = words[end]!.end;
      const share = (to - from) / (end - index + 1);
      for (let k = index; k <= end; k += 1) {
        words[k]!.start = from + share * (k - index);
        words[k]!.end = from + share * (k - index + 1);
      }
    }
    index = end + 1;
  }
}

function parseTtml(text: string): ParsedCue[] {
  const cues: ParsedCue[] = [];
  const tickRate = Number(/ttp:tickRate="(\d+)"/.exec(text)?.[1] ?? 10_000_000);
  const time = (value: string): number => {
    if (/^\d+t$/.test(value)) return Number(value.slice(0, -1)) / tickRate;
    if (/^[\d.]+s$/.test(value)) return Number(value.slice(0, -1));
    if (/^[\d.]+ms$/.test(value)) return Number(value.slice(0, -2)) / 1000;
    return parseTime(value.replace(/:(\d+)$/, (match, frames: string) => (value.split(':').length === 4 ? `.${Math.round((Number(frames) / 30) * 1000)}` : match)));
  };
  const re = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const attrs = match[1] ?? '';
    const begin = /\bbegin="([^"]+)"/.exec(attrs)?.[1];
    const end = /\bend="([^"]+)"/.exec(attrs)?.[1];
    const dur = /\bdur="([^"]+)"/.exec(attrs)?.[1];
    if (!begin || (!end && !dur)) continue;
    const start = time(begin);
    const stop = end ? time(end) : start + time(dur!);
    const body = (match[2] ?? '').replace(/<br\s*\/?>/gi, '\n');
    const lines = body.split('\n').map(stripTags).filter((line) => line.length > 0);
    if (lines.length === 0) continue;
    cues.push({ start, end: stop, text: lines.join(' '), words: null });
  }
  return cues;
}

/**
 * YouTube timed text. srv1: `<text start="1.2" dur="2">` in seconds; srv2:
 * `<text t="1200" d="2000">` in milliseconds; srv3: `<p t d>` in milliseconds,
 * with words as `<s t="offset">` when the track is automatic.
 */
function parseSrv(text: string): ParsedCue[] {
  const cues: ParsedCue[] = [];
  const re = /<(p|text)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  const num = (attrs: string, name: string): number | null => {
    const value = new RegExp(`\\b${name}="([\\d.]+)"`).exec(attrs)?.[1];
    return value === undefined ? null : Number(value);
  };
  const clean = (value: string): string => decodeEntities(decodeEntities(value.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''))).replace(/\s+/g, ' ').trim();
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const attrs = match[2] ?? '';
    const body = match[3] ?? '';
    const seconds = num(attrs, 'start');
    const start = seconds ?? (num(attrs, 't') ?? NaN) / 1000;
    const duration = seconds !== null ? num(attrs, 'dur') ?? 0 : (num(attrs, 'd') ?? 0) / 1000;
    if (!Number.isFinite(start)) continue;
    const end = start + duration;
    const words: CaptionWord[] = [];
    const wordRe = /<s\b([^>]*)>([\s\S]*?)<\/s>/gi;
    let word: RegExpExecArray | null;
    while ((word = wordRe.exec(body)) !== null) {
      const value = clean(word[2] ?? '');
      if (!value) continue;
      const at = start + (num(word[1] ?? '', 't') ?? 0) / 1000;
      for (const part of value.split(' ')) words.push({ start: at, end: at, text: part });
    }
    const line = words.length > 0 ? words.map((entry) => entry.text).join(' ') : clean(body);
    if (!line) continue;
    for (let index = 0; index < words.length; index += 1) words[index]!.end = words[index + 1]?.start ?? end;
    if (words.length > 0) spreadTies(words);
    cues.push({ start, end, text: line, words: words.length > 1 ? words : null });
  }
  return cues;
}

function parseJson3(text: string): ParsedCue[] {
  let data: { events?: Array<{ tStartMs?: number; dDurationMs?: number; segs?: Array<{ utf8?: string; tOffsetMs?: number }>; aAppend?: number }> };
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    return [];
  }
  const cues: ParsedCue[] = [];
  for (const event of data.events ?? []) {
    if (!event.segs || event.aAppend || event.tStartMs === undefined) continue;
    const start = event.tStartMs / 1000;
    const end = (event.tStartMs + (event.dDurationMs ?? 0)) / 1000;
    const timed = event.segs.some((seg) => seg.tOffsetMs !== undefined);
    const words: CaptionWord[] = [];
    for (const seg of event.segs) {
      const value = (seg.utf8 ?? '').replace(/\n/g, ' ').trim();
      if (!value) continue;
      const at = start + (seg.tOffsetMs ?? 0) / 1000;
      for (const word of value.split(/\s+/)) words.push({ start: at, end: at, text: word });
    }
    if (words.length === 0) continue;
    for (let index = 0; index < words.length; index += 1) words[index]!.end = words[index + 1]?.start ?? end;
    spreadTies(words);
    cues.push({ start, end, text: words.map((word) => word.text).join(' '), words: timed ? words : null });
  }
  return cues;
}

/** Sorts, drops empties and absurd values, rounds to milliseconds, caps size. */
function finish(cues: ParsedCue[]): ParsedCue[] {
  const r = (t: number): number => Math.round(Math.max(0, t) * 1000) / 1000;
  return cues
    .filter((cue) => Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.end - cue.start >= MIN_CUE && cue.text.trim().length > 0)
    .sort((a, b) => a.start - b.start)
    .slice(0, MAX_CUES)
    .map((cue) => ({
      start: r(cue.start),
      end: r(cue.end),
      text: cue.text.trim().slice(0, MAX_CUE_TEXT),
      words: cue.words && cue.words.length > 0 ? cue.words.map((word) => ({ start: r(word.start), end: r(Math.max(word.start, word.end)), text: word.text })) : null,
    }));
}

/* ---------- Writing ---------- */

function stamp(seconds: number, comma: boolean): string {
  const totalMs = Math.round(Math.max(0, seconds) * 1000);
  const ms = totalMs % 1000;
  const total = (totalMs - ms) / 1000;
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}${comma ? ',' : '.'}${pad(ms, 3)}`;
}

export function writeSrt(cues: ReadonlyArray<{ start: number; end: number; text: string }>): string {
  return cues.map((cue, index) => `${index + 1}\n${stamp(cue.start, true)} --> ${stamp(cue.end, true)}\n${cue.text}\n`).join('\n');
}

export function writeVtt(cues: ReadonlyArray<{ start: number; end: number; text: string }>): string {
  return `WEBVTT\n\n${cues.map((cue) => `${stamp(cue.start, false)} --> ${stamp(cue.end, false)}\n${cue.text.replace(/-->/g, '→')}\n`).join('\n')}`;
}
