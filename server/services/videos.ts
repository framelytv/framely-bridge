/**
 * In-memory registry of inspected videos.
 *
 * Holds the metadata the UI renders plus the short-lived stream URLs used for
 * preview at each available height and audio language, the storyboard sprite
 * URLs used for timeline thumbnails, and - for local files - the path on
 * disk. Nothing here is persisted: metadata is cheap to re-fetch and signed
 * URLs expire anyway.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeCodec,
  pickPreviewAudio,
  pickPreviewRenditions,
  pickPreviewStreams,
  pickStoryboard,
  type YtDlpFormat,
} from '../../shared/formats.js';
import { selectedFormatOf, type SelectedFormat } from '../../shared/importPlan.js';
import { fromFileUrl, parseMediaUrl } from '../../shared/url.js';
import type { ContainerFormat, VideoInfo } from '../../shared/bridgeTypes.js';
import { AppError } from '../lib/errors.js';
import { run } from '../lib/proc.js';
import { requireTool } from './deps.js';
import { extractSubtitle, probeMedia } from './ffmpeg.js';
import { effectiveTempDir, getSettings } from './settings.js';
import { autoPreviewHeight as resolveAutoPreview } from '../../shared/preview.js';
import { downloadCaptionText, downloadToFile, fetchMetadata } from './ytdlp.js';
import type { CaptionFormat } from '../../shared/timeline/captionFormats.js';

/** Which half of the preview a request is for. */
export type PreviewTrack = 'video' | 'audio';

interface StreamEntry {
  url: string;
  mimeType: string;
  /** Unix seconds at which the signed URL stops working. */
  expiresAt: number | null;
  /** True when this stream carries its own audio. */
  progressive: boolean;
  /** Headers the CDN expects (TikTok and Instagram refuse bare requests). */
  headers: Record<string, string>;
}

interface Entry {
  info: VideoInfo;
  /** Video renditions keyed by height. */
  videoByHeight: Map<number, StreamEntry>;
  /** The height "Auto" resolves to. */
  autoHeight: number | null;
  /** Audio streams keyed by language; `''` is the unlabelled/original track. */
  audioByLang: Map<string, StreamEntry>;
  storyboardUrls: string[];
  /** Absolute path for videos imported from disk. */
  localPath: string | null;
  /** Generated poster frame for local files. */
  localThumbnail: string | null;
  /** Caption text already fetched for preview, keyed by `kind:lang`. */
  /** kind:lang -> the track, fetched once; a request in flight is shared, a failed one forgotten. */
  captionCache: Map<string, Promise<CaptionText>>;
  /** A local file's text subtitle streams: caption key -> stream index (read with ffmpeg when asked). */
  subtitleStreams?: Map<string, number>;
  /** Download in progress for a platform whose CDN refuses direct requests. */
  previewCache: Promise<string> | null;
}

const videos = new Map<string, Entry>();

/** Metadata older than this is refetched rather than reused. */
const METADATA_TTL_MS = 60 * 60 * 1000;

/**
 * "Auto" preview follows the default quality in Settings: the tallest
 * rendition no taller than that (or the best there is for "best"), so what
 * you preview is what you set - never a fixed cap the user did not choose.
 */
export function autoPreviewHeight(heights: readonly number[]): number | null {
  // Without a project to match (the client normally asks for an exact height), the export default stands in.
  const settings = getSettings();
  return resolveAutoPreview(heights, { quality: settings.defaultQuality, preference: settings.defaultPreviewQuality });
}

const BROWSER_CONTAINERS = new Set(['.mp4', '.m4v', '.webm']);
const KNOWN_MEDIA = new Set(['.mp4', '.m4v', '.webm', '.mkv', '.mov', '.avi', '.wmv', '.flv', '.ts', '.mts', '.m2ts', '.mpg', '.mpeg', '.3gp', '.mp3', '.m4a', '.wav', '.flac', '.ogg', '.aac']);

export interface AddVideoResult {
  info: VideoInfo;
  cached: boolean;
  /** The formats a `selection` picked (Framely Bridge's import plan); absent without one. */
  selected?: SelectedFormat[];
}

