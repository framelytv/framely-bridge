/**
 * yt-dlp integration.
 *
 * Three jobs only: read metadata, resolve the direct stream URLs for a chosen
 * quality, and (as a fallback path) download a complete source file. All
 * cutting and converting is ffmpeg's responsibility.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CaptionTrack, ContainerFormat, VideoInfo } from '../../shared/bridgeTypes.js';
import type { MediaSource } from '../../shared/url.js';
import { normalizeChapters, type RawChapter } from '../../shared/chapters.js';
import { captionFormatFor, parseCaptions, writeVtt, type CaptionFormat } from '../../shared/timeline/captionFormats.js';
import {
  audioTracks,
  normalizeCodec,
  pickPreviewRenditions,
  pickPreviewStreams,
  pickStoryboard,
  qualityLabel,
  summarizeFormats,
  type YtDlpFormat,
} from '../../shared/formats.js';
import { AppError, classifyYtDlpError, trimDetails } from '../lib/errors.js';
import { run, spawnProcess } from '../lib/proc.js';
import { requireTool, toolSpawnEnv } from './deps.js';

const METADATA_TIMEOUT_MS = 90_000;
const PLAYLIST_TIMEOUT_MS = 120_000;
const MAX_PLAYLIST_ITEMS = 100;

/** Marker prefix for our machine-readable progress lines. */
const PROGRESS_PREFIX = 'YTC-PROGRESS|';

const PROGRESS_TEMPLATE = [
  `download:${PROGRESS_PREFIX}%(progress.status)s`,
  '%(progress.downloaded_bytes)s',
  '%(progress.total_bytes)s',
  '%(progress.total_bytes_estimate)s',
  '%(progress.speed)s',
  '%(progress.eta)s',
  '%(info.vcodec)s',
  '%(info.acodec)s',
].join('|');

/** Raw yt-dlp JSON, narrowed to the fields this app reads. */
interface YtDlpInfo {
  id?: string;
  title?: string;
  uploader?: string | null;
  channel?: string | null;
  channel_url?: string | null;
  uploader_url?: string | null;
  duration?: number | null;
  thumbnail?: string | null;
  thumbnails?: Array<{ url?: string; preference?: number; height?: number }>;
  webpage_url?: string;
  original_url?: string;
  is_live?: boolean;
  live_status?: string | null;
  age_limit?: number;
  upload_date?: string | null;
  view_count?: number | null;
  formats?: YtDlpFormat[];
  requested_formats?: Array<YtDlpFormat & { url?: string }>;
  /** For a single-file selection, the chosen format's fields sit at the top level (with ext, codecs, size above/below). */
  format_id?: string;
  protocol?: string | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  url?: string;
  ext?: string;
  vcodec?: string | null;
  acodec?: string | null;
  height?: number | null;
  fps?: number | null;
  _type?: string;
  entries?: Array<{ id?: string; title?: string; url?: string; duration?: number | null }>;
  width?: number | null;
  chapters?: RawChapter[] | null;
  subtitles?: Record<string, Array<{ ext?: string; url?: string; name?: string }>> | null;
  automatic_captions?: Record<string, Array<{ ext?: string; url?: string; name?: string }>> | null;
}

export interface SelectedStream {
  url: string;
  ext: string;
  vcodec: string | null;
  acodec: string | null;
  height: number | null;
  fps: number | null;
  formatId: string | null;
  filesize: number | null;
}

export interface ResolvedSelection {
  /** Video-only stream, or the progressive stream when it carries both. */
  video: SelectedStream | null;
  /** Audio-only stream. `null` when the video stream already has audio. */
  audio: SelectedStream | null;
  /** True when video and audio come from a single progressive stream. */
  progressive: boolean;
  durationSeconds: number | null;
}

export interface PlaylistEntry {
  videoId: string;
  title: string;
  url: string;
  duration: number | null;
}

export interface DownloadProgress {
  status: string;
  downloadedBytes: number | null;
  totalBytes: number | null;
  speed: number | null;
  eta: number | null;
  /** `video`, `audio` or `both`, inferred from the stream being fetched. */
  streamKind: 'video' | 'audio' | 'both';
}

