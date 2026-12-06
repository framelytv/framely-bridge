/**
 * Re-encoding a source a browser cannot be relied on to decode (HEVC,
 * MPEG-4 Part 2, AC-3...) into H.264 + AAC in MP4 - the Bridge's only
 * transcode, and only when the import plan says so (shared/importPlan.ts).
 *
 * Which encoder is used depends on what this FFmpeg actually has. The
 * Windows and Linux builds carry Media Foundation (Windows; it uses the
 * GPU's encoder where there is one) and OpenH264 (everywhere, BSD-licensed,
 * no GPL); the macOS build is remux-only and has neither, so a macOS Bridge
 * reports `transcode: false` and imports such a source as it is. Hardware
 * encoders listed by `ffmpeg -encoders` (NVENC, QSV, AMF) are not tried:
 * being compiled in says nothing about the GPU being there, and Media
 * Foundation already reaches the hardware on Windows.
 *
 * Progress is FFmpeg's own (`-progress`, the output timestamp against the
 * source duration) - a real percentage, not an estimate. The output is a
 * normal MP4 with its index at the front, written to the job's workspace;
 * it is never streamed while being written (see importPlan.ts for why).
 */

import fs from 'node:fs/promises';
import { AppError } from '../lib/errors.js';
import { run, spawnProcess } from '../lib/proc.js';
import { requireTool } from './deps.js';

/** In order of preference, per platform. */
function candidates(): string[] {
  return process.platform === 'win32' ? ['h264_mf', 'libopenh264'] : ['libopenh264'];
}

let detected: Promise<string[]> | null = null;

/** The H.264 encoders this FFmpeg has, in the order they would be tried; empty when it cannot transcode. */
export function availableEncoders(): Promise<string[]> {
  detected ??= (async () => {
    try {
      const tool = await requireTool('ffmpeg');
      const result = await run(tool.command, [...tool.args, '-hide_banner', '-encoders'], { timeoutMs: 10_000 });
      const listed = new Set(
        result.stdout
          .split(/\r?\n/)
          .map((line) => /^\s*[A-Z.]{6}\s+(\S+)/.exec(line)?.[1])
          .filter((name): name is string => Boolean(name)),
      );
      // AAC is needed as well; every build here has FFmpeg's native encoder, but check rather than assume.
      if (!listed.has('aac')) return [];
      return candidates().filter((name) => listed.has(name));
    } catch {
      return [];
    }
  })();
  return detected;
}

/** For tests. */
export function resetEncoderDetection(): void {
  detected = null;
}

/** A bitrate fitting the frame: enough for editing, far below the source's own for most platforms. */
function bitrateFor(height: number | null): string {
  if (!height || height <= 480) return '2500k';
  if (height <= 720) return '5000k';
  if (height <= 1080) return '8000k';
  return '16000k';
}

export interface TranscodeOptions {
  input: string;
  output: string;
  /** Re-encode the video / the audio; whatever is portable already is copied. */
  video: boolean;
  audio: boolean;
  height: number | null;
  /** Seconds, for a real percentage; without it progress is indeterminate. */
  durationSec: number | null;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
  /** Scale so the shorter side is this many pixels (an editing copy); unset keeps the size. */
  shortSide?: number;
  /** Overrides the bitrate chosen from the height. */
  bitrate?: string;
  /** Drop frames above this rate (an editing copy needs no more than the timeline shows). */
  maxFps?: number;
}

/**
 * How an editing copy (a Bridge proxy) is made: H.264 with the shorter side at
 * `shortSide`, at most 30 fps, and the sound as AAC. The sound is always
 * re-encoded rather than copied: a copied Opus or Vorbis track muxes into MP4
 * but does not play in every browser (Safari), and the preview plays the
 * sound from this copy.
 */
export function proxyTranscodeOptions(input: string, output: string, durationSec: number | null, shortSide = 720): TranscodeOptions {
  return { input, output, video: true, audio: true, height: shortSide, shortSide, bitrate: '1800k', maxFps: 30, durationSec };
}

/** Transcodes with the first encoder that works; throws when none does. Returns the encoder used. */
export async function transcodeToEditable(options: TranscodeOptions): Promise<string> {
  const encoders = options.video ? await availableEncoders() : ['copy'];
  if (encoders.length === 0) throw new AppError('This Framely Bridge cannot convert this video.', { code: 'no-encoder', status: 422 });
  const tool = await requireTool('ffmpeg');
  let lastError = '';
  for (const encoder of encoders) {
    if (options.signal?.aborted) throw new AppError('Cancelled.', { code: 'cancelled', status: 499 });
    await fs.rm(options.output, { force: true }).catch(() => undefined);
    const side = options.shortSide;
    // The shorter side is scaled, so a portrait video gets the same treatment as a landscape one; never enlarged.
    const scale = side ? ['-vf', `scale='if(gt(iw,ih),-2,min(iw,${side}))':'if(gt(iw,ih),min(ih,${side}),-2)'`] : [];
    const fps = options.maxFps ? ['-fpsmax', String(options.maxFps)] : [];
    const video = encoder === 'copy' ? ['-c:v', 'copy'] : ['-c:v', encoder, '-b:v', options.bitrate ?? bitrateFor(options.height), '-pix_fmt', 'yuv420p', '-g', '60', ...scale, ...fps];
    const audio = options.audio ? ['-c:a', 'aac', '-b:a', '160k'] : ['-c:a', 'copy'];
    const args = [
      ...tool.args,
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-i',
      options.input,
      '-map',
      '0:v:0?',
      '-map',
      '0:a:0?',
      ...video,
      ...audio,
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      '-nostats',
      '-f',
      'mp4',
      options.output,
    ];
    let stderr = '';
    const handle = spawnProcess(tool.command, args, {
      signal: options.signal,
      onStdoutLine: (line) => {
        const match = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (match && options.durationSec && options.durationSec > 0) options.onProgress?.(Math.min(0.99, Number(match[1]) / 1_000_000 / options.durationSec));
      },
      onStderrLine: (line) => {
        stderr += `${line}\n`;
      },
    });
    const result = await handle.result;
    if (options.signal?.aborted) throw new AppError('Cancelled.', { code: 'cancelled', status: 499 });
    if (result.code === 0) return encoder;
    lastError = stderr.trim().split(/\r?\n/).slice(-3).join(' ');
  }
  throw new AppError('The video could not be converted into a format the editor can use.', { code: 'transcode-failed', status: 502, details: lastError.slice(0, 1500) });
}