/** Validates a link or path, fetches metadata and registers the video. */
export async function addVideo(rawUrl: string, force = false, selection?: { selector: string; sort?: string }): Promise<AddVideoResult> {
  const parsed = parseMediaUrl(rawUrl);
  if (parsed.kind === 'invalid' || !parsed.normalized || !parsed.source) {
    throw new AppError(parsed.reason ?? 'That link is not supported.', {
      code: 'invalid-url',
      status: 400,
    });
  }
  if (parsed.kind === 'playlist') {
    throw new AppError(
      'That is a playlist link. Use Batch to expand it into individual videos.',
      { code: 'is-playlist', status: 400 },
    );
  }
  if (parsed.kind === 'file') return addLocalFile(fromFileUrl(parsed.normalized), force);

  const existing = [...videos.values()].find((entry) => entry.info.url === parsed.normalized || (parsed.videoId !== null && entry.info.id === parsed.videoId));
  if (!force && existing && Date.now() - existing.info.fetchedAt < METADATA_TTL_MS) {
    return { info: existing.info, cached: true };
  }

  const { info, raw } = await fetchMetadata(parsed.normalized, parsed.source, selection);
  const selected = selection ? (raw.requested_formats?.length ? raw.requested_formats : raw.format_id ? [raw] : []).map(selectedFormatOf) : undefined;
  const formats = raw.formats ?? [];
  const streams = pickPreviewStreams(formats);
  const renditions = pickPreviewRenditions(formats);

  const videoByHeight = new Map<number, StreamEntry>();
  for (const format of renditions) {
    const entry = toEntry(format);
    if (entry && format.height) videoByHeight.set(format.height, entry);
  }
  // The stream picked for the light default is always offered as well.
  const defaultEntry = toEntry(streams?.video ?? null);
  if (defaultEntry && streams?.video?.height && !videoByHeight.has(streams.video.height)) {
    videoByHeight.set(streams.video.height, defaultEntry);
  }

  const autoHeight = autoPreviewHeight([...videoByHeight.keys()]);

  // One preview audio stream per language, plus the default under ''.
  const audioByLang = new Map<string, StreamEntry>();
  const defaultAudio = toEntry(streams?.audio ?? null);
  if (defaultAudio) audioByLang.set('', defaultAudio);
  for (const track of info.audioTracks) {
    const entry = toEntry(pickPreviewAudio(formats, track.lang));
    if (entry) audioByLang.set(track.lang, entry);
  }

  const storyboard = pickStoryboard(formats);
  const previous = videos.get(info.id);
  videos.set(info.id, {
    info,
    videoByHeight,
    autoHeight,
    audioByLang,
    storyboardUrls: (storyboard?.fragments ?? []).map((fragment) => fragment.url ?? '').filter(Boolean),
    localPath: null,
    localThumbnail: null,
    captionCache: previous?.captionCache ?? new Map(),
    previewCache: previous?.previewCache ?? null,
  });
  return { info, cached: false, ...(selected ? { selected } : {}) };
}

/**
 * TikTok, Instagram and X sign their media URLs to the session that fetched
 * the page, so a proxy cannot stream them piecemeal the way it streams
 * YouTube. For those, the preview is a small H.264 rendition fetched once by
 * yt-dlp into the temp folder and served from disk. Posts on these platforms
 * are short, so the wait is a few seconds and scrubbing is then instant.
 */
async function ensurePreviewCache(entry: Entry): Promise<string> {
  if (!entry.previewCache) {
    const destDir = path.join(effectiveTempDir(), 'preview-cache', entry.info.id);
    entry.previewCache = downloadToFile({
      url: entry.info.url,
      selector: 'best[ext=mp4][vcodec^=avc1][height<=720]/best[ext=mp4][height<=720]/best[ext=mp4]/best',
      destDir,
      container: 'mp4',
    }).catch((error: unknown) => {
      entry.previewCache = null;
      throw error;
    });
  }
  return entry.previewCache;
}

function needsPreviewCache(entry: Entry): boolean {
  return entry.info.source === 'tiktok' || entry.info.source === 'instagram' || entry.info.source === 'x';
}

/* ---------- Local files ---------- */

/** "English" for "eng" or "en", where the runtime knows it. */
function languageName(code: string): string | null {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
    return name && name.toLowerCase() !== code.toLowerCase() ? name : null;
  } catch {
    return null;
  }
}

