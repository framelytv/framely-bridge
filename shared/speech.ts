/**
 * Speech-to-text in Framely Bridge - optional, local, and only when asked.
 *
 * The Bridge carries whisper.cpp's command-line program (bridge/tools.json, verified like yt-dlp and FFmpeg). The speech
 * model it needs is not part of the installer: it is downloaded by the Bridge only when the person adds speech-to-text,
 * from the address pinned here, checked against its SHA-256 before it is used, and kept in the Bridge's local data
 * folder until they remove it. The browser sends the Bridge a video's sound (16 kHz mono WAV); the Bridge runs Whisper on
 * this computer and answers with captions timed word by word. Nothing leaves the computer.
 *
 * This file is what both sides agree on: the models, the languages, the job, and turning Whisper's output into
 * captions - words grouped into readable lines, every word's measured time kept.
 */

import type { CaptionWord } from './bridgeTypes.js';

/** Hugging Face's whisper.cpp model repository, at a fixed revision: a file is never taken from a moving branch. */
const MODEL_REVISION = '5359861c739e955e79d9a303bcbc70fb988958b1';
const modelUrl = (file: string): string => `https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/${file}`;

export type SpeechModelId = 'base' | 'small';

export interface SpeechModel {
  id: SpeechModelId;
  name: string;
  /** One line: what choosing it means. */
  summary: string;
  file: string;
  url: string;
  sha256: string;
  bytes: number;
}

export const SPEECH_MODELS: readonly SpeechModel[] = [
  {
    id: 'base',
    name: 'Standard',
    summary: 'Whisper base: quick on most computers, good for clear speech. 148 MB.',
    file: 'ggml-base.bin',
    url: modelUrl('ggml-base.bin'),
    sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
    bytes: 147_951_465,
  },
  {
    id: 'small',
    name: 'More accurate',
    summary: 'Whisper small: better with accents, noise and quieter speech; slower than Standard. 488 MB.',
    file: 'ggml-small.bin',
    url: modelUrl('ggml-small.bin'),
    sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b',
    bytes: 487_601_967,
  },
];

export const speechModel = (id: string): SpeechModel | null => SPEECH_MODELS.find((model) => model.id === id) ?? null;

