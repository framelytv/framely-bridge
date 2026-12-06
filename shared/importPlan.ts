/**
 * How Framely Bridge handles one import, decided from what the source
 * actually is - its container, codecs and protocol as yt-dlp resolved them
 * under the import policy - never from a file extension alone.
 *
 *   direct     already what the editor wants (one progressive MP4, H.264 +
 *              AAC): no FFmpeg at all, and the browser starts receiving
 *              while the download is still running.
 *   remux      portable codecs, wrong packaging (separate video and audio
 *              streams, WebM, HLS/MPEG-TS): FFmpeg copies the streams into
 *              MP4. Nothing is re-encoded.
 *   transcode  a codec a browser cannot be relied on to decode (HEVC,
 *              MPEG-4 Part 2, AC-3...): FFmpeg re-encodes to H.264 + AAC.
 *              Only when the Bridge has an encoder; otherwise imported as-is,
 *              and the plan says the browser may refuse it.
 *
 * Orthogonal to the path is *delivery*: `stream` (the browser reads the file
 * as it is being written) or `file` (the browser reads it once complete).
 * Only `direct` streams, and here is why - measured on real imports:
 *
 *   - FFmpeg's MP4 muxer writes the `mdat` size and the `moov` index after
 *     the fact, seeking back into the file. Tailing its output would hand
 *     the browser a corrupt file, so anything FFmpeg writes is delivered
 *     once complete.
 *   - Streaming the *source* through FFmpeg (FFmpeg reading the platform's
 *     URLs directly) was 5.5x slower on YouTube, which throttles anything
 *     but yt-dlp's own chunked downloader. The overlap is not worth that.
 *
 * Fragmented sources (HLS, DASH segments) are fetched with concurrent
 * fragment downloads: they are latency-bound, and four in flight measured
 * 35% faster on X. Progressive sources are bandwidth-bound, and extra
 * connections measured slower, so they get one.
 *
 * Shared by the Bridge (which acts on it) and the browser (which shows it
 * in diagnostics). Pure: no I/O.
 */

/** One format yt-dlp selected, reduced to what the plan needs. */
export interface SelectedFormat {
  formatId: string;
  ext: string;
  vcodec: string | null;
  acodec: string | null;
  protocol: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  /** Exact or approximate size in bytes, when the platform says. */
  bytes: number | null;
}

/**
 * `unknown` is not `none`: a platform can serve a stream without declaring
 * its codec (X's HLS audio does). Unknown is never re-encoded on a guess -
 * that would be exactly the unnecessary transcode this planner exists to
 * avoid - and never streamed, since only a source known to be ideal is.
 */
export type VideoCodec = 'h264' | 'hevc' | 'vp9' | 'vp8' | 'av1' | 'other' | 'unknown' | 'none';
export type AudioCodec = 'aac' | 'opus' | 'mp3' | 'vorbis' | 'flac' | 'other' | 'unknown' | 'none';
export type ImportPath = 'direct' | 'remux' | 'transcode';
export type ImportDelivery = 'stream' | 'file';

export interface ImportPlan {
  path: ImportPath;
  delivery: ImportDelivery;
  /** One sentence, for diagnostics: why this path. */
  reason: string;
  video: VideoCodec;
  audio: AudioCodec;
  /** The container the source arrives in (yt-dlp's ext for a single file; "separate" when merged). */
  container: string;
  width: number | null;
  height: number | null;
  fps: number | null;
  /** Whether yt-dlp fetches more than one stream. */
  separateStreams: boolean;
  /** HLS or DASH segments: fetched with concurrent fragments. */
  fragmented: boolean;
  /** Fragments in flight at once (yt-dlp -N); 1 for progressive sources. */
  concurrentFragments: number;
  /** What FFmpeg re-encodes, when the path is `transcode`. */
  transcode: { video: boolean; audio: boolean } | null;
  /** Bytes expected, when every selected format declared a size. */
  expectedBytes: number | null;
  /** Set when the source could not be made portable here (no encoder): the browser may not play it. */
  warning: string | null;
}