/** Registers a video from disk, reading it with ffprobe. */
export async function addLocalFile(filePath: string, force = false): Promise<AddVideoResult> {
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase();
  if (!KNOWN_MEDIA.has(ext)) {
    throw new AppError(`"${path.basename(resolved)}" is not a media file this app can read.`, {
      code: 'invalid-file',
      status: 400,
    });
  }
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new AppError(`The file "${path.basename(resolved)}" could not be found.`, { code: 'missing-file', status: 404 });
  }
  if (!stat.isFile()) {
    throw new AppError('Choose a file, not a folder.', { code: 'invalid-file', status: 400 });
  }

  const id = `local_${crypto.createHash('sha1').update(resolved.toLowerCase()).digest('hex').slice(0, 12)}`;
  const existing = videos.get(id);
  if (!force && existing && existing.info.fetchedAt >= stat.mtimeMs) {
    return { info: existing.info, cached: true };
  }

  const probe = await probeMedia(resolved);
  // Its text subtitle streams, each under a key of its own (the language, numbered when two share one).
  const seen = new Map<string, number>();
  const subtitles = probe.subtitles.map((stream) => {
    const base = stream.language && /^[a-z]{2,3}$/i.test(stream.language) && stream.language !== 'und' ? stream.language.toLowerCase() : 'sub';
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const key = count === 1 ? base : `${base}-${count}`;
    return { key, index: stream.index, codec: stream.codec, name: stream.title || `${languageName(base) ?? 'Subtitles'}${count > 1 ? ` ${count}` : ''}` };
  });
  const codec = normalizeCodec(probe.videoCodec);
  const hasPicture = probe.videoCodec !== null && probe.width !== null;
  const playable = hasPicture ? BROWSER_CONTAINERS.has(ext) && codec !== 'other' : ['.mp3', '.m4a', '.wav', '.ogg', '.aac', '.flac'].includes(ext);
  const container: ContainerFormat[] = ext === '.webm' ? ['webm'] : ext === '.mp4' || ext === '.m4v' ? ['mp4'] : [];
  const fileUrl = `file:///${resolved.replace(/\\/g, '/').replace(/^\/+/, '')}`;
  const height = probe.height ?? null;

  const info: VideoInfo = {
    id,
    source: 'upload',
    url: fileUrl,
    webpageUrl: fileUrl,
    title: path.basename(resolved, ext),
    uploader: null,
    channelUrl: null,
    duration: probe.durationSeconds,
    thumbnail: null,
    isLive: false,
    ageLimit: 0,
    uploadDate: null,
    viewCount: null,
    qualities: [
      {
        id: 'best',
        label: height ? `Original (${height}p)` : 'Original',
        height,
        fps: null,
        videoCodecs: hasPicture ? [codec] : [],
        containers: container,
        progressive: true,
        approxBytes: stat.size,
      },
    ],
    formats: [],
    availableContainers: container,
    chapters: [],
    captions: subtitles.map((track) => ({ lang: track.key, name: track.name, kind: 'manual' as const, translated: false, formats: [track.codec], embedded: true })),
    audioTracks: [],
    isShort: Boolean(probe.width && probe.height && probe.height > probe.width && (probe.durationSeconds ?? 0) <= 180),
    width: probe.width,
    height: probe.height,
    previewQualities: playable && height ? [{ height, label: `${height}p`, codec }] : [],
    storyboard: null,
    previewAvailable: playable,
    previewSeparateAudio: false,
    fetchedAt: Date.now(),
  };

  const localThumbnail = hasPicture ? await generatePoster(resolved, id, probe.durationSeconds).catch(() => null) : null;
  if (localThumbnail) info.thumbnail = `local://${id}`;

  videos.set(id, {
    info,
    videoByHeight: new Map(),
    autoHeight: height,
    audioByLang: new Map(),
    storyboardUrls: [],
    localPath: resolved,
    localThumbnail,
    captionCache: new Map(),
    subtitleStreams: new Map(subtitles.map((track) => [track.key, track.index])),
    previewCache: null,
  });
  return { info, cached: false };
}

/** One JPEG frame from a tenth of the way in, for cards and lists. */
async function generatePoster(filePath: string, id: string, duration: number | null): Promise<string> {
  const tool = await requireTool('ffmpeg');
  const dir = path.join(effectiveTempDir(), 'posters');
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, `${id}.jpg`);
  const at = duration ? Math.min(duration * 0.1, 30) : 1;
  const result = await run(
    tool.command,
    [...tool.args, '-hide_banner', '-nostdin', '-y', '-ss', at.toFixed(2), '-i', filePath, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', target],
    { timeoutMs: 60_000 },
  );
  if (result.code !== 0) throw new Error(result.stderr);
  return target;
}

