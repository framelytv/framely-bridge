import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildClipArgs, canStreamCopy } from '../server/services/ffmpeg.js';
import type { SelectedStream } from '../server/services/ytdlp.js';

const videoStream: SelectedStream = {
  url: 'https://example.invalid/video.mp4',
  ext: 'mp4',
  vcodec: 'avc1.640028',
  acodec: null,
  height: 1080,
  fps: 60,
  formatId: '137',
  filesize: 48_000_000,
};

const audioStream: SelectedStream = {
  url: 'https://example.invalid/audio.m4a',
  ext: 'm4a',
  vcodec: null,
  acodec: 'mp4a.40.2',
  height: null,
  fps: null,
  formatId: '140',
  filesize: 3_500_000,
};

/** Index of the nth occurrence of a flag. */
function indexes(args: string[], flag: string): number[] {
  return args.reduce<number[]>((found, value, index) => {
    if (value === flag) found.push(index);
    return found;
  }, []);
}

describe('buildClipArgs', () => {
  const base = {
    video: videoStream,
    audio: audioStream,
    start: 83.45,
    duration: 83.675,
    container: 'mp4' as const,
    cutMode: 'accurate' as const,
    outputPath: 'C:\\out\\clip.mp4',
  };

  it('seeks each input before opening it, so only the clip is transferred', () => {
    const args = buildClipArgs(base);
    const seeks = indexes(args, '-ss');
    const inputs = indexes(args, '-i');
    expect(seeks).toHaveLength(2);
    expect(inputs).toHaveLength(2);
    // Every -ss must come before its corresponding -i.
    expect(seeks[0]!).toBeLessThan(inputs[0]!);
    expect(seeks[1]!).toBeLessThan(inputs[1]!);
    expect(args[seeks[0]! + 1]).toBe('83.450');
  });

  it('limits the output to the clip duration', () => {
    const args = buildClipArgs(base);
    const index = args.indexOf('-t');
    expect(index).toBeGreaterThan(-1);
    expect(args[index + 1]).toBe('83.675');
  });

  it('maps video from the first input and audio from the second', () => {
    const args = buildClipArgs(base);
    expect(args).toContain('0:v:0');
    expect(args).toContain('1:a:0');
  });

  it('takes optional audio from the same input for a progressive stream', () => {
    const args = buildClipArgs({ ...base, audio: null });
    expect(args).toContain('0:a:0?');
    expect(indexes(args, '-i')).toHaveLength(1);
  });

  it('re-encodes in accurate mode so the cut lands on the exact timestamps', () => {
    const args = buildClipArgs(base);
    expect(args).toContain('libx264');
    expect(args).toContain('aac');
    expect(args).not.toContain('copy');
    expect(args).toContain('+faststart');
  });

  it('copies streams in fast mode when the codecs fit the container', () => {
    const args = buildClipArgs({ ...base, cutMode: 'fast' });
    expect(args).toContain('copy');
    expect(args).not.toContain('libx264');
  });

  it('re-encodes anyway when fast mode would produce an invalid file', () => {
    const args = buildClipArgs({
      ...base,
      cutMode: 'fast',
      container: 'webm',
      // avc1 cannot be copied into WebM.
    });
    expect(args).toContain('libvpx-vp9');
    expect(args).not.toContain('copy');
  });

  it('adds reconnect options for remote inputs only', () => {
    expect(buildClipArgs(base)).toContain('-reconnect');
    const local = buildClipArgs({
      ...base,
      video: { localPath: 'C:\\temp\\source.mp4' },
      audio: null,
    });
    expect(local).not.toContain('-reconnect');
    expect(local).toContain('C:\\temp\\source.mp4');
  });

  it('omits the seek when the clip starts at zero', () => {
    const args = buildClipArgs({ ...base, start: 0, audio: null });
    expect(args).not.toContain('-ss');
  });

  it('writes the output path last and never uses a shell', () => {
    const args = buildClipArgs(base);
    expect(args.at(-1)).toBe('C:\\out\\clip.mp4');
    // Arguments are passed as an array, so nothing needs shell quoting.
    expect(args.some((arg) => arg.includes('&&') || arg.includes('|'))).toBe(false);
  });

  it('reports progress on stdout so the job can track it', () => {
    expect(buildClipArgs(base)).toContain('-progress');
  });
});

