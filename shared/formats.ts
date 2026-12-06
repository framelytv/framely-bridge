/**
 * Turns raw yt-dlp format dictionaries into the quality list the UI offers,
 * and builds the `-f` selector that reproduces a chosen quality.
 *
 * Kept free of Node APIs so both the server and the browser use identical
 * logic, and so it can be unit-tested against captured yt-dlp output.
 */

import type { AudioTrack, ContainerFormat, OutputFormat, QualityOption, RawFormat } from './bridgeTypes.js';

/** The subset of a yt-dlp format entry this app relies on. */
export interface YtDlpFormat {
  format_id?: string;
  ext?: string;
  /** Direct media URL. Present in yt-dlp's JSON output and short-lived. */
  url?: string;
  height?: number | null;
  width?: number | null;
  fps?: number | null;
  vcodec?: string | null;
  acodec?: string | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  tbr?: number | null;
  protocol?: string | null;
  format_note?: string | null;
  /** Audio language, when the platform labels its tracks (YouTube dubs). */
  language?: string | null;
  /** yt-dlp's own preference: 10 for the original track, negative for dubs. */
  language_preference?: number | null;
  /** Headers the CDN expects; some platforms refuse requests without them. */
  http_headers?: Record<string, string> | null;
  /** `SDR`, `HDR10`, `HLG`... */
  dynamic_range?: string | null;
  vbr?: number | null;
  abr?: number | null;
}

const NONE = 'none';

/** Codec family names used throughout the UI. */
export type VideoCodec = 'avc1' | 'vp9' | 'av1' | 'vp8' | 'other';

/** Containers each codec family can be muxed into without transcoding. */
const CODEC_CONTAINERS: Record<VideoCodec, ContainerFormat[]> = {
  avc1: ['mp4'],
  av1: ['mp4', 'webm'],
  vp9: ['webm'],
  vp8: ['webm'],
  other: [],
};

export function normalizeCodec(vcodec: string | null | undefined): VideoCodec {
  const codec = (vcodec ?? '').toLowerCase();
  if (codec.startsWith('avc') || codec.startsWith('h264')) return 'avc1';
  if (codec.startsWith('vp9') || codec.startsWith('vp09')) return 'vp9';
  if (codec.startsWith('av01') || codec.startsWith('av1')) return 'av1';
  if (codec.startsWith('vp8') || codec.startsWith('vp08')) return 'vp8';
  return 'other';
}

export function hasVideo(format: YtDlpFormat): boolean {
  const codec = format.vcodec ?? NONE;
  return codec !== NONE && codec !== '';
}

export function hasAudio(format: YtDlpFormat): boolean {
  const codec = format.acodec ?? NONE;
  return codec !== NONE && codec !== '';
}

/** A single stream carrying both picture and sound. */
export function isProgressive(format: YtDlpFormat): boolean {
  return hasVideo(format) && hasAudio(format);
}

/** Drops storyboards, m3u8 fragments and other things ffmpeg should not be handed. */
export function isUsableFormat(format: YtDlpFormat): boolean {
  const protocol = (format.protocol ?? '').toLowerCase();
  if (protocol.includes('m3u8') || protocol.includes('ism')) return false;
  const ext = (format.ext ?? '').toLowerCase();
  if (ext === 'mhtml' || ext === '') return false;
  return hasVideo(format) || hasAudio(format);
}

export function toRawFormat(format: YtDlpFormat): RawFormat {
  return {
    formatId: format.format_id ?? '',
    ext: (format.ext ?? '').toLowerCase(),
    height: format.height ?? null,
    width: format.width ?? null,
    fps: format.fps ?? null,
    vcodec: hasVideo(format) ? (format.vcodec ?? null) : null,
    acodec: hasAudio(format) ? (format.acodec ?? null) : null,
    filesize: format.filesize ?? format.filesize_approx ?? null,
    tbr: format.tbr ?? null,
    protocol: format.protocol ?? null,
    formatNote: format.format_note ?? null,
    language: format.language ?? null,
  };
}

/* ---------- Audio tracks (dubs and originals) ---------- */