function toEntry(format: YtDlpFormat | null): StreamEntry | null {
  if (!format?.url) return null;
  return {
    url: format.url,
    mimeType: mimeForFormat(format),
    expiresAt: expiryFromUrl(format.url),
    progressive: (format.acodec ?? 'none') !== 'none' && (format.vcodec ?? 'none') !== 'none',
    headers: pickHeaders(format.http_headers),
  };
}

/** Only the headers that identify the requester; hop-by-hop ones stay out. */
function pickHeaders(headers: Record<string, string> | null | undefined): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (['user-agent', 'referer', 'origin', 'cookie', 'accept-language'].includes(key.toLowerCase())) picked[key] = value;
  }
  return picked;
}

export function getVideo(id: string): VideoInfo {
  return requireEntry(id).info;
}

export function listVideos(): VideoInfo[] {
  return [...videos.values()].map((entry) => entry.info);
}

export function removeVideo(id: string): boolean {
  const entry = videos.get(id);
  if (entry?.previewCache) {
    void entry.previewCache.then((file) => fs.rm(path.dirname(file), { recursive: true, force: true })).catch(() => undefined);
  }
  return videos.delete(id);
}

/** Absolute path when the video was imported from disk. */
export function localPathOf(id: string): string | null {
  return videos.get(id)?.localPath ?? null;
}

export interface PreviewSource {
  url: string;
  mimeType: string;
  /** The height actually served, for the client's "active" indicator. */
  height: number | null;
  headers: Record<string, string>;
  /** Set for local files: serve straight from disk. */
  localPath: string | null;
}

/**
 * Returns the direct stream URL for one half of the preview at the requested
 * height (or the automatic choice) and audio language, refreshing the
 * metadata first when the signed URL is at or near expiry.
 */
export async function getPreviewSource(
  id: string,
  track: PreviewTrack = 'video',
  force = false,
  height: number | null = null,
  lang: string | null = null,
): Promise<PreviewSource> {
  let entry = requireEntry(id);
  if (entry.localPath) {
    if (track === 'audio') {
      throw new AppError('Local files carry their own audio.', { code: 'no-preview', status: 409 });
    }
    return { url: '', mimeType: mimeForPath(entry.localPath), height: entry.autoHeight, headers: {}, localPath: entry.localPath };
  }
  if (needsPreviewCache(entry)) {
    if (track === 'audio') {
      throw new AppError('This video carries its own audio.', { code: 'no-preview', status: 409 });
    }
    const file = await ensurePreviewCache(entry);
    return { url: '', mimeType: 'video/mp4', height: entry.autoHeight, headers: {}, localPath: file };
  }
  let chosen = selectStream(entry, track, height, lang);

  const stale =
    force ||
    !chosen.stream ||
    (chosen.stream.expiresAt !== null && chosen.stream.expiresAt - 120 < Date.now() / 1000);

  if (stale) {
    await addVideo(entry.info.url, true);
    entry = requireEntry(id);
    chosen = selectStream(entry, track, height, lang);
  }

  if (!chosen.stream) {
    throw new AppError(
      track === 'audio'
        ? 'This video has no separate audio stream to preview.'
        : 'This video has no stream that the browser can play directly, so preview is unavailable.',
      { code: 'no-preview', status: 409 },
    );
  }
  return { url: chosen.stream.url, mimeType: chosen.stream.mimeType, height: chosen.height, headers: chosen.stream.headers, localPath: null };
}

function selectStream(
  entry: Entry,
  track: PreviewTrack,
  height: number | null,
  lang: string | null,
): { stream: StreamEntry | null; height: number | null } {
  if (track === 'audio') {
    const wanted = lang ? entry.audioByLang.get(lang) : undefined;
    return { stream: wanted ?? entry.audioByLang.get('') ?? null, height: null };
  }
  // The setting may have changed since the metadata was fetched: resolve "auto" now.
  const wanted = height ?? (entry.localPath ? entry.autoHeight : autoPreviewHeight([...entry.videoByHeight.keys()]));
  if (wanted !== null && entry.videoByHeight.has(wanted)) {
    return { stream: entry.videoByHeight.get(wanted)!, height: wanted };
  }
  // An unknown height falls back to the closest one that exists, never 404.
  const heights = [...entry.videoByHeight.keys()].sort((a, b) => b - a);
  if (heights.length === 0) return { stream: null, height: null };
  const closest =
    wanted === null
      ? (autoPreviewHeight(heights) ?? heights[0]!)
      : heights.reduce((best, h) => (Math.abs(h - wanted) < Math.abs(best - wanted) ? h : best), heights[0]!);
  return { stream: entry.videoByHeight.get(closest)!, height: closest };
}

