/**
 * Persisted settings, with validation of anything user-supplied: the tools (yt-dlp, FFmpeg), where files go, and how
 * imports and exports are made by default. An application built on this engine can keep its own settings in the same
 * file (`extendSettings`): its fields are normalised by its own rules and kept beside these.
 */

import os from 'node:os';
import {
  AUDIO_BITRATES,
  type AudioBitrate,
  type CutMode,
  type OutputFormat,
  type Settings,
} from '../../shared/bridgeTypes.js';
import { defaultOutputDir, defaultTempDir } from '../lib/paths.js';
import { JsonStore } from './store.js';

export const DEFAULT_FILENAME_TEMPLATE = '{title} {clip}';

/** An application's own settings, kept in the same file: its defaults and how it reads what is stored. */
export interface SettingsExtension {
  defaults(): Record<string, unknown>;
  normalize(input: Record<string, unknown>, base: Record<string, unknown>): Record<string, unknown>;
}

let extension: SettingsExtension | null = null;

/** Adds an application's settings to the engine's (before the settings are first read). */
export function extendSettings(next: SettingsExtension): void {
  extension = next;
}

export function defaultSettings(): Settings {
  return {
    ytDlpPath: null,
    ffmpegPath: null,
    ffprobePath: null,
    outputDir: defaultOutputDir(),
    defaultFormat: 'mp4',
    defaultQuality: 'best',
    defaultPreviewQuality: 'match',
    defaultAudioBitrate: 192,
    filenameTemplate: DEFAULT_FILENAME_TEMPLATE,
    maxConcurrentJobs: 1,
    tempDir: null,
    keepTempFiles: false,
    defaultCutMode: 'accurate',
    ...extension?.defaults(),
  };
}

const MAX_CONCURRENT = 4;

/**
 * Coerces arbitrary JSON into a valid Settings object. Unknown keys are
 * dropped and out-of-range values fall back to the default.
 */
export function normalizeSettings(raw: unknown, base: Settings = defaultSettings()): Settings {
  const input = (raw ?? {}) as Partial<Record<keyof Settings, unknown>>;
  return {
    ytDlpPath: optionalString(input.ytDlpPath, base.ytDlpPath),
    ffmpegPath: optionalString(input.ffmpegPath, base.ffmpegPath),
    ffprobePath: optionalString(input.ffprobePath, base.ffprobePath),
    outputDir: nonEmptyString(input.outputDir, base.outputDir),
    defaultFormat: oneOf<OutputFormat>(input.defaultFormat, ['mp4', 'webm', 'mp3'], base.defaultFormat),
    defaultQuality: nonEmptyString(input.defaultQuality, base.defaultQuality),
    defaultPreviewQuality: typeof input.defaultPreviewQuality === 'string' && /^(match|best|\d{3,4})$/.test(input.defaultPreviewQuality) ? input.defaultPreviewQuality : base.defaultPreviewQuality,
    defaultAudioBitrate: bitrate(input.defaultAudioBitrate, base.defaultAudioBitrate),
    filenameTemplate: nonEmptyString(input.filenameTemplate, base.filenameTemplate),
    maxConcurrentJobs: clampInt(input.maxConcurrentJobs, 1, MAX_CONCURRENT, base.maxConcurrentJobs),
    tempDir: optionalString(input.tempDir, base.tempDir),
    keepTempFiles: boolish(input.keepTempFiles, base.keepTempFiles),
    defaultCutMode: oneOf<CutMode>(input.defaultCutMode, ['accurate', 'fast'], base.defaultCutMode),
    ...extension?.normalize(input as Record<string, unknown>, base as unknown as Record<string, unknown>),
  };
}

const store = new JsonStore<Settings>('settings.json', defaultSettings, (raw, fallback) =>
  normalizeSettings(raw, fallback),
);

export function getSettings(): Settings {
  return store.read();
}

export function saveSettings(patch: unknown): Settings {
  return store.update((current) => normalizeSettings({ ...current, ...(patch as object) }, current));
}

export function settingsFilePath(): string {
  return store.path;
}

export function flushSettings(): void {
  store.flush();
}

/** Temp root actually in use, honouring the override when one is configured. */
export function effectiveTempDir(settings: Settings = getSettings()): string {
  const configured = settings.tempDir?.trim();
  return configured && configured.length > 0 ? configured : defaultTempDir();
}

/** Concurrency is capped by both the setting and the machine's core count. */
export function effectiveConcurrency(settings: Settings = getSettings()): number {
  const cores = Math.max(1, os.cpus().length);
  return Math.max(1, Math.min(settings.maxConcurrentJobs, MAX_CONCURRENT, cores));
}

function optionalString(value: unknown, fallback: string | null): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nonEmptyString(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function bitrate(value: unknown, fallback: AudioBitrate): AudioBitrate {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return (AUDIO_BITRATES as readonly number[]).includes(parsed) ? (parsed as AudioBitrate) : fallback;
}

export function boolish(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}
