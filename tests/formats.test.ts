import { describe, expect, it } from 'vitest';
import {
  buildFormatSelector,
  normalizeCodec,
  pickPreviewRenditions,
  pickPreviewStreams,
  pickStoryboard,
  qualityLabel,
  summarizeFormats,
} from '../shared/formats.js';
import { SAMPLE_FORMATS, WEBM_ONLY_FORMATS } from './fixtures/formats.js';

describe('summarizeFormats', () => {
  const summary = summarizeFormats(SAMPLE_FORMATS);

  it('offers only heights the video actually has, highest first', () => {
    expect(summary.qualities.map((quality) => quality.id)).toEqual(['best', '1080', '720', '360']);
  });

  it('labels heights with their marketing name and high frame rates', () => {
    const p1080 = summary.qualities.find((quality) => quality.id === '1080');
    expect(p1080?.label).toBe('1080p60');
    expect(qualityLabel(2160, 30)).toBe('2160p (4K)');
    expect(qualityLabel(1440, 30)).toBe('1440p (2K)');
  });

  it('records which containers avoid a video transcode', () => {
    const p1080 = summary.qualities.find((quality) => quality.id === '1080');
    expect(p1080?.containers.sort()).toEqual(['mp4', 'webm']);
    expect(summary.availableContainers.sort()).toEqual(['mp4', 'webm']);
  });

  it('marks the progressive height and estimates a full-video size', () => {
    const p360 = summary.qualities.find((quality) => quality.id === '360');
    expect(p360?.progressive).toBe(true);
    expect(p360?.approxBytes).toBe(9_000_000);

    const p1080 = summary.qualities.find((quality) => quality.id === '1080');
    // Video-only streams must include the audio track in the estimate.
    expect(p1080?.approxBytes).toBe(48_000_000 + 3_500_000);
  });

  it('drops storyboards and HLS entries', () => {
    const ids = summary.formats.map((format) => format.formatId);
    expect(ids).not.toContain('sb0');
    expect(ids).not.toContain('233');
    expect(ids).toContain('137');
  });

  it('reports that audio is available', () => {
    expect(summary.hasAudioStream).toBe(true);
  });

  it('handles a video with no MP4-native stream', () => {
    const webmOnly = summarizeFormats(WEBM_ONLY_FORMATS);
    expect(webmOnly.availableContainers).toEqual(['webm']);
    expect(webmOnly.qualities.find((q) => q.id === '1080')?.containers).toEqual(['webm']);
  });

  it('returns an empty list rather than throwing on no formats', () => {
    const empty = summarizeFormats([]);
    expect(empty.qualities).toEqual([]);
    expect(empty.availableContainers).toEqual([]);
    expect(empty.hasAudioStream).toBe(false);
  });
});

describe('normalizeCodec', () => {
  it('maps codec strings onto families', () => {
    expect(normalizeCodec('avc1.640028')).toBe('avc1');
    expect(normalizeCodec('h264')).toBe('avc1');
    expect(normalizeCodec('vp09.00.40.08')).toBe('vp9');
    expect(normalizeCodec('av01.0.08M.08')).toBe('av1');
    expect(normalizeCodec('theora')).toBe('other');
    expect(normalizeCodec(null)).toBe('other');
  });
});

describe('buildFormatSelector', () => {
  it('prefers the codec native to the requested container', () => {
    const mp4 = buildFormatSelector('1080', 'mp4');
    expect(mp4.startsWith('bestvideo[height<=1080][vcodec^=avc1]+bestaudio[ext=m4a]')).toBe(true);

    const webm = buildFormatSelector('1080', 'webm');
    expect(webm.startsWith('bestvideo[height<=1080][vcodec^=vp9]+bestaudio[acodec^=opus]')).toBe(true);
  });

  it('omits the height filter for "best"', () => {
    expect(buildFormatSelector('best', 'mp4')).not.toContain('height');
  });

  it('selects audio only for MP3 output', () => {
    const selector = buildFormatSelector('1080', 'mp3');
    expect(selector.startsWith('bestaudio')).toBe(true);
    expect(selector).not.toContain('bestvideo');
  });

  it('always ends in a plain fallback so selection cannot fail outright', () => {
    expect(buildFormatSelector('720', 'mp4').split('/').at(-1)).toBe('best');
  });
});