/** Signed URL of one storyboard sprite sheet, re-resolving if it has expired. */
export async function getStoryboardUrl(id: string, index: number): Promise<string> {
  let entry = requireEntry(id);
  let url = entry.storyboardUrls[index];
  const expiry = expiryFromUrl(url ?? null);
  if (!url || (expiry !== null && expiry - 120 < Date.now() / 1000)) {
    await addVideo(entry.info.url, true);
    entry = requireEntry(id);
    url = entry.storyboardUrls[index];
  }
  if (!url) {
    throw new AppError('That storyboard sheet does not exist.', { code: 'no-storyboard', status: 404 });
  }
  return url;
}

/** Thumbnail for the local proxy endpoint: a remote URL, or a file on disk. */
export function getThumbnail(id: string): { url: string | null; localPath: string | null } {
  const entry = requireEntry(id);
  if (entry.localThumbnail) return { url: null, localPath: entry.localThumbnail };
  if (!entry.info.thumbnail) {
    throw new AppError('No thumbnail is available for this video.', {
      code: 'no-thumbnail',
      status: 404,
    });
  }
  return { url: entry.info.thumbnail, localPath: null };
}

export interface CaptionText { text: string; format: CaptionFormat }

/**
 * One caption track's text and its format, for the editor (which reads every
 * format the platform may have). The first request downloads it with yt-dlp;
 * requests while that runs share it, later ones are served from memory.
 */
export function getCaptionText(id: string, kind: 'manual' | 'auto', lang: string): Promise<CaptionText> {
  const entry = requireEntry(id);
  const key = `${kind}:${lang}`;
  const cached = entry.captionCache.get(key);
  if (cached) return cached;
  if (!entry.info.captions.some((track) => track.kind === kind && track.lang === lang)) {
    return Promise.reject(new AppError('This video has no such caption track.', { code: 'no-captions', status: 404 }));
  }
  const stream = entry.localPath ? entry.subtitleStreams?.get(lang) : undefined;
  const work = (async (): Promise<CaptionText> => {
    // A subtitle stream inside a local file: ffmpeg writes it out as WebVTT; nothing is downloaded.
    if (entry.localPath && stream !== undefined) return { text: await extractSubtitle(entry.localPath, stream), format: 'vtt' };
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ytc-captions-'));
    try {
      return await downloadCaptionText({ url: entry.info.url, lang, kind, destDir: dir });
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  })();
  entry.captionCache.set(key, work);
  // A failure is not kept: the next request tries again.
  work.catch(() => {
    if (entry.captionCache.get(key) === work) entry.captionCache.delete(key);
  });
  return work;
}

/** Ensures a video is loaded, adding it by URL when it is not. */
export async function ensureVideo(videoId: string, url: string): Promise<VideoInfo> {
  const entry = videos.get(videoId);
  if (entry) return entry.info;
  const { info } = await addVideo(url);
  return info;
}

function requireEntry(id: string): Entry {
  const entry = videos.get(id);
  if (!entry) {
    throw new AppError('That video is no longer loaded. Add it again.', {
      code: 'unknown-video',
      status: 404,
    });
  }
  return entry;
}

/** Content type the browser needs to pick the right decoder. */
function mimeForFormat(format: YtDlpFormat): string {
  const ext = (format.ext ?? '').toLowerCase();
  const audioOnly = (format.vcodec ?? 'none') === 'none';
  if (ext === 'm4a') return 'audio/mp4';
  if (ext === 'webm') {
    if (audioOnly) return 'audio/webm';
    const codec = normalizeCodec(format.vcodec);
    return codec === 'av1' ? 'video/webm; codecs="av01"' : 'video/webm';
  }
  return audioOnly ? 'audio/mp4' : 'video/mp4';
}

function mimeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.m4a') return 'audio/mp4';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.ogg') return 'audio/ogg';
  return 'video/mp4';
}

/** YouTube signs URLs with an `expire` query parameter (unix seconds). */
function expiryFromUrl(url: string | null): number | null {
  if (!url) return null;
  try {
    const value = new URL(url).searchParams.get('expire');
    if (!value) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