/** Languages offered by name (Whisper knows about a hundred; these are the ones listed), and `auto`: Whisper's own detection. */
export const SPEECH_LANGUAGES: ReadonlyArray<[string, string]> = [
  ['auto', 'Detect the language'],
  ['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['pt', 'Portuguese'],
  ['nl', 'Dutch'], ['pl', 'Polish'], ['tr', 'Turkish'], ['ru', 'Russian'], ['uk', 'Ukrainian'], ['ar', 'Arabic'],
  ['hi', 'Hindi'], ['ur', 'Urdu'], ['bn', 'Bengali'], ['fa', 'Persian'], ['he', 'Hebrew'], ['zh', 'Chinese'],
  ['ja', 'Japanese'], ['ko', 'Korean'], ['vi', 'Vietnamese'], ['th', 'Thai'], ['id', 'Indonesian'], ['ms', 'Malay'],
  ['sv', 'Swedish'], ['da', 'Danish'], ['no', 'Norwegian'], ['fi', 'Finnish'], ['el', 'Greek'], ['cs', 'Czech'],
  ['ro', 'Romanian'], ['hu', 'Hungarian'], ['sw', 'Swahili'], ['tl', 'Tagalog'],
];
export const isSpeechLanguage = (code: string): boolean => SPEECH_LANGUAGES.some(([id]) => id === code);
export const speechLanguageName = (code: string | null): string => SPEECH_LANGUAGES.find(([id]) => id === code)?.[1] ?? code ?? 'Unknown';

/** The sound the Bridge takes: 16 kHz, one channel, 16-bit PCM WAV - what Whisper reads. Six hours at most. */
export const SPEECH_SAMPLE_RATE = 16_000;
export const MAX_SPEECH_INPUT_BYTES = 6 * 3600 * SPEECH_SAMPLE_RATE * 2 + 1024;

/* ---------- What the Bridge reports ---------- */

export interface SpeechModelState {
  id: SpeechModelId;
  name: string;
  summary: string;
  bytes: number;
  installed: boolean;
}

export interface SpeechStatus {
  /** Whether this Bridge carries Whisper at all (an older one, or a development one without it, does not). */
  available: boolean;
  /** Why not, when it is not. */
  reason: string | null;
  models: SpeechModelState[];
  /** A model being downloaded now. */
  installing: { model: SpeechModelId; receivedBytes: number; totalBytes: number } | null;
  /** The last download's failure, said once. */
  installError: string | null;
}

export type TranscriptionStatus = 'queued' | 'transcribing' | 'complete' | 'failed' | 'cancelled';

export interface TranscriptionJob {
  id: string;
  status: TranscriptionStatus;
  /** 0..1, from Whisper's own progress report. */
  progress: number;
  error: string | null;
}

export interface TranscriptionCue {
  start: number;
  end: number;
  text: string;
  words: CaptionWord[];
}

export interface TranscriptionResult {
  /** The language Whisper heard (the one asked for, or the one it detected). */
  language: string | null;
  model: SpeechModelId;
  /** Each word's measured time; null where what wrote it down measured only whole stretches (the browser's own Whisper). */
  cues: Array<Omit<TranscriptionCue, 'words'> & { words: CaptionWord[] | null }>;
}

/* ---------- Whisper's output, as captions ---------- */

interface WhisperToken {
  text?: unknown;
  offsets?: { from?: unknown; to?: unknown };
}

interface WhisperSegment {
  text?: unknown;
  offsets?: { from?: unknown; to?: unknown };
  tokens?: WhisperToken[];
}

/** The words of whisper.cpp's full JSON output (`-ojf`): tokens joined into words (a token starting with a space starts one), special tokens left out. */
export function whisperWords(json: unknown): { language: string | null; words: CaptionWord[] } {
  const root = json && typeof json === 'object' ? (json as { result?: { language?: unknown }; transcription?: unknown }) : {};
  const language = typeof root.result?.language === 'string' ? root.result.language : null;
  const segments = Array.isArray(root.transcription) ? (root.transcription as WhisperSegment[]) : [];
  const words: CaptionWord[] = [];
  const ms = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value / 1000 : null);
  for (const segment of segments) {
    let current: { text: string; start: number; end: number } | null = null;
    const flush = (): void => {
      const text = current?.text.trim();
      if (current && text) words.push({ text, start: round3(current.start), end: round3(Math.max(current.start, current.end)) });
      current = null;
    };
    for (const token of segment.tokens ?? []) {
      const text = typeof token.text === 'string' ? token.text : '';
      // [_BEG_], [_TT_123], [_SOT_] and the like: Whisper's own markers, not words.
      if (!text || /^\s*\[_[A-Z]+_?\d*\]\s*$/.test(text) || /^\s*\[_/.test(text)) continue;
      const from = ms(token.offsets?.from);
      const to = ms(token.offsets?.to);
      if (from === null || to === null) continue;
      if (!current || /^\s/.test(text)) {
        flush();
        current = { text: text.trimStart(), start: from, end: to };
      } else {
        current.text += text;
        current.end = to;
      }
    }
    flush();
  }
  return { language, words: words.filter((word) => /\S/.test(word.text)) };
}

/** Captions this long at most - two comfortable lines, and as long as a caption should stay up. */
const MAX_CUE_CHARS = 84;
const MAX_CUE_SECONDS = 6;
/** A pause this long between words starts a new caption. */
const PAUSE_BREAK = 0.8;

/**
 * Words grouped into captions a person can read: a new caption after a sentence ends, at a pause, or before it grows
 * past two lines or six seconds (preferring to break after a comma). Every caption's text is exactly its words, so
 * the word timings stay usable; times are the words' own.
 */
export function captionsFromWords(words: readonly CaptionWord[]): TranscriptionCue[] {
  const cues: TranscriptionCue[] = [];
  let line: CaptionWord[] = [];
  const close = (): void => {
    if (!line.length) return;
    cues.push({ start: line[0]!.start, end: Math.max(line[line.length - 1]!.end, line[0]!.start + 0.2), text: line.map((word) => word.text).join(' '), words: line });
    line = [];
  };
  for (const word of words) {
    const last = line[line.length - 1];
    if (last) {
      const chars = line.reduce((sum, item) => sum + item.text.length + 1, 0) + word.text.length;
      const seconds = word.end - line[0]!.start;
      if (word.start - last.end >= PAUSE_BREAK || chars > MAX_CUE_CHARS || seconds > MAX_CUE_SECONDS) {
        // Too long: break after the last comma in the second half of the line, where there is one.
        const comma = line.findLastIndex((item, index) => index >= line.length / 2 && /[,;:]$/.test(item.text));
        if ((chars > MAX_CUE_CHARS || seconds > MAX_CUE_SECONDS) && comma >= 0 && comma < line.length - 1) {
          const rest = line.slice(comma + 1);
          line = line.slice(0, comma + 1);
          close();
          line = rest;
        } else close();
      }
    }
    line.push(word);
    if (/[.!?…]["”’)\]]*$/.test(word.text)) close();
  }
  close();
  return cues;
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

/* ---------- The WAV the browser sends ---------- */

/** A 16 kHz mono 16-bit PCM WAV of `samples` (-1..1): the header Whisper reads, then the samples. */
export function speechWav(samples: Float32Array): Uint8Array {
  const data = samples.length * 2;
  const buffer = new ArrayBuffer(44 + data);
  const view = new DataView(buffer);
  const text = (at: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(at + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + data, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SPEECH_SAMPLE_RATE, true);
  view.setUint32(28, SPEECH_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, data, true);
  for (let i = 0; i < samples.length; i += 1) view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i]!)) * 0x7fff, true);
  return new Uint8Array(buffer);
}

/** Whether a WAV header is the one the Bridge takes (16 kHz, mono, 16-bit PCM). */
export function isSpeechWav(head: Uint8Array): boolean {
  if (head.length < 44) return false;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const tag = (at: number): string => String.fromCharCode(head[at]!, head[at + 1]!, head[at + 2]!, head[at + 3]!);
  return tag(0) === 'RIFF' && tag(8) === 'WAVE' && tag(12) === 'fmt ' && view.getUint16(20, true) === 1 && view.getUint16(22, true) === 1 && view.getUint32(24, true) === SPEECH_SAMPLE_RATE && view.getUint16(34, true) === 16;
}
