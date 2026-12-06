/**
 * A trimmed capture of the `formats` array yt-dlp reports for a typical
 * 1080p60 upload, including the entries that must be filtered out.
 */

import type { YtDlpFormat } from '../../shared/formats.js';

export const SAMPLE_FORMATS: YtDlpFormat[] = [
  {
    format_id: 'sb0',
    ext: 'mhtml',
    protocol: 'mhtml',
    vcodec: 'none',
    acodec: 'none',
    format_note: 'storyboard',
  },
  {
    format_id: '233',
    ext: 'mp4',
    protocol: 'm3u8_native',
    vcodec: 'none',
    acodec: 'aac',
  },
  {
    format_id: '140',
    ext: 'm4a',
    protocol: 'https',
    vcodec: 'none',
    acodec: 'mp4a.40.2',
    filesize: 3_500_000,
    tbr: 129,
  },
  {
    format_id: '251',
    ext: 'webm',
    protocol: 'https',
    vcodec: 'none',
    acodec: 'opus',
    filesize: 3_200_000,
    tbr: 118,
  },
  {
    format_id: '18',
    ext: 'mp4',
    protocol: 'https',
    height: 360,
    width: 640,
    fps: 30,
    vcodec: 'avc1.42001E',
    acodec: 'mp4a.40.2',
    filesize: 9_000_000,
    format_note: '360p',
    url: 'https://example.invalid/progressive-360.mp4',
  },
  {
    format_id: '136',
    ext: 'mp4',
    protocol: 'https',
    height: 720,
    width: 1280,
    fps: 30,
    vcodec: 'avc1.4d401f',
    acodec: 'none',
    filesize: 22_000_000,
  },
  {
    format_id: '247',
    ext: 'webm',
    protocol: 'https',
    height: 720,
    width: 1280,
    fps: 30,
    vcodec: 'vp9',
    acodec: 'none',
    filesize: 19_000_000,
  },
  {
    format_id: '137',
    ext: 'mp4',
    protocol: 'https',
    height: 1080,
    width: 1920,
    fps: 60,
    vcodec: 'avc1.640028',
    acodec: 'none',
    filesize: 48_000_000,
  },
  {
    format_id: '248',
    ext: 'webm',
    protocol: 'https',
    height: 1080,
    width: 1920,
    fps: 60,
    vcodec: 'vp09.00.40.08',
    acodec: 'none',
    filesize_approx: 41_000_000,
  },
];

/** A video offering only VP9/AV1 - i.e. no native MP4 path. */
export const WEBM_ONLY_FORMATS: YtDlpFormat[] = [
  {
    format_id: '251',
    ext: 'webm',
    protocol: 'https',
    vcodec: 'none',
    acodec: 'opus',
    filesize: 1_000_000,
  },
  {
    format_id: '248',
    ext: 'webm',
    protocol: 'https',
    height: 1080,
    fps: 30,
    vcodec: 'vp9',
    acodec: 'none',
    filesize: 20_000_000,
  },
];