/** Flags shared by every invocation. */
function baseArgs(): string[] {
  const args = ['--no-playlist', '--no-warnings', '--no-color', '--newline'];
  // A Bridge (or the local app) may need what a signed-in browser has: cookies
  // exported from a signed-in session, or a proxy. Both come from the
  // environment and never from a request.
  const cookies = (process.env.FRAMELY_YTDLP_COOKIES ?? '').trim();
  if (cookies) args.push('--cookies', cookies);
  const proxy = (process.env.FRAMELY_YTDLP_PROXY ?? '').trim();
  if (proxy) args.push('--proxy', proxy);
  return args;
}

/**
 * Fetches full metadata and derives the selectable quality list.
 *
 * With a `selection` (yt-dlp's `-f` and `-S`), the same single call also
 * reports which formats that selection picks (`requested_formats`, or the
 * format fields at the top level for a single file) - how Framely Bridge
 * plans an import without a second round trip. The full format list is
 * unaffected either way.
 */
export async function fetchMetadata(url: string, source: MediaSource = 'youtube', selection?: { selector: string; sort?: string }): Promise<{ info: VideoInfo; raw: YtDlpInfo }> {
  const select = selection ? ['-f', selection.selector, ...(selection.sort ? ['-S', selection.sort] : [])] : [];
  const raw = await dumpJson([...baseArgs(), ...select, '--dump-single-json', url], METADATA_TIMEOUT_MS);

  if (raw._type === 'playlist') {
    throw new AppError(
      'That link is a playlist. Add it from the Batch screen to expand it into individual videos.',
      { code: 'is-playlist', status: 400 },
    );
  }

  const formats = raw.formats ?? [];
  if (formats.length === 0) {
    throw new AppError('No downloadable streams were offered for this video.', {
      code: 'no-formats',
      status: 502,
    });
  }

  const summary = summarizeFormats(formats);
  const preview = pickPreviewStreams(formats);
  const renditions = pickPreviewRenditions(formats);
  const storyboard = pickStoryboard(formats);
  const isLive = Boolean(raw.is_live) || raw.live_status === 'is_live';
  const duration = typeof raw.duration === 'number' && raw.duration > 0 ? raw.duration : null;

  const info: VideoInfo = {
    id: videoIdFor(source, raw.id ?? ''),
    source,
    url,
    webpageUrl: raw.webpage_url ?? raw.original_url ?? url,
    title: raw.title ?? 'Untitled video',
    uploader: raw.uploader ?? raw.channel ?? null,
    channelUrl: raw.channel_url ?? raw.uploader_url ?? null,
    duration,
    thumbnail: pickThumbnail(raw),
    isLive,
    ageLimit: raw.age_limit ?? 0,
    uploadDate: raw.upload_date ?? null,
    viewCount: raw.view_count ?? null,
    qualities: summary.qualities,
    formats: summary.formats,
    availableContainers: summary.availableContainers,
    chapters: normalizeChapters(raw.chapters, duration),
    captions: captionTracks(raw),
    audioTracks: audioTracks(formats),
    isShort: source === 'shorts' || (source === 'youtube' && detectShort(url, raw, duration)),
    width: typeof raw.width === 'number' && raw.width > 0 ? raw.width : null,
    height: typeof raw.height === 'number' && raw.height > 0 ? raw.height : null,
    previewQualities: source === 'youtube' || source === 'shorts'
      ? renditions.map((format) => ({
          height: format.height ?? 0,
          label: qualityLabel(format.height ?? 0, format.fps ?? null),
          codec: normalizeCodec(format.vcodec),
        }))
      : [],
    storyboard: storyboard
      ? {
          rows: storyboard.rows ?? 1,
          columns: storyboard.columns ?? 1,
          tileWidth: storyboard.width ?? 0,
          tileHeight: storyboard.height ?? 0,
          fragmentDurations: (storyboard.fragments ?? []).map((fragment) => fragment.duration ?? 0),
        }
      : null,
    // TikTok, Instagram and X are previewed from a cached progressive file.
    previewAvailable: preview !== null || source === 'tiktok' || source === 'instagram' || source === 'x',
    previewSeparateAudio: source === 'youtube' || source === 'shorts' ? preview?.audio != null : false,
    fetchedAt: Date.now(),
  };

  if (!info.id) {
    throw new AppError('yt-dlp returned a video without an id.', {
      code: 'bad-metadata',
      status: 502,
    });
  }
  return { info, raw };
}