/** True when yt-dlp marks this audio stream as the uploader's original. */
export function isOriginalAudio(format: YtDlpFormat): boolean {
  if (typeof format.language_preference === 'number') return format.language_preference > 0;
  return /\boriginal\b/i.test(format.format_note ?? '');
}

/** True when the format matches the wanted language (or any, when none is wanted). */
export function matchesLanguage(format: YtDlpFormat, lang: string | null): boolean {
  if (!lang) return true;
  return (format.language ?? '').toLowerCase() === lang.toLowerCase();
}

/**
 * The audio languages a video offers, original first. Empty when every audio
 * stream is unlabelled (a single-language upload), so the UI can skip the
 * selector entirely rather than show one useless option.
 */
export function audioTracks(rawFormats: YtDlpFormat[]): AudioTrack[] {
  const byLang = new Map<string, AudioTrack>();
  for (const format of rawFormats ?? []) {
    if (!isUsableFormat(format) || !hasAudio(format) || hasVideo(format)) continue;
    const lang = format.language?.trim();
    if (!lang) continue;
    const existing = byLang.get(lang);
    const original = isOriginalAudio(format);
    const isDefault = /\(default\)/i.test(format.format_note ?? '') || original;
    if (existing) {
      existing.original = existing.original || original;
      existing.isDefault = existing.isDefault || isDefault;
      continue;
    }
    byLang.set(lang, { lang, label: audioTrackLabel(format, lang), original, isDefault });
  }
  const tracks = [...byLang.values()];
  if (tracks.length <= 1) return tracks.length === 1 && !tracks[0]!.original ? tracks : tracks;
  return tracks.sort((a, b) => Number(b.original) - Number(a.original) || a.label.localeCompare(b.label));
}

/** "Spanish (Spain)" from a format note like "Spanish (Spain), medium" or the code. */
function audioTrackLabel(format: YtDlpFormat, lang: string): string {
  const note = (format.format_note ?? '').replace(/\((default|original)\)/gi, '').replace(/\boriginal\b/gi, '');
  const name = note.split(',')[0]?.trim() ?? '';
  const cleaned = name.replace(/\b(low|medium|high|ultralow|DRC|auto-dubbed|dubbed|dub)\b/gi, '').replace(/\s{2,}/g, ' ').trim();
  return cleaned || lang;
}

/** The language yt-dlp considers original, when the video is multilingual. */
export function originalAudioLang(rawFormats: YtDlpFormat[]): string | null {
  return audioTracks(rawFormats).find((track) => track.original)?.lang ?? null;
}

/** Human label for a pixel height, e.g. 2160 -> `2160p (4K)`. */
export function qualityLabel(height: number, fps: number | null): string {
  const suffix = fps && fps >= 50 ? String(Math.round(fps)) : '';
  const base = `${height}p${suffix}`;
  if (height >= 4320) return `${base} (8K)`;
  if (height >= 2160) return `${base} (4K)`;
  if (height >= 1440) return `${base} (2K)`;
  return base;
}

export interface FormatSummary {
  qualities: QualityOption[];
  availableContainers: ContainerFormat[];
  /** True when at least one audio stream (standalone or progressive) exists. */
  hasAudioStream: boolean;
  formats: RawFormat[];
}

/**
 * Builds the selectable quality list. Only heights that genuinely exist are
 * returned, and each records which containers avoid a video transcode.
 */
