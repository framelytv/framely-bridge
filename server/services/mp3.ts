/**
 * MP3 of audio the page mixed, made by the Bridge's own FFmpeg.
 *
 * Browsers cannot encode MP3. The page mixes the sound itself and sends the Bridge a WAV; the WAV goes straight into
 * FFmpeg's stdin and the MP3 comes back from its stdout - no file is written, no path is involved, and the arguments
 * are fixed: WAV in (FFmpeg is told the format, so it opens nothing else), the first audio stream, no metadata, the
 * MP3 encoder this FFmpeg has, one of four bitrates. That bitrate is the only thing taken from the request.
 *
 * The MP3 is spooled to a temporary file rather than held (six hours at 320 kbit/s is most of a gigabyte) and sent back
 * once the WAV has all arrived - a browser reads the reply only after it has sent the request. One encode at a time (a
 * second gets "busy"), a size cap on what comes in and goes out, and a time limit while nothing moves.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { MAX_MP3_INPUT_BYTES, MP3_BITRATES } from '../../shared/bridge.js';
import { AppError } from '../lib/errors.js';
import { run } from '../lib/proc.js';
import { requireTool } from './deps.js';

/** Given up when neither side has moved for this long (a long file takes as long as it takes). */
const IDLE_MS = 2 * 60_000;
/** Six hours at 320 kbit/s is about 864 MB; this leaves room and stops a runaway. */
const MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;

let detected: Promise<string | null> | null = null;

/** The MP3 encoder this FFmpeg has (LAME, or Windows' own), or null: then the Bridge does not offer MP3. */
export function mp3Encoder(): Promise<string | null> {
  detected ??= (async () => {
    try {
      const tool = await requireTool('ffmpeg');
      const result = await run(tool.command, [...tool.args, '-hide_banner', '-encoders'], { timeoutMs: 10_000 });
      const listed = new Set(
        result.stdout
          .split(/\r?\n/)
          .map((line) => /^\s*A[A-Z.]{5}\s+(\S+)/.exec(line)?.[1])
          .filter((name): name is string => Boolean(name)),
      );
      return ['libmp3lame', ...(process.platform === 'win32' ? ['mp3_mf'] : [])].find((name) => listed.has(name)) ?? null;
    } catch {
      return null;
    }
  })();
  return detected;
}

/** For tests. */
export function resetMp3Detection(): void {
  detected = null;
}

export function isMp3Bitrate(value: number): value is (typeof MP3_BITRATES)[number] {
  return (MP3_BITRATES as readonly number[]).includes(value);
}

/** FFmpeg's arguments: nothing but the encoder (detected) and the bitrate (one of four) varies. */
export function mp3Args(encoder: string, bitrate: number): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-f', 'wav', '-i', 'pipe:0', '-map', '0:a:0', '-map_metadata', '-1', '-vn', '-c:a', encoder, '-b:a', `${bitrate}k`, '-f', 'mp3', 'pipe:1'];
}

/** A WAV file starts RIFF (or RF64, for large ones) ... WAVE. */
export function looksLikeWav(head: Buffer): boolean {
  if (head.length < 12) return false;
  const riff = head.toString('latin1', 0, 4);
  return (riff === 'RIFF' || riff === 'RF64') && head.toString('latin1', 8, 12) === 'WAVE';
}

let busy = false;

export interface Mp3File {
  path: string;
  bytes: number;
  /** Removes the file (once it has been sent, or not). */
  dispose(): Promise<void>;
}

/** Encodes the WAV read from `input` (a request body) to an MP3 in a temporary file. */
export async function encodeMp3(input: Readable, bitrate: number): Promise<Mp3File> {
  if (!isMp3Bitrate(bitrate)) throw new AppError(`The MP3 bitrate is one of ${MP3_BITRATES.join(', ')} kbit/s.`, { code: 'invalid-request', status: 400 });
  const encoder = await mp3Encoder();
  if (!encoder) throw new AppError('This Framely Bridge’s FFmpeg cannot make MP3s.', { code: 'not-available', status: 404 });
  if (busy) throw new AppError('Framely Bridge is already making an MP3. Try again when it has finished.', { code: 'busy', status: 429 });
  busy = true;
  const file = path.join(os.tmpdir(), `framely-mp3-${randomUUID()}.mp3`);
  const dispose = (): Promise<void> => fs.rm(file, { force: true }).catch(() => undefined);
  try {
    const tool = await requireTool('ffmpeg');
    const bytes = await new Promise<number>((resolve, reject) => {
      const child = spawn(tool.command, [...tool.args, ...mp3Args(encoder, bitrate)], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const out = createWriteStream(file, { flags: 'wx' });
      let outBytes = 0;
      let inBytes = 0;
      let head = Buffer.alloc(0);
      let checked = false;
      let failure: AppError | null = null;
      let stderr = '';
      const fail = (error: AppError): void => {
        if (failure) return;
        failure = error;
        input.unpipe?.();
        input.resume();
        child.kill();
      };
      let timer = setTimeout(() => undefined, 0);
      const moved = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => fail(new AppError('Making the MP3 stopped part way.', { code: 'timeout', status: 504 })), IDLE_MS);
      };
      moved();
      out.on('error', () => fail(new AppError('Framely Bridge could not write the MP3 (is the disk full?).', { code: 'write-failed', status: 500 })));
      // FFmpeg may stop reading early (a bad file); that is reported from its exit, not as a crash.
      child.stdin.on('error', () => undefined);
      child.stdout.on('data', (chunk: Buffer) => {
        outBytes += chunk.length;
        if (failure) return;
        if (outBytes > MAX_OUTPUT_BYTES) return fail(new AppError('The MP3 would be too large.', { code: 'too-large', status: 413 }));
        moved();
        if (!out.write(chunk)) {
          child.stdout.pause();
          out.once('drain', () => child.stdout.resume());
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      input.on('data', (chunk: Buffer) => {
        if (failure) return;
        inBytes += chunk.length;
        moved();
        if (inBytes > MAX_MP3_INPUT_BYTES) return fail(new AppError('That audio is too long to make into one MP3 here.', { code: 'too-large', status: 413 }));
        if (!checked) {
          head = Buffer.concat([head, chunk]);
          if (head.length < 12) return;
          checked = true;
          if (!looksLikeWav(head)) return fail(new AppError('That is not a WAV file.', { code: 'invalid-request', status: 400 }));
          chunk = head;
        }
        if (!child.stdin.write(chunk)) {
          input.pause();
          child.stdin.once('drain', () => input.resume());
        }
      });
      input.on('end', () => {
        if (!checked && !failure) fail(new AppError('That is not a WAV file.', { code: 'invalid-request', status: 400 }));
        child.stdin.end();
      });
      input.on('error', () => fail(new AppError('The audio did not arrive whole.', { code: 'aborted', status: 400 })));
      child.on('error', () => fail(new AppError('FFmpeg could not be started.', { code: 'tool-missing', status: 500 })));
      child.on('close', (code) => {
        clearTimeout(timer);
        if (!failure && (code !== 0 || outBytes === 0)) failure = new AppError('FFmpeg could not make an MP3 from that audio.', { code: 'encode-failed', status: 422, details: stderr.trim().slice(0, 500) });
        out.end(() => (failure ? reject(failure) : resolve(outBytes)));
      });
    });
    return { path: file, bytes, dispose };
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    busy = false;
  }
}
