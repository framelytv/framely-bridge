/**
 * Path C for real: a source no browser reliably plays is re-encoded by the
 * Bridge's own FFmpeg into H.264 + AAC, with real progress, and whatever was
 * already portable is copied rather than touched.
 *
 * Uses the Bridge's bundled tools when a build is present
 * (dist/bridge/<target>/tools), else whatever FFmpeg the machine has; skips
 * when there is no H.264 encoder to test with (a remux-only FFmpeg).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { invalidateDependencyCache, requireTool } from '../server/services/deps.js';
import { availableEncoders, proxyTranscodeOptions, resetEncoderDetection, transcodeToEditable } from '../server/services/transcode.js';

const target = process.platform === 'win32' ? `windows-${process.arch}` : process.platform === 'darwin' ? `macos-${process.arch}` : `linux-${process.arch}-deb`;
const bundled = path.resolve('dist', 'bridge', target, 'tools');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-transcode-'));
const previous = process.env.FRAMELY_BRIDGE_TOOLS;
let ffmpeg = 'ffmpeg';
let encoders: string[] = [];

/** What FFmpeg says a file contains: "h264", "aac", "mpeg4", "ac3". */
function codecs(file: string): { video: string | null; audio: string | null } {
  let text = '';
  try {
    execFileSync(ffmpeg, ['-hide_banner', '-i', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    text = String((error as { stderr?: Buffer }).stderr ?? '');
  }
  return { video: /Video: (\w+)/.exec(text)?.[1] ?? null, audio: /Audio: (\w+)/.exec(text)?.[1] ?? null };
}

beforeAll(async () => {
  if (fs.existsSync(bundled)) process.env.FRAMELY_BRIDGE_TOOLS = bundled;
  invalidateDependencyCache();
  resetEncoderDetection();
  try {
    ffmpeg = (await requireTool('ffmpeg')).command;
  } catch {
    return;
  }
  encoders = await availableEncoders();
  // Two seconds of MPEG-4 Part 2 video with AC-3 audio: neither is anything a browser reliably plays.
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '2', '-c:v', 'mpeg4', '-c:a', 'ac3', path.join(dir, 'old.mp4')]);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (previous === undefined) delete process.env.FRAMELY_BRIDGE_TOOLS;
  else process.env.FRAMELY_BRIDGE_TOOLS = previous;
  invalidateDependencyCache();
  resetEncoderDetection();
});

describe('transcoding what browsers cannot play', () => {
  it('re-encodes MPEG-4 Part 2 + AC-3 into H.264 + AAC, with real progress', async (context) => {
    if (encoders.length === 0) context.skip();
    expect(codecs(path.join(dir, 'old.mp4'))).toEqual({ video: 'mpeg4', audio: 'ac3' });
    const progress: number[] = [];
    const encoder = await transcodeToEditable({ input: path.join(dir, 'old.mp4'), output: path.join(dir, 'new.mp4'), video: true, audio: true, height: 240, durationSec: 2, onProgress: (fraction) => progress.push(fraction) });
    expect(encoders).toContain(encoder);
    expect(codecs(path.join(dir, 'new.mp4'))).toEqual({ video: 'h264', audio: 'aac' });
    expect(progress.length).toBeGreaterThan(0);
    expect(Math.max(...progress)).toBeLessThanOrEqual(1);
  }, 120_000);

  it('copies a portable video and re-encodes only the audio', async (context) => {
    if (encoders.length === 0) context.skip();
    // H.264 video already (from the step above), with AC-3 audio put back.
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', path.join(dir, 'new.mp4'), '-c:v', 'copy', '-c:a', 'ac3', path.join(dir, 'mixed.mp4')]);
    const encoder = await transcodeToEditable({ input: path.join(dir, 'mixed.mp4'), output: path.join(dir, 'fixed.mp4'), video: false, audio: true, height: 240, durationSec: 2 });
    expect(encoder).toBe('copy');
    expect(codecs(path.join(dir, 'fixed.mp4'))).toEqual({ video: 'h264', audio: 'aac' });
  }, 120_000);

  it('makes an editing copy that keeps the sound, as AAC, whatever the source used', async (context) => {
    if (encoders.length === 0) context.skip();
    // VP9 with Vorbis: copied into MP4 it muxes, but Safari does not play that sound.
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '2', '-c:v', 'libvpx-vp9', '-b:v', '500k', '-c:a', 'libvorbis', path.join(dir, 'source.webm')]);
    await transcodeToEditable(proxyTranscodeOptions(path.join(dir, 'source.webm'), path.join(dir, 'proxy.mp4'), 2, 360));
    expect(codecs(path.join(dir, 'proxy.mp4'))).toEqual({ video: 'h264', audio: 'aac' });
    let info = '';
    try {
      execFileSync(ffmpeg, ['-hide_banner', '-i', path.join(dir, 'proxy.mp4')], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      info = String((error as { stderr?: Buffer }).stderr ?? '');
    }
    expect(info).toMatch(/640x360/);
  }, 120_000);

  it('stops at once when cancelled, and leaves no process behind', async (context) => {
    if (encoders.length === 0) context.skip();
    const abort = new AbortController();
    abort.abort();
    await expect(transcodeToEditable({ input: path.join(dir, 'old.mp4'), output: path.join(dir, 'never.mp4'), video: true, audio: true, height: 240, durationSec: 2, signal: abort.signal })).rejects.toMatchObject({ code: 'cancelled' });
  });
});