/**
 * Registry id for a video. YouTube ids are used as they are (they are what
 * the rest of the app already keys on); other platforms are prefixed so a
 * numeric TikTok id can never collide with anything else.
 */
function videoIdFor(source: MediaSource, rawId: string): string {
  const safe = rawId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  if (!safe) return '';
  if (source === 'youtube' || source === 'shorts') return safe;
  const prefix: Record<string, string> = { tiktok: 'tt', instagram: 'ig', x: 'x', upload: 'local' };
  return `${prefix[source] ?? source}_${safe}`;
}

/** Expands a playlist URL into its entries, capped to keep the UI usable. */
export async function fetchPlaylist(url: string): Promise<PlaylistEntry[]> {
  const raw = await dumpJson(
    [
      '--flat-playlist',
      '--no-warnings',
      '--no-color',
      '--dump-single-json',
      '--playlist-end',
      String(MAX_PLAYLIST_ITEMS),
      url,
    ],
    PLAYLIST_TIMEOUT_MS,
  );

  const entries = raw.entries ?? [];
  const result: PlaylistEntry[] = [];
  for (const entry of entries) {
    const id = entry.id;
    if (!id) continue;
    result.push({
      videoId: id,
      title: entry.title ?? id,
      url: `https://www.youtube.com/watch?v=${id}`,
      duration: typeof entry.duration === 'number' ? entry.duration : null,
    });
  }
  if (result.length === 0) {
    throw new AppError('That playlist appears to be empty or private.', {
      code: 'empty-playlist',
      status: 404,
    });
  }
  return result;
}

/**
 * Resolves a format selector to direct media URLs. Run immediately before a
 * job starts, because YouTube's URLs are short-lived.
 */
export async function resolveSelection(
  url: string,
  selector: string,
): Promise<ResolvedSelection> {
  const raw = await dumpJson(
    [...baseArgs(), '-f', selector, '--dump-single-json', url],
    METADATA_TIMEOUT_MS,
  );

  const duration = typeof raw.duration === 'number' && raw.duration > 0 ? raw.duration : null;
  const requested = raw.requested_formats ?? [];

  if (requested.length > 0) {
    const video = requested.find((f) => (f.vcodec ?? 'none') !== 'none') ?? null;
    const audio = requested.find((f) => (f.vcodec ?? 'none') === 'none') ?? null;
    return {
      video: video ? toStream(video) : null,
      audio: audio ? toStream(audio) : null,
      progressive: false,
      durationSeconds: duration,
    };
  }

  // A single progressive stream was selected: yt-dlp reports it at top level.
  if (raw.url) {
    const single = toStream({
      url: raw.url,
      ext: raw.ext,
      vcodec: raw.vcodec,
      acodec: raw.acodec,
      height: raw.height,
      fps: raw.fps,
    });
    const carriesAudio = (raw.acodec ?? 'none') !== 'none';
    return {
      video: single,
      audio: null,
      progressive: carriesAudio,
      durationSeconds: duration,
    };
  }

  throw new AppError('No stream matched the selected quality.', {
    code: 'no-formats',
    status: 502,
  });
}

export interface DownloadOptions {
  url: string;
  selector: string;
  /** Directory owned by the job; the produced file is the only media in it. */
  destDir: string;
  container: ContainerFormat;
  /** yt-dlp's `-S` preference order; without it the selector alone decides. */
  sort?: string;
  /**
   * Fragments fetched at once (`-N`) for HLS/DASH sources, which are
   * latency-bound. Progressive sources are bandwidth-bound and gain nothing
   * from it (measured: slower), so the plan sets this only for segments.
   */
  concurrentFragments?: number;
  /**
   * Skip yt-dlp's fix-up post-processors. Only for a source the plan
   * streams to the browser as it downloads: a fix-up rewrites the file
   * afterwards, and the bytes already sent would no longer match.
   */
  noFixup?: boolean;
  /** Stream-copy a single non-MP4 file into this container after download (`--remux-video`); never re-encodes. */
  remuxVideo?: 'mp4';
  /**
   * Refuse a source larger than this before fetching it. yt-dlp knows each
   * format's size from the platform's manifest, so a five-gigabyte stream
   * fails in seconds instead of after ten minutes of downloading.
   */
  maxBytes?: number;
  onProgress?: (progress: DownloadProgress) => void;
  onStage?: (stage: 'downloading' | 'merging') => void;
  signal?: AbortSignal;
}