export function summarizeFormats(rawFormats: YtDlpFormat[]): FormatSummary {
  const usable = (rawFormats ?? []).filter(isUsableFormat);
  const videoFormats = usable.filter(hasVideo);
  const audioFormats = usable.filter((f) => hasAudio(f) && !hasVideo(f));
  const hasAudioStream = audioFormats.length > 0 || usable.some(isProgressive);

  const bestAudioBytes = audioFormats.reduce<number>(
    (max, f) => Math.max(max, f.filesize ?? f.filesize_approx ?? 0),
    0,
  );

  interface Bucket {
    height: number;
    fps: number;
    codecs: Set<VideoCodec>;
    containers: Set<ContainerFormat>;
    progressive: boolean;
    bytes: number;
  }
  const buckets = new Map<number, Bucket>();

  for (const format of videoFormats) {
    const height = format.height ?? 0;
    if (height <= 0) continue;
    const codec = normalizeCodec(format.vcodec);
    let bucket = buckets.get(height);
    if (!bucket) {
      bucket = {
        height,
        fps: 0,
        codecs: new Set(),
        containers: new Set(),
        progressive: false,
        bytes: 0,
      };
      buckets.set(height, bucket);
    }
    bucket.codecs.add(codec);
    bucket.fps = Math.max(bucket.fps, format.fps ?? 0);
    bucket.progressive = bucket.progressive || isProgressive(format);
    for (const container of CODEC_CONTAINERS[codec]) bucket.containers.add(container);

    const size = format.filesize ?? format.filesize_approx ?? 0;
    const total = isProgressive(format) ? size : size + bestAudioBytes;
    bucket.bytes = Math.max(bucket.bytes, total);
  }

  const sorted = [...buckets.values()].sort((a, b) => b.height - a.height);

  const qualities: QualityOption[] = sorted.map((bucket) => ({
    id: String(bucket.height),
    label: qualityLabel(bucket.height, bucket.fps || null),
    height: bucket.height,
    fps: bucket.fps || null,
    videoCodecs: [...bucket.codecs],
    containers: [...bucket.containers],
    progressive: bucket.progressive,
    approxBytes: bucket.bytes > 0 ? bucket.bytes : null,
  }));

  const containerSet = new Set<ContainerFormat>();
  for (const quality of qualities) {
    for (const container of quality.containers) containerSet.add(container);
  }

  if (qualities.length > 0) {
    const best = sorted[0]!;
    qualities.unshift({
      id: 'best',
      label: 'Best available',
      height: best.height,
      fps: best.fps || null,
      videoCodecs: [...new Set(sorted.flatMap((b) => [...b.codecs]))],
      containers: [...containerSet],
      progressive: sorted.some((b) => b.progressive),
      approxBytes: best.bytes > 0 ? best.bytes : null,
    });
  }

  return {
    qualities,
    // Both containers stay offered when anything is downloadable: a transcode
    // can always produce the other one, it is just slower.
    availableContainers: containerSet.size > 0 ? [...containerSet] : [],
    hasAudioStream,
    formats: usable.map(toRawFormat),
  };
}

/**
 * Builds a yt-dlp `-f` selector. Codec preferences come first so the chosen
 * container is reachable without transcoding video; the later alternatives are
 * fallbacks for videos that do not offer that codec.
 */
export function buildFormatSelector(quality: string, container: OutputFormat, audioLang: string | null = null): string {
  // A language filter narrows to that dub/original; the unfiltered choices
  // remain as fallbacks so a track that vanished cannot fail the export.
  const lang = audioLang && /^[A-Za-z0-9-]{2,16}$/.test(audioLang) ? `[language=${audioLang}]` : '';
  if (container === 'mp3') {
    // Audio only: AAC first (cheapest to decode), then whatever is best, then a
    // progressive stream whose audio ffmpeg can extract.
    const withLang = lang ? [`bestaudio${lang}[ext=m4a]`, `bestaudio${lang}`] : [];
    return [...withLang, 'bestaudio[ext=m4a]', 'bestaudio', 'best'].join('/');
  }
  const height = quality === 'best' ? null : Number.parseInt(quality, 10);
  const hf = height && Number.isFinite(height) ? `[height<=${height}]` : '';
  const preferredVideo = container === 'mp4' ? '[vcodec^=avc1]' : '[vcodec^=vp9]';
  const preferredAudio = container === 'mp4' ? '[ext=m4a]' : '[acodec^=opus]';

  const withLang = lang
    ? [
        `bestvideo${hf}${preferredVideo}+bestaudio${lang}${preferredAudio}`,
        `bestvideo${hf}${preferredVideo}+bestaudio${lang}`,
        `bestvideo${hf}+bestaudio${lang}`,
      ]
    : [];
  return [
    ...withLang,
    `bestvideo${hf}${preferredVideo}+bestaudio${preferredAudio}`,
    `bestvideo${hf}${preferredVideo}+bestaudio`,
    `bestvideo${hf}+bestaudio`,
    `best${hf}`,
    'best',
  ].join('/');
}