describe('buildClipArgs for MP3', () => {
  const audioOnly: SelectedStream = { ...audioStream, url: 'https://example.invalid/best.m4a' };

  it('drops the picture and encodes with LAME at the chosen bitrate', () => {
    const args = buildClipArgs({
      video: audioOnly,
      audio: null,
      start: 12,
      duration: 30,
      container: 'mp3',
      cutMode: 'accurate',
      audioBitrate: 320,
      outputPath: 'C:\\out\\song.mp3',
    });
    expect(args).toContain('-vn');
    expect(args).toContain('libmp3lame');
    expect(args[args.indexOf('-b:a') + 1]).toBe('320k');
    expect(args).toContain('0:a:0');
    expect(args).not.toContain('libx264');
    expect(args.at(-1)).toBe('C:\\out\\song.mp3');
  });

  it('ignores captions for audio output', () => {
    const args = buildClipArgs({
      video: audioOnly,
      audio: null,
      start: 0,
      duration: null,
      container: 'mp3',
      cutMode: 'accurate',
      audioBitrate: 128,
      captions: { path: 'C:\\tmp\\job\\captions.srt', mode: 'burn', style: 'FontSize=22' },
      outputPath: 'C:\\out\\song.mp3',
    });
    expect(args.some((arg) => arg.includes('subtitles='))).toBe(false);
    expect(args).not.toContain('-t');
  });
});

describe('buildClipArgs with captions', () => {
  const base = {
    video: videoStream,
    audio: audioStream,
    start: 5,
    duration: 10,
    container: 'mp4' as const,
    cutMode: 'fast' as const,
    outputPath: 'C:\\out\\clip.mp4',
  };

  it('burns in with the subtitles filter, forcing a re-encode even in fast mode', () => {
    const args = buildClipArgs({
      ...base,
      // A path of the machine running the test: the filter keeps only the file name, by that system's own rules.
      captions: { path: path.join(os.tmpdir(), 'job', 'captions.srt'), mode: 'burn', style: 'FontSize=22,Alignment=2' },
    });
    const filter = args[args.indexOf('-vf') + 1];
    // A bare filename: ffmpeg is run inside the caption's directory instead of
    // escaping a Windows path inside a filtergraph.
    expect(filter).toBe("subtitles=captions.srt:force_style='FontSize=22,Alignment=2'");
    expect(args).toContain('libx264');
    expect(args).not.toContain('copy');
    expect(args).toContain('-sn');
  });

  it('embeds as a third input mapped to a mov_text track, keeping stream copy', () => {
    const args = buildClipArgs({
      ...base,
      captions: { path: 'C:\\tmp\\job\\captions.srt', mode: 'embed', style: '' },
    });
    expect(indexes(args, '-i')).toHaveLength(3);
    expect(args).toContain('2:s:0');
    expect(args[args.indexOf('-c:s') + 1]).toBe('mov_text');
    expect(args).toContain('copy');
    expect(args).not.toContain('-sn');
  });

  it('places every input before -t so the duration limits the output', () => {
    const args = buildClipArgs({
      ...base,
      captions: { path: 'C:\\tmp\\job\\captions.srt', mode: 'embed', style: '' },
    });
    const lastInput = Math.max(...indexes(args, '-i'));
    expect(args.indexOf('-t')).toBeGreaterThan(lastInput);
  });

  it('uses the webvtt encoder for WebM', () => {
    const args = buildClipArgs({
      ...base,
      container: 'webm',
      captions: { path: 'C:\\tmp\\job\\captions.srt', mode: 'embed', style: '' },
    });
    expect(args[args.indexOf('-c:s') + 1]).toBe('webvtt');
  });
});