/**
 * Downloads the complete source (merging video+audio when needed) into
 * `destDir` and returns the resulting file path.
 */
export async function downloadToFile(options: DownloadOptions): Promise<string> {
  const tool = await requireTool('yt-dlp');
  await fs.mkdir(options.destDir, { recursive: true });

  const args = [
    ...tool.args,
    ...baseArgs(),
    '-f',
    options.selector,
    ...(options.sort ? ['-S', options.sort] : []),
    ...(options.maxBytes ? ['--max-filesize', String(options.maxBytes)] : []),
    ...(options.concurrentFragments && options.concurrentFragments > 1 ? ['-N', String(options.concurrentFragments)] : []),
    ...(options.noFixup ? ['--fixup', 'never'] : []),
    ...(options.remuxVideo ? ['--remux-video', options.remuxVideo] : []),
    '--merge-output-format',
    options.container,
    '--no-part',
    '--progress',
    '--progress-template',
    PROGRESS_TEMPLATE,
    '-o',
    path.join(options.destDir, 'source.%(ext)s'),
    options.url,
  ];

  let stderr = '';
  const handle = spawnProcess(tool.command, args, {
    signal: options.signal,
    // yt-dlp shells out to ffmpeg to merge separate video and audio streams.
    env: await toolSpawnEnv(),
    onStdoutLine: (line) => {
      const progress = parseProgressLine(line);
      if (progress) {
        options.onProgress?.(progress);
        return;
      }
      // Any stream-copy stage yt-dlp runs through FFmpeg: a merge, a container remux, an HLS/DASH fix-up.
      if (/\[(Merger|VideoRemuxer|FixupM3u8|FixupM4a)\]/.test(line)) options.onStage?.('merging');
    },
    onStderrLine: (line) => {
      stderr += `${line}\n`;
    },
  });

  const result = await handle.result;
  if (options.signal?.aborted) {
    throw new AppError('Cancelled.', { code: 'cancelled', status: 499 });
  }
  if (result.code !== 0) {
    throw classifyYtDlpError(stderr || result.stderr);
  }

  const produced = await findMediaFile(options.destDir);
  if (!produced) {
    throw new AppError('yt-dlp finished but produced no file.', {
      code: 'no-output',
      status: 502,
      details: trimDetails(stderr),
    });
  }
  return produced;
}

/** Runs yt-dlp with a JSON-dumping flag and parses stdout. */
async function dumpJson(args: string[], timeoutMs: number): Promise<YtDlpInfo> {
  const tool = await requireTool('yt-dlp');
  const result = await run(tool.command, [...tool.args, ...args], {
    timeoutMs,
    env: await toolSpawnEnv(),
  });

  if (result.timedOut) {
    throw new AppError('yt-dlp took too long to respond. Check your connection and try again.', {
      code: 'timeout',
      status: 504,
      details: trimDetails(result.stderr),
    });
  }
  if (result.code !== 0) {
    throw classifyYtDlpError(result.stderr || result.stdout);
  }
  if (result.stdoutTruncated) {
    throw new AppError('yt-dlp returned more data than this app can handle.', {
      code: 'oversized-metadata',
      status: 502,
    });
  }

  // With --dump-single-json there is exactly one JSON document on stdout, but a
  // user's yt-dlp config can prepend lines, so take the first line that parses.
  const text = result.stdout.trim();
  const candidates = text.startsWith('{') ? [text] : text.split(/\r?\n/).filter((l) => l.startsWith('{'));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as YtDlpInfo;
    } catch {
      continue;
    }
  }
  throw new AppError('yt-dlp returned output this app could not read.', {
    code: 'bad-metadata',
    status: 502,
    details: trimDetails(text || result.stderr),
  });
}

function toStream(format: YtDlpFormat & { url?: string }): SelectedStream {
  if (!format.url) {
    throw new AppError('yt-dlp did not return a media URL for the selected quality.', {
      code: 'no-stream-url',
      status: 502,
    });
  }
  return {
    url: format.url,
    ext: (format.ext ?? '').toLowerCase(),
    vcodec: (format.vcodec ?? 'none') === 'none' ? null : (format.vcodec ?? null),
    acodec: (format.acodec ?? 'none') === 'none' ? null : (format.acodec ?? null),
    height: format.height ?? null,
    fps: format.fps ?? null,
    formatId: format.format_id ?? null,
    filesize: format.filesize ?? format.filesize_approx ?? null,
  };
}