/** Streams backing the in-browser preview. */
export interface PreviewStreams {
  video: YtDlpFormat;
  /**
   * Separate audio track. `null` when `video` is progressive and already
   * carries sound; otherwise the client pairs this with an `<audio>` element.
   */
  audio: YtDlpFormat | null;
}

/** Only plain HTTP streams can be proxied and range-served directly. */
function isDirectHttp(format: YtDlpFormat): boolean {
  const protocol = (format.protocol ?? '').toLowerCase();
  return protocol === '' || protocol.startsWith('http');
}

/** Codecs every current browser can decode without a fuss. */
function previewVideoScore(format: YtDlpFormat): number {
  const codec = normalizeCodec(format.vcodec);
  const height = format.height ?? 0;
  // H.264 first (universal), then VP9, then AV1. Prefer a small-but-sharp
  // rendition: preview only needs enough detail to find the right frame, and a
  // lighter stream scrubs far more smoothly.
  const codecScore = codec === 'avc1' ? 3000 : codec === 'vp9' ? 2000 : codec === 'av1' ? 1000 : 0;
  // 360p is plenty for finding a frame, and roughly a third of the bytes of
  // 480p, which is what keeps scrubbing responsive over the proxy.
  const heightScore = height <= 360 ? height : Math.max(0, 360 - (height - 360));
  return codecScore + heightScore;
}

function previewAudioScore(format: YtDlpFormat): number {
  const ext = (format.ext ?? '').toLowerCase();
  const codec = (format.acodec ?? '').toLowerCase();
  // m4a/AAC plays everywhere; Opus in WebM is the usual fallback.
  const codecScore = codec.startsWith('mp4a') || ext === 'm4a' ? 2000 : codec.startsWith('opus') ? 1000 : 0;
  // The uploader's own voice beats a dub, whatever the bitrate.
  const originalScore = isOriginalAudio(format) ? 10_000 : 0;
  // Lower bitrate is better here: it is a preview, not the output.
  return originalScore + codecScore - Math.min(format.tbr ?? 0, 999);
}

/** Best preview audio stream for one language (or the original when `null`). */
export function pickPreviewAudio(rawFormats: YtDlpFormat[], lang: string | null): YtDlpFormat | null {
  const candidates = (rawFormats ?? [])
    .filter(isUsableFormat)
    .filter(isDirectHttp)
    .filter((format) => hasAudio(format) && !hasVideo(format))
    .filter((format) => ['mp4', 'webm', 'm4a'].includes((format.ext ?? '').toLowerCase()))
    .filter((format) => matchesLanguage(format, lang));
  return [...candidates].sort((a, b) => previewAudioScore(b) - previewAudioScore(a))[0] ?? null;
}

/**
 * Chooses what the editor plays.
 *
 * YouTube no longer offers a combined video+audio stream for most uploads, so
 * this falls back to pairing a video-only stream with an audio-only one. Both
 * are proxied and played together, which keeps the preview the real source
 * media rather than a stand-in.
 */
export function pickPreviewStreams(rawFormats: YtDlpFormat[]): PreviewStreams | null {
  const usable = (rawFormats ?? []).filter(isUsableFormat).filter(isDirectHttp);
  const playableContainer = (format: YtDlpFormat): boolean => {
    const ext = (format.ext ?? '').toLowerCase();
    return ext === 'mp4' || ext === 'webm' || ext === 'm4a';
  };

  const progressive = usable.filter(isProgressive).filter(playableContainer);
  if (progressive.length > 0) {
    const best = [...progressive].sort((a, b) => previewVideoScore(b) - previewVideoScore(a))[0];
    if (best) return { video: best, audio: null };
  }

  const videoOnly = usable
    .filter((format) => hasVideo(format) && !hasAudio(format))
    .filter(playableContainer)
    .filter((format) => normalizeCodec(format.vcodec) !== 'other');
  if (videoOnly.length === 0) return null;

  const audioOnly = usable
    .filter((format) => hasAudio(format) && !hasVideo(format))
    .filter(playableContainer);

  const video = [...videoOnly].sort((a, b) => previewVideoScore(b) - previewVideoScore(a))[0]!;
  const audio = [...audioOnly].sort((a, b) => previewAudioScore(b) - previewAudioScore(a))[0] ?? null;
  return { video, audio };
}

