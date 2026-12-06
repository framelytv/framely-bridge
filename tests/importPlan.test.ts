/**
 * The import planner: which of the three paths a source takes, decided from
 * its real codecs, container and protocol. Each case is a shape a platform
 * actually serves (measured under the import policy), plus the ones no platform reliably provides
 * a live sample of (AV1, HEVC, MPEG-4 Part 2, AC-3).
 */

import { describe, expect, it } from 'vitest';
import { audioCodecOf, describePlan, planImport, selectedFormatOf, videoCodecOf, type SelectedFormat } from '../shared/importPlan.js';

const format = (overrides: Partial<SelectedFormat>): SelectedFormat => ({ formatId: 'x', ext: 'mp4', vcodec: null, acodec: null, protocol: 'https', width: null, height: null, fps: null, bytes: null, ...overrides });

describe('codec families', () => {
  it('reads yt-dlp codec strings, not extensions', () => {
    expect(videoCodecOf('avc1.64002a')).toBe('h264');
    expect(videoCodecOf('h264')).toBe('h264');
    expect(videoCodecOf('vp09.00.40.08')).toBe('vp9');
    expect(videoCodecOf('vp9')).toBe('vp9');
    expect(videoCodecOf('av01.0.08M.08')).toBe('av1');
    expect(videoCodecOf('hev1.1.6.L120.90')).toBe('hevc');
    expect(videoCodecOf('hvc1.1.6.L93.B0')).toBe('hevc');
    expect(videoCodecOf('bytevc1')).toBe('hevc');
    expect(videoCodecOf('mp4v.20.9')).toBe('other');
    expect(videoCodecOf('none')).toBe('none');
    expect(videoCodecOf(null)).toBe('unknown');
    expect(audioCodecOf('mp4a.40.2')).toBe('aac');
    expect(audioCodecOf('opus')).toBe('opus');
    expect(audioCodecOf('ac-3')).toBe('other');
    expect(audioCodecOf('ec-3')).toBe('other');
    expect(audioCodecOf('none')).toBe('none');
  });

  it('tells MP3-in-MP4 from AAC, though both start with mp4a', () => {
    expect(audioCodecOf('mp4a.40.34')).toBe('mp3');
    expect(audioCodecOf('mp4a.6b')).toBe('mp3');
    expect(audioCodecOf('mp4a.40.5')).toBe('aac');
  });
});