function parseProgressLine(line: string): DownloadProgress | null {
  const index = line.indexOf(PROGRESS_PREFIX);
  if (index === -1) return null;
  const parts = line.slice(index + PROGRESS_PREFIX.length).split('|');
  const [status, downloaded, total, totalEstimate, speed, eta, vcodec, acodec] = parts;

  const hasVideo = Boolean(vcodec && vcodec !== 'none' && vcodec !== 'NA');
  const hasAudio = Boolean(acodec && acodec !== 'none' && acodec !== 'NA');
  const streamKind: DownloadProgress['streamKind'] =
    hasVideo && hasAudio ? 'both' : hasVideo ? 'video' : 'audio';

  return {
    status: status ?? 'downloading',
    downloadedBytes: numberOrNull(downloaded),
    totalBytes: numberOrNull(total) ?? numberOrNull(totalEstimate),
    speed: numberOrNull(speed),
    eta: numberOrNull(eta),
    streamKind,
  };
}

function numberOrNull(value: string | undefined): number | null {
  if (!value || value === 'NA' || value === 'None') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function findMediaFile(dir: string): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile() && entry.name.startsWith('source.'));
  if (files.length === 0) return null;
  // Prefer the largest, so a leftover fragment never wins over the real file.
  const sized = await Promise.all(
    files.map(async (file) => {
      const full = path.join(dir, file.name);
      const stat = await fs.stat(full);
      return { full, size: stat.size };
    }),
  );
  sized.sort((a, b) => b.size - a.size);
  return sized[0]?.full ?? null;
}

/**
 * Every track the platform lists: manual first, then automatic ones in the
 * spoken language, then the platform's machine translations of those - each
 * sorted by name. A translation is told apart by its URL (YouTube's `tlang=`),
 * so the picker can show the original first without hiding any language; the
 * same URL says which track it was translated from (`lang=`, `kind=asr`), so
 * the original can be fetched when the platform will not hand a translation over.
 */
export function captionTracks(raw: Pick<YtDlpInfo, 'subtitles' | 'automatic_captions'>): CaptionTrack[] {
  const collect = (
    table: YtDlpInfo['subtitles'],
    kind: CaptionTrack['kind'],
  ): CaptionTrack[] =>
    Object.entries(table ?? {})
      .filter(([lang, formats]) => lang !== 'live_chat' && (formats ?? []).some((f) => f.url))
      .map(([lang, formats]) => ({
        lang,
        name: formats?.find((f) => f.name)?.name ?? lang,
        kind,
        translated: kind === 'auto' && (formats ?? []).every((f) => !f.url || /[?&]tlang=/.test(f.url)),
        formats: [...new Set((formats ?? []).flatMap((f) => (f.ext ? [f.ext] : [])))],
        ...translatedFrom(formats),
      }))
      .sort((a, b) => Number(a.translated) - Number(b.translated) || a.name.localeCompare(b.name));
  return [...collect(raw.subtitles, 'manual'), ...collect(raw.automatic_captions, 'auto')];
}

/** The track a translation was made from, read from its URL (`lang=en&kind=asr&tlang=fr`), if it says. */
function translatedFrom(formats: Array<{ url?: string }> | undefined): { from?: { lang: string; kind: 'manual' | 'auto' } } {
  const url = (formats ?? []).find((f) => f.url && /[?&]tlang=/.test(f.url))?.url;
  if (!url) return {};
  try {
    const params = new URL(url).searchParams;
    const lang = params.get('lang');
    return lang ? { from: { lang, kind: params.get('kind') === 'asr' ? 'auto' : 'manual' } } : {};
  } catch {
    return {};
  }
}