/** yt-dlp's codec strings ("avc1.64002a", "vp09.00.40.08", "hev1.1.6.L120", "mp4a.40.2") to a family. */
export function videoCodecOf(raw: string | null | undefined): VideoCodec {
  const v = (raw ?? '').toLowerCase();
  if (v === 'none') return 'none';
  if (!v) return 'unknown';
  if (v.startsWith('avc') || v.startsWith('h264')) return 'h264';
  if (v.startsWith('hev') || v.startsWith('hvc') || v.startsWith('h265') || v.startsWith('hevc') || v === 'bytevc1') return 'hevc';
  if (v.startsWith('vp09') || v.startsWith('vp9')) return 'vp9';
  if (v.startsWith('vp08') || v.startsWith('vp8')) return 'vp8';
  if (v.startsWith('av01') || v === 'av1') return 'av1';
  return 'other';
}

export function audioCodecOf(raw: string | null | undefined): AudioCodec {
  const a = (raw ?? '').toLowerCase();
  if (a === 'none') return 'none';
  if (!a) return 'unknown';
  // MP3 carried in MP4 is signalled as mp4a.40.34 (or the object type 0x6b/0x69): checked before AAC's mp4a.
  if (a === 'mp3' || a.startsWith('mp3') || a.startsWith('mp4a.40.34') || a.startsWith('mp4a.6b') || a.startsWith('mp4a.69')) return 'mp3';
  if (a.startsWith('mp4a') || a === 'aac') return 'aac';
  if (a.startsWith('opus')) return 'opus';
  if (a.startsWith('vorbis')) return 'vorbis';
  if (a.startsWith('flac')) return 'flac';
  return 'other';
}

/**
 * Codecs every browser Framely supports (Chrome, Edge, Firefox) decodes, in
 * MP4, without extensions or particular hardware. HEVC is left out on
 * purpose: Chrome and Edge decode it only with hardware support, Firefox
 * not reliably. Vorbis is left out because it does not belong in MP4.
 */
const PORTABLE_VIDEO = new Set<VideoCodec>(['h264', 'vp9', 'av1', 'unknown', 'none']);
const PORTABLE_AUDIO = new Set<AudioCodec>(['aac', 'opus', 'mp3', 'flac', 'unknown', 'none']);

/**
 * Whether a format carries a stream of one kind. yt-dlp writes "none" for
 * a stream that is absent, always; a missing value (null) means the stream
 * is there but its codec was not declared - so it counts as present, with
 * an unknown codec, and is handled the careful way.
 */
const carries = (codec: string | null): boolean => (codec ?? '').toLowerCase() !== 'none';

const FRAGMENTED = /m3u8|dash|ism|f4m|http_dash_segments/i;

/**
 * The plan for one import. `formats` is what yt-dlp selected (one entry for
 * a progressive file, two for separate video and audio); `canTranscode` is
 * whether this Bridge's FFmpeg has an H.264 encoder.
 */