describe('path A: direct', () => {
  it('a progressive MP4 with H.264 and AAC (TikTok, as served) needs nothing, and streams to the page', () => {
    const plan = planImport([format({ ext: 'mp4', vcodec: 'h264', acodec: 'aac', height: 540, fps: 30, bytes: 3_200_000 })], true);
    expect(plan.path).toBe('direct');
    expect(plan.delivery).toBe('stream');
    expect(plan.transcode).toBeNull();
    expect(plan.concurrentFragments).toBe(1);
    expect(plan.expectedBytes).toBe(3_200_000);
  });

  it('is not direct when the MP4 arrives in segments, or is not H.264/AAC', () => {
    expect(planImport([format({ ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a.40.2', protocol: 'm3u8_native' })], true).path).toBe('remux');
    expect(planImport([format({ ext: 'mp4', vcodec: 'av01.0.08M.08', acodec: 'mp4a.40.2' })], true).path).toBe('remux');
    expect(planImport([format({ ext: 'webm', vcodec: 'vp9', acodec: 'opus' })], true).path).toBe('remux');
  });
});

describe('path B: remux (stream copy, never a re-encode)', () => {
  it('YouTube 1080p: separate H.264 video and AAC audio', () => {
    const plan = planImport([format({ formatId: '299', ext: 'mp4', vcodec: 'avc1.64002a', acodec: 'none', height: 1080, fps: 60, bytes: 245_700_000 }), format({ formatId: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', bytes: 9_800_000 })], true);
    expect(plan.path).toBe('remux');
    expect(plan.delivery).toBe('file');
    expect(plan.separateStreams).toBe(true);
    expect(plan.transcode).toBeNull();
    expect(plan.expectedBytes).toBe(255_500_000);
    expect(plan.concurrentFragments).toBe(1);
  });

  it('a YouTube Short served as VP9 + AAC: copied, not converted', () => {
    const plan = planImport([format({ ext: 'webm', vcodec: 'vp9', acodec: 'none' }), format({ ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' })], true);
    expect(plan.path).toBe('remux');
    expect(plan.video).toBe('vp9');
  });

  it('AV1 is copied too: every browser Framely supports decodes it', () => {
    expect(planImport([format({ ext: 'mp4', vcodec: 'av01.0.08M.08', acodec: 'none' }), format({ ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' })], true).path).toBe('remux');
  });

  it('X over HLS: segments, fetched four at a time', () => {
    const plan = planImport([format({ ext: 'mp4', vcodec: 'avc1.640032', acodec: 'none', protocol: 'm3u8_native' }), format({ ext: 'mp4', vcodec: 'none', acodec: 'mp4a.40.2', protocol: 'm3u8_native' })], true);
    expect(plan.path).toBe('remux');
    expect(plan.fragmented).toBe(true);
    expect(plan.concurrentFragments).toBe(4);
  });

  it('X as actually served: an audio stream that does not declare its codec is still audio - and is copied, not re-encoded on a guess', () => {
    // yt-dlp reports X's HLS audio as vcodec "none", acodec null.
    const plan = planImport([format({ ext: 'mp4', vcodec: 'avc1.640032', acodec: 'none', protocol: 'm3u8_native' }), format({ ext: 'mp4', vcodec: 'none', acodec: null, protocol: 'm3u8_native' })], true);
    expect(plan.audio).toBe('unknown');
    expect(plan.path).toBe('remux');
    expect(plan.transcode).toBeNull();
    expect(describePlan(plan)).toContain('H264/undeclared');
  });

  it('an undeclared codec is never streamed, even in an otherwise ideal MP4', () => {
    const plan = planImport([format({ ext: 'mp4', vcodec: null, acodec: 'aac' })], true);
    expect(plan.video).toBe('unknown');
    expect(plan.delivery).toBe('file');
    expect(plan.path).toBe('remux');
  });

  it('an unknown size is left unknown', () => {
    expect(planImport([format({ vcodec: 'h264', acodec: 'aac', bytes: null })], true).expectedBytes).toBeNull();
  });
});

describe('path C: transcode, only for what browsers cannot be relied on to play', () => {
  it('HEVC video is re-encoded; AAC audio alongside is left alone', () => {
    const plan = planImport([format({ ext: 'mp4', vcodec: 'hev1.1.6.L120.90', acodec: 'mp4a.40.2', height: 1080 })], true);
    expect(plan.path).toBe('transcode');
    expect(plan.delivery).toBe('file');
    expect(plan.transcode).toEqual({ video: true, audio: false });
    expect(plan.warning).toBeNull();
  });

  it('AC-3 audio with H.264 video: only the audio is re-encoded', () => {
    expect(planImport([format({ vcodec: 'avc1', acodec: 'ac-3' })], true).transcode).toEqual({ video: false, audio: true });
  });

  it('MPEG-4 Part 2 video (an old codec browsers do not play)', () => {
    expect(planImport([format({ vcodec: 'mp4v.20.9', acodec: 'mp4a.40.2' })], true).path).toBe('transcode');
  });

  it('without an encoder (the macOS remux-only build): imported as it is, and said so', () => {
    const plan = planImport([format({ ext: 'mp4', vcodec: 'hev1.1.6.L120.90', acodec: 'mp4a.40.2' })], false);
    expect(plan.path).not.toBe('transcode');
    expect(plan.transcode).toBeNull();
    expect(plan.delivery).toBe('file');
    expect(plan.warning).toMatch(/HEVC/);
  });
});

describe('the reliable fallback', () => {
  it('a selection that reported no formats is handled the reliable way', () => {
    const plan = planImport([], true);
    expect(plan.path).toBe('remux');
    expect(plan.delivery).toBe('file');
  });

  it('nothing but direct ever streams', () => {
    const shapes: SelectedFormat[][] = [
      [format({ vcodec: 'h264', acodec: 'none' }), format({ ext: 'm4a', vcodec: 'none', acodec: 'aac' })],
      [format({ vcodec: 'hevc', acodec: 'aac' })],
      [format({ ext: 'webm', vcodec: 'vp9', acodec: 'opus' })],
      [format({ vcodec: 'h264', acodec: 'aac', protocol: 'm3u8_native' })],
      [],
    ];
    for (const shape of shapes) {
      for (const canTranscode of [true, false]) expect(planImport(shape, canTranscode).delivery).toBe('file');
    }
  });
});

describe('reading and describing', () => {
  it('reads yt-dlp format fields', () => {
    expect(selectedFormatOf({ format_id: '299', ext: 'MP4', vcodec: 'avc1', acodec: 'none', protocol: 'https', height: 1080, width: 1920, fps: 60, filesize_approx: 10 })).toEqual({ formatId: '299', ext: 'mp4', vcodec: 'avc1', acodec: 'none', protocol: 'https', width: 1920, height: 1080, fps: 60, bytes: 10 });
  });

  it('describes a plan in one line for diagnostics', () => {
    const line = describePlan(planImport([format({ vcodec: 'h264', acodec: 'aac', height: 1080, fps: 30 })], true));
    expect(line).toContain('Direct');
    expect(line).toContain('H264/AAC');
    expect(line).toContain('1080p30');
    expect(line).toContain('streamed to the page');
  });
});