describe('pickPreviewStreams', () => {
  it('uses a progressive stream on its own when one exists', () => {
    const streams = pickPreviewStreams(SAMPLE_FORMATS);
    expect(streams?.video.format_id).toBe('18');
    expect(streams?.audio).toBeNull();
  });

  it('pairs video-only and audio-only streams when there is no progressive one', () => {
    // This is the common case: YouTube dropped combined streams for most uploads.
    const streams = pickPreviewStreams(WEBM_ONLY_FORMATS);
    expect(streams?.video.format_id).toBe('248');
    expect(streams?.audio?.format_id).toBe('251');
  });

  it('prefers H.264 for the picture track, for the widest browser support', () => {
    const candidates = [
      { format_id: 'vp9', ext: 'webm', protocol: 'https', height: 360, vcodec: 'vp09.00.21.08', acodec: 'none' },
      { format_id: 'h264', ext: 'mp4', protocol: 'https', height: 360, vcodec: 'avc1.4d401e', acodec: 'none' },
      { format_id: 'aac', ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'mp4a.40.2', tbr: 129 },
    ];
    const streams = pickPreviewStreams(candidates);
    expect(streams?.video.format_id).toBe('h264');
    expect(streams?.audio?.format_id).toBe('aac');
  });

  it('prefers a light rendition so scrubbing stays responsive', () => {
    const candidates = [
      { format_id: 'big', ext: 'mp4', protocol: 'https', height: 2160, vcodec: 'avc1', acodec: 'none' },
      { format_id: 'small', ext: 'mp4', protocol: 'https', height: 480, vcodec: 'avc1', acodec: 'none' },
    ];
    expect(pickPreviewStreams(candidates)?.video.format_id).toBe('small');
  });

  it('ignores HLS streams, which cannot be proxied as a byte range', () => {
    const candidates = [
      { format_id: 'hls', ext: 'mp4', protocol: 'm3u8_native', height: 480, vcodec: 'avc1', acodec: 'none' },
    ];
    expect(pickPreviewStreams(candidates)).toBeNull();
  });

  it('returns null when nothing is playable', () => {
    expect(pickPreviewStreams([])).toBeNull();
  });
});

describe('pickPreviewRenditions', () => {
  it('offers one rendition per height, preferring H.264, highest first', () => {
    const heights = pickPreviewRenditions(SAMPLE_FORMATS).map((f) => [f.height, f.format_id]);
    expect(heights).toEqual([
      [1080, '137'],
      [720, '136'],
      [360, '18'],
    ]);
  });

  it('skips HLS and unknown codecs', () => {
    const only = pickPreviewRenditions([
      { format_id: 'hls', ext: 'mp4', protocol: 'm3u8_native', height: 720, vcodec: 'avc1', acodec: 'none' },
      { format_id: 'odd', ext: 'mp4', protocol: 'https', height: 720, vcodec: 'theora', acodec: 'none' },
    ]);
    expect(only).toEqual([]);
  });
});

describe('pickStoryboard', () => {
  it('returns the widest affordable storyboard', () => {
    const board = pickStoryboard([
      { format_id: 'sb2', ext: 'mhtml', protocol: 'mhtml', width: 48, height: 27, rows: 10, columns: 10, fragments: [{ url: 'a', duration: 100 }] } as never,
      { format_id: 'sb0', ext: 'mhtml', protocol: 'mhtml', width: 160, height: 90, rows: 5, columns: 5, fragments: [{ url: 'b', duration: 50 }, { url: 'c', duration: 50 }] } as never,
    ]);
    expect(board?.format_id).toBe('sb0');
  });

  it('returns null when there is none', () => {
    expect(pickStoryboard(SAMPLE_FORMATS)).toBeNull();
  });
});