export function planImport(formats: readonly SelectedFormat[], canTranscode: boolean): ImportPlan {
  if (formats.length === 0) {
    return { path: 'remux', delivery: 'file', reason: 'The source did not report its formats in advance; handled the reliable way (downloaded, then copied into MP4).', video: 'none', audio: 'none', container: 'unknown', width: null, height: null, fps: null, separateStreams: false, fragmented: false, concurrentFragments: 1, transcode: null, expectedBytes: null, warning: null };
  }
  const videoFormat = formats.find((format) => carries(format.vcodec)) ?? null;
  const audioFormat = formats.find((format) => carries(format.acodec)) ?? null;
  const video = videoFormat ? videoCodecOf(videoFormat.vcodec) : 'none';
  const audio = audioFormat ? audioCodecOf(audioFormat.acodec) : 'none';
  const separateStreams = formats.length > 1;
  const fragmented = formats.some((format) => FRAGMENTED.test(format.protocol ?? ''));
  const single = formats.length === 1 ? formats[0]! : null;
  const container = single ? (single.ext || 'unknown').toLowerCase() : 'separate';
  const sizes = formats.map((format) => format.bytes);
  const expectedBytes = sizes.length > 0 && sizes.every((size) => typeof size === 'number' && size > 0) ? (sizes as number[]).reduce((sum, size) => sum + size, 0) : null;
  const base = {
    video,
    audio,
    container,
    width: videoFormat?.width ?? null,
    height: videoFormat?.height ?? null,
    fps: videoFormat?.fps ?? null,
    separateStreams,
    fragmented,
    concurrentFragments: fragmented ? 4 : 1,
    expectedBytes,
  };

  const videoPortable = PORTABLE_VIDEO.has(video);
  const audioPortable = PORTABLE_AUDIO.has(audio);
  if (!videoPortable || !audioPortable) {
    const what = [!videoPortable ? `${video === 'other' ? 'this video codec' : video.toUpperCase()}` : null, !audioPortable ? `${audio === 'other' ? 'this audio codec' : audio}` : null].filter(Boolean).join(' and ');
    if (canTranscode) {
      return { ...base, path: 'transcode', delivery: 'file', reason: `${what} is not reliably playable in a browser; re-encoded to H.264 and AAC.`, transcode: { video: !videoPortable, audio: !audioPortable }, warning: null };
    }
    return {
      ...base,
      path: separateStreams || container !== 'mp4' ? 'remux' : 'direct',
      delivery: 'file',
      reason: `${what} is not reliably playable in a browser, and this Bridge has no encoder to convert it; imported as it is.`,
      transcode: null,
      warning: `This video uses ${what}, which some browsers cannot play. If it does not play, try Chrome or Edge, or import a different version of it.`,
    };
  }

  // Portable codecs. One progressive MP4 with H.264 and AAC is exactly what the editor wants.
  const idealSingle = single !== null && !fragmented && (container === 'mp4' || container === 'm4v') && (video === 'h264' || video === 'none') && (audio === 'aac' || audio === 'none') && !(video === 'none' && audio === 'none');
  if (idealSingle) {
    return { ...base, path: 'direct', delivery: 'stream', reason: 'Already an MP4 with H.264 and AAC: no processing; the browser receives it while it downloads.', transcode: null, warning: null };
  }
  const why = separateStreams ? 'video and audio arrive as separate streams' : fragmented ? 'the source arrives in segments' : `the source is ${container.toUpperCase()}`;
  return { ...base, path: 'remux', delivery: 'file', reason: `Playable codecs, but ${why}; copied into MP4 without re-encoding.`, transcode: null, warning: null };
}

/** The format fields yt-dlp reports, as a SelectedFormat. */
export function selectedFormatOf(raw: {
  format_id?: string | null;
  ext?: string | null;
  vcodec?: string | null;
  acodec?: string | null;
  protocol?: string | null;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  filesize?: number | null;
  filesize_approx?: number | null;
}): SelectedFormat {
  return {
    formatId: raw.format_id ?? '',
    ext: (raw.ext ?? '').toLowerCase(),
    vcodec: raw.vcodec ?? null,
    acodec: raw.acodec ?? null,
    protocol: raw.protocol ?? null,
    width: raw.width ?? null,
    height: raw.height ?? null,
    fps: raw.fps ?? null,
    bytes: raw.filesize ?? raw.filesize_approx ?? null,
  };
}

/** A short line for diagnostics: "Direct · H.264/AAC · 1080p30 · MP4". */
export function describePlan(plan: ImportPlan): string {
  const label = { direct: 'Direct', remux: 'Remux (no re-encode)', transcode: 'Transcode' }[plan.path];
  const name = (codec: string): string => (codec === 'unknown' ? 'undeclared' : codec.toUpperCase());
  const codecs = [plan.video !== 'none' ? name(plan.video) : null, plan.audio !== 'none' ? name(plan.audio) : null].filter(Boolean).join('/');
  const size = plan.height ? `${plan.height}p${plan.fps ? Math.round(plan.fps) : ''}` : null;
  return [label, codecs || null, size, plan.separateStreams ? 'separate streams' : plan.container.toUpperCase(), plan.fragmented ? `${plan.concurrentFragments} fragments at once` : null, plan.delivery === 'stream' ? 'streamed to the page' : null].filter(Boolean).join(' · ');
}