describe('canStreamCopy', () => {
  it('accepts codecs native to the container', () => {
    expect(canStreamCopy('mp4', 'avc1.640028', 'mp4a.40.2')).toBe(true);
    expect(canStreamCopy('webm', 'vp9', 'opus')).toBe(true);
    expect(canStreamCopy('mp4', 'av01.0.08M.08', 'mp4a')).toBe(true);
  });

  it('rejects mismatched codecs', () => {
    expect(canStreamCopy('mp4', 'vp9', 'opus')).toBe(false);
    expect(canStreamCopy('webm', 'avc1', 'opus')).toBe(false);
    expect(canStreamCopy('mp4', 'avc1', 'opus')).toBe(false);
  });

  it('ignores absent streams', () => {
    expect(canStreamCopy('mp4', 'avc1', null)).toBe(true);
    expect(canStreamCopy('webm', null, null)).toBe(true);
  });
});

describe('buildClipArgs with text overlays', () => {
  const base = {
    video: videoStream,
    audio: audioStream,
    start: 0,
    duration: 5,
    container: 'mp4' as const,
    cutMode: 'fast' as const,
    outputPath: 'C:/out/clip.mp4',
  };

  it('burns the overlay script through the subtitles filter and forces a re-encode', () => {
    const args = buildClipArgs({ ...base, overlaysPath: 'C:/tmp/job/overlays.ass' });
    expect(args[args.indexOf('-vf') + 1]).toBe('subtitles=overlays.ass');
    expect(args).toContain('libx264');
    expect(args).not.toContain('copy');
  });

  it('chains captions first so overlays draw on top', () => {
    const args = buildClipArgs({
      ...base,
      captions: { path: 'C:/tmp/job/captions.srt', mode: 'burn', style: 'FontSize=22' },
      overlaysPath: 'C:/tmp/job/overlays.ass',
    });
    expect(args[args.indexOf('-vf') + 1]).toBe("subtitles=captions.srt:force_style='FontSize=22',subtitles=overlays.ass");
  });

  it('ignores overlays for MP3 output', () => {
    const args = buildClipArgs({ ...base, audio: null, container: 'mp3', audioBitrate: 192, overlaysPath: 'C:/tmp/job/overlays.ass' });
    expect(args).not.toContain('-vf');
  });
});

describe('buildClipArgs for sequence pieces', () => {
  const base = {
    video: videoStream,
    audio: audioStream,
    start: 0,
    duration: 5,
    container: 'mp4' as const,
    cutMode: 'fast' as const,
    outputPath: 'C:/out/piece.mp4',
  };

  it('scales and pads to the common size, fixes the frame rate and audio layout, and re-encodes', () => {
    const args = buildClipArgs({ ...base, normalize: { width: 1280, height: 720, fps: 30 } });
    const filter = args[args.indexOf('-vf') + 1]!;
    expect(filter).toContain('scale=1280:720:force_original_aspect_ratio=decrease');
    expect(filter).toContain('pad=1280:720:(ow-iw)/2:(oh-ih)/2:black');
    expect(filter).toContain('fps=30');
    expect(args).toContain('libx264');
    expect(args).not.toContain('copy');
    expect(args.slice(args.indexOf('-ar'), args.indexOf('-ar') + 4)).toEqual(['-ar', '48000', '-ac', '2']);
  });

  it('applies the frame first, then text on the picture, then the common size', () => {
    const args = buildClipArgs({ ...base, frame: { aspect: '1:1', fit: 'crop' }, normalize: { width: 720, height: 720, fps: 30 }, overlaysPath: 'C:/tmp/job/overlays.ass' });
    const filter = args[args.indexOf('-vf') + 1]!;
    expect(filter.indexOf('crop=')).toBeLessThan(filter.indexOf('subtitles='));
    expect(filter.indexOf('subtitles=')).toBeLessThan(filter.indexOf('scale='));
  });

  it('rounds odd targets to even dimensions', () => {
    const args = buildClipArgs({ ...base, normalize: { width: 405, height: 719, fps: 30 } });
    expect(args[args.indexOf('-vf') + 1]).toContain('scale=406:720');
  });
});