/** `--sub-langs` takes regular expressions; a track's key is matched exactly. */
function exactLang(lang: string): string {
  return `^${lang.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
}

/** The formats a caption track is asked for, best first; every one is read by shared/timeline/captionFormats.ts. */
const CAPTION_FORMATS = 'vtt/json3/srv3/srv2/srv1/ttml/srt/best';
const CAPTION_FILE = /\.(vtt|json3|srv[123]|ttml|xml|dfxp|srt)$/i;

/**
 * yt-dlp has no explicit Shorts flag. A /shorts/ link is definitive; otherwise
 * a short vertical video is the practical signal.
 */
function detectShort(url: string, raw: YtDlpInfo, duration: number | null): boolean {
  const isShortsLink = (value: string) => value.toLowerCase().includes('/shorts/');
  if (isShortsLink(url) || isShortsLink(raw.webpage_url ?? '')) return true;
  const width = raw.width ?? 0;
  const height = raw.height ?? 0;
  return duration !== null && duration <= 180 && height > width && width > 0;
}

export interface CaptionDownload {
  url: string;
  lang: string;
  kind: 'manual' | 'auto';
  destDir: string;
  signal?: AbortSignal;
}

/**
 * One caption track as WebVTT on disk, for the ffmpeg pipeline (burn-in or a
 * subtitle stream). Whatever format the platform has is fetched and, when it
 * is not WebVTT already, converted - so a platform without WebVTT still works.
 */
export async function downloadCaptions(options: CaptionDownload): Promise<string> {
  const { text, format } = await downloadCaptionText(options);
  const file = path.join(options.destDir, 'captions.out.vtt');
  if (format === 'vtt') {
    await fs.writeFile(file, text, 'utf8');
    return file;
  }
  const cues = parseCaptions(text, format);
  if (cues.length === 0) throw new AppError(`The "${options.lang}" caption track is empty or could not be read.`, { code: 'no-captions', status: 404 });
  await fs.writeFile(file, writeVtt(cues), 'utf8');
  return file;
}

/**
 * One subtitle track as text, in whichever format the platform has - WebVTT
 * first, then YouTube's json3 or timed text (srv3/2/1), TTML or SRT; all are
 * read by shared/timeline/captionFormats.ts. yt-dlp is used rather than the
 * URL from the metadata so an expired signed URL is re-resolved. Warnings are
 * kept (not `--no-warnings`): they say why a track was not handed over.
 */
export async function downloadCaptionText(options: CaptionDownload): Promise<{ text: string; format: CaptionFormat }> {
  const tool = await requireTool('yt-dlp');
  await fs.mkdir(options.destDir, { recursive: true });
  const args = [
    ...tool.args,
    ...baseArgs().filter((arg) => arg !== '--no-warnings'),
    '--skip-download',
    options.kind === 'auto' ? '--write-auto-subs' : '--write-subs',
    '--sub-langs',
    exactLang(options.lang),
    '--sub-format',
    CAPTION_FORMATS,
    '-o',
    path.join(options.destDir, 'captions'),
    options.url,
  ];
  const result = await run(tool.command, args, { timeoutMs: METADATA_TIMEOUT_MS, env: await toolSpawnEnv(), signal: options.signal });
  if (result.code !== 0) throw classifyYtDlpError(result.stderr || result.stdout, 'captions');
  const entries = await fs.readdir(options.destDir);
  const file = entries.find((name) => name.startsWith('captions.') && !name.startsWith('captions.out.') && CAPTION_FILE.test(name));
  if (!file) {
    const reason = classifyYtDlpError(result.stderr, 'captions');
    throw new AppError(reason.code === 'captions' ? `The platform listed "${options.lang}" captions but did not hand them over.` : reason.message, { code: 'no-captions', status: 404, details: trimDetails(result.stderr) });
  }
  const text = await fs.readFile(path.join(options.destDir, file), 'utf8');
  const format = captionFormatFor(file.split('.').pop(), text);
  if (!format) throw new AppError(`The "${options.lang}" captions came in a form Framely cannot read (${file.split('.').pop()}).`, { code: 'unsupported-captions', status: 415 });
  return { text, format };
}


function pickThumbnail(raw: YtDlpInfo): string | null {
  if (raw.thumbnail) return raw.thumbnail;
  const thumbs = raw.thumbnails ?? [];
  const usable = thumbs.filter((t) => typeof t.url === 'string');
  if (usable.length === 0) return null;
  // Mid-size thumbnails look sharp on cards without a large download.
  const sorted = [...usable].sort((a, b) => (a.height ?? 0) - (b.height ?? 0));
  const preferred = sorted.find((t) => (t.height ?? 0) >= 180) ?? sorted[sorted.length - 1];
  return preferred?.url ?? null;
}