/**
 * Every rendition the browser can play for preview, one per height, best
 * codec first. Progressive streams count too; they simply carry their own
 * audio. Used to populate the preview quality selector with real options.
 */
export function pickPreviewRenditions(rawFormats: YtDlpFormat[]): YtDlpFormat[] {
  const usable = (rawFormats ?? [])
    .filter(isUsableFormat)
    .filter((format) => {
      const protocol = (format.protocol ?? '').toLowerCase();
      return protocol === '' || protocol.startsWith('http');
    })
    .filter(hasVideo)
    .filter((format) => {
      const ext = (format.ext ?? '').toLowerCase();
      return (ext === 'mp4' || ext === 'webm') && normalizeCodec(format.vcodec) !== 'other';
    });

  const byHeight = new Map<number, YtDlpFormat>();
  const rank = (format: YtDlpFormat): number => {
    const codec = normalizeCodec(format.vcodec);
    // H.264 decodes everywhere; VP9 is broadly fine; AV1 depends on the machine.
    return (codec === 'avc1' ? 300 : codec === 'vp9' ? 200 : 100) + (format.fps ?? 0) / 1000;
  };
  for (const format of usable) {
    const height = format.height ?? 0;
    if (height <= 0) continue;
    const current = byHeight.get(height);
    if (!current || rank(format) > rank(current)) byHeight.set(height, format);
  }
  return [...byHeight.values()].sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
}

/** Raw storyboard entry as yt-dlp reports it (protocol `mhtml`). */
export interface YtDlpStoryboardFormat extends YtDlpFormat {
  rows?: number;
  columns?: number;
  fragments?: Array<{ url?: string; duration?: number }>;
}

/**
 * The most detailed storyboard on offer. YouTube usually provides three;
 * the highest-resolution one still totals only a few sprite sheets.
 */
export function pickStoryboard(rawFormats: YtDlpFormat[]): YtDlpStoryboardFormat | null {
  const boards = (rawFormats as YtDlpStoryboardFormat[]).filter(
    (format) =>
      (format.protocol ?? '').toLowerCase() === 'mhtml' &&
      Array.isArray(format.fragments) &&
      format.fragments.length > 0 &&
      (format.rows ?? 0) > 0 &&
      (format.columns ?? 0) > 0 &&
      (format.width ?? 0) > 0,
  );
  if (boards.length === 0) return null;
  // Prefer wider tiles, but cap the sheet count so a long video does not
  // pull hundreds of images just to show a strip of thumbnails.
  const affordable = boards.filter((board) => (board.fragments?.length ?? 0) <= 60);
  const pool = affordable.length > 0 ? affordable : boards;
  return [...pool].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0] ?? null;
}


/**
 * What Framely Bridge asks yt-dlp for, per import profile.
 *
 * Two parts, and the difference matters. `-f` says which formats are
 * *acceptable*; `-S` says which of them is *preferred*. Filtering by frame
 * rate (`[fps<=30]`) looks tempting and is a trap: on a video published only
 * as 1080p60, `bestvideo[height<=1080][fps<=30]` happily matches the 480p30
 * stream and the import silently loses three quarters of its resolution
 * (measured on real imports). Sorting cannot do that: `res` is
 * weighed before `fps`, so the height is held and 30 fps is taken only when
 * the platform offers it at that height.
 *
 * H.264 in MP4 is preferred because the browser's fast export engine demuxes
 * MP4 and decodes AVC without a fallback; anything else still imports.
 */
export function bridgeFormatPolicy(profile: 'fast' | 'balanced' | 'high'): { selector: string; sort: string } {
  const heights = { fast: 720, balanced: 1080, high: 2160 } as const;
  const height = heights[profile];
  const sort = [`res:${height}`, ...(profile === 'high' ? [] : ['fps:30']), 'vcodec:h264', 'acodec:m4a', 'ext:mp4'].join(',');
  // Anything the platform has, capped at the profile's height; the sort picks.
  return { selector: `bv*[height<=${height}]+ba/b[height<=${height}]/bv*+ba/b`, sort };
}
