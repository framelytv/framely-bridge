/**
 * ffmpeg / ffprobe integration.
 *
 * The primary clipping path points ffmpeg straight at the resolved YouTube
 * stream URLs with an input `-ss` seek, so only the byte ranges covering the
 * requested segment are ever transferred - no full download, no intermediate
 * copy of the source.
 */

import path from 'node:path';
import { frameFilter } from '../../shared/frame.js';
import type {
  AudioBitrate,
  CaptionMode,
  ContainerFormat,
  CutMode,
  FrameSpec,
  OutputFormat,
} from '../../shared/bridgeTypes.js';
import { AppError, classifyFfmpegError } from '../lib/errors.js';
import { run, spawnProcess } from '../lib/proc.js';
import { requireTool } from './deps.js';
import type { SelectedStream } from './ytdlp.js';

const PROBE_TIMEOUT_MS = 30_000;

/** Sent with every remote request so YouTube treats us like a normal client. */
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** Codecs each container accepts without transcoding. */
const CONTAINER_VIDEO_CODECS: Record<ContainerFormat, RegExp> = {
  mp4: /^(avc1|h264|hev1|hvc1|hevc|av01|mp4v)/i,
  webm: /^(vp8|vp08|vp9|vp09|av01)/i,
};
const CONTAINER_AUDIO_CODECS: Record<ContainerFormat, RegExp> = {
  mp4: /^(mp4a|aac|ac-3|ec-3|mp3)/i,
  webm: /^(opus|vorbis)/i,
};

export interface FfmpegProgress {
  /** Seconds of output written so far. */
  outSeconds: number;
  /** Encoding rate relative to realtime, e.g. 3.4 for `3.4x`. */
  speed: number | null;
  /** Bytes written so far. */
  totalSize: number | null;
}

export interface MediaProbe {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  /** Text subtitle streams in the file (bitmap ones - PGS, DVD, DVB - are pictures, not text, and are left out). */
  subtitles: Array<{ index: number; codec: string; language: string | null; title: string | null }>;
}

/** Subtitle codecs that are text, which ffmpeg can write out as WebVTT. */
const TEXT_SUBTITLES = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'microdvd', 'subviewer', 'jacosub', 'sami', 'realtext', 'stl', 'ttml']);

/** One text subtitle stream of a local file, as WebVTT (ffmpeg converts it; the file is not changed). */
export async function extractSubtitle(filePath: string, streamIndex: number, signal?: AbortSignal): Promise<string> {
  const tool = await requireTool('ffmpeg');
  const result = await run(tool.command, [...tool.args, '-hide_banner', '-nostdin', '-v', 'error', '-i', filePath, '-map', `0:${streamIndex}`, '-f', 'webvtt', 'pipe:1'], { timeoutMs: PROBE_TIMEOUT_MS * 4, ...(signal ? { signal } : {}) });
  if (result.code !== 0 || !result.stdout.trim()) {
    throw new AppError(`The subtitles in ${path.basename(filePath)} could not be read.`, { code: 'no-captions', status: 404, details: result.stderr });
  }
  return result.stdout;
}

/** A prepared subtitle file to include in the output. */
export interface CaptionInput {
  /** Absolute path to an SRT whose timing already matches the clip. */
  path: string;
  mode: CaptionMode;
  /** libass `force_style` string; only used when burning in. */
  style: string;
}

export interface ClipRequest {
  /** Picture stream, or for MP3 output the audio stream to convert. */
  video: SelectedStream | { localPath: string };
  audio: SelectedStream | null;
  /** Seconds into the source. */
  start: number;
  /** Clip length in seconds. `null` means "to the end". */
  duration: number | null;
  container: OutputFormat;
  cutMode: CutMode;
  /** MP3 bitrate; ignored for video containers. */
  audioBitrate?: AudioBitrate;
  captions?: CaptionInput | null;
  /**
   * Absolute path to an ASS script of user text overlays. Must sit in the
   * same directory as any burned caption file, because ffmpeg runs there.
   */
  overlaysPath?: string | null;
  /** Output shape; `null` keeps the source picture. */
  frame?: FrameSpec | null;
  /**
   * Bring the picture and sound to one exact size, frame rate and audio
   * layout. Pieces of different videos joined into one file must match, so
   * a sequence export sets this on every piece; it forces a re-encode.
   */
  normalize?: NormalizeTarget | null;
  outputPath: string;
  onProgress?: (progress: FfmpegProgress) => void;
  signal?: AbortSignal;
}

export interface NormalizeTarget {
  width: number;
  height: number;
  fps: number;
}

/**
 * Scales the picture to fit inside the target and pads it to exactly that
 * size, then fixes the frame rate, so every piece of a sequence matches.
 */
export function normalizeFilter(target: NormalizeTarget): string {
  const w = Math.max(2, Math.round(target.width / 2) * 2);
  const h = Math.max(2, Math.round(target.height / 2) * 2);
  return `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=bicubic,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${target.fps},format=yuv420p`;
}

function isLocal(input: ClipRequest['video']): input is { localPath: string } {
  return 'localPath' in input;
}

/**
 * Decides whether the streams can simply be copied into the container.
 * `fast` cut mode still requires codec compatibility; when it is missing the
 * job transparently upgrades to a re-encode rather than failing.
 */
export function canStreamCopy(
  container: ContainerFormat,
  videoCodec: string | null,
  audioCodec: string | null,
): boolean {
  const videoOk = videoCodec ? CONTAINER_VIDEO_CODECS[container].test(videoCodec) : true;
  const audioOk = audioCodec ? CONTAINER_AUDIO_CODECS[container].test(audioCodec) : true;
  return videoOk && audioOk;
}

/** Encoder flags for an accurate (re-encoded) cut. */
function encodeArgs(container: ContainerFormat): string[] {
  if (container === 'mp4') {
    return [
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-movflags', '+faststart',
    ];
  }
  return [
    '-c:v', 'libvpx-vp9',
    '-crf', '32',
    '-b:v', '0',
    '-row-mt', '1',
    '-cpu-used', '4',
    '-deadline', 'good',
    '-c:a', 'libopus',
    '-b:a', '160k',
  ];
}

/** Audio-only output: drop the picture and encode with LAME. */
function mp3Args(bitrate: AudioBitrate): string[] {
  return ['-vn', '-c:a', 'libmp3lame', '-b:a', `${bitrate}k`, '-id3v2_version', '3'];
}

function copyArgs(container: ContainerFormat): string[] {
  const args = ['-c', 'copy', '-avoid_negative_ts', 'make_zero'];
  if (container === 'mp4') args.push('-movflags', '+faststart');
  return args;
}

/** Input flags that make long-running HTTPS reads survive transient drops. */
function remoteInputArgs(): string[] {
  return [
    '-user_agent', USER_AGENT,
    '-referer', 'https://www.youtube.com/',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_on_network_error', '1',
    '-reconnect_delay_max', '10',
    '-multiple_requests', '1',
  ];
}

/** Builds the full argument list for a clip. Exported for unit testing. */
export function buildClipArgs(request: ClipRequest): string[] {
  const args: string[] = ['-hide_banner', '-nostdin', '-y'];

  const videoIsLocal = isLocal(request.video);
  const videoSource = videoIsLocal
    ? (request.video as { localPath: string }).localPath
    : (request.video as SelectedStream).url;

  const addInput = (source: string, remote: boolean) => {
    if (remote) args.push(...remoteInputArgs());
    // `-ss` before `-i` seeks without decoding everything before the cut point,
    // which for a remote input means only the needed ranges are requested.
    if (request.start > 0) args.push('-ss', request.start.toFixed(3));
    args.push('-i', source);
  };

  addInput(videoSource, !videoIsLocal);
  if (request.audio) addInput(request.audio.url, true);

  const captions = request.container === 'mp3' ? null : (request.captions ?? null);
  const embed = captions?.mode === 'embed' ? captions : null;
  const burn = captions?.mode === 'burn' ? captions : null;
  const overlays = request.container === 'mp3' ? null : (request.overlaysPath ?? null);
  const frame = request.container === 'mp3' ? null : frameFilter(request.frame ?? null);
  const normalize = request.container === 'mp3' ? null : (request.normalize ?? null);

  // Embedded subtitles ride along as one more input, after video and audio.
  // Every input must precede `-t`, otherwise `-t` would bind to the last
  // input instead of limiting the output.
  const subtitleInputIndex = request.audio ? 2 : 1;
  if (embed) args.push('-i', embed.path);

  if (request.duration !== null && request.duration > 0) {
    args.push('-t', request.duration.toFixed(3));
  }

  if (request.container === 'mp3') {
    // The first input is the audio stream itself (or a progressive file).
    args.push('-map', '0:a:0');
    args.push(...mp3Args(request.audioBitrate ?? 192));
    args.push('-progress', 'pipe:1', '-nostats', '-loglevel', 'error');
    args.push(request.outputPath);
    return args;
  }

  args.push('-map', '0:v:0');
  args.push('-map', request.audio ? '1:a:0' : '0:a:0?');
  if (embed) args.push('-map', `${subtitleInputIndex}:s:0`);
  else args.push('-sn');
  args.push('-dn');

  const videoCodec = videoIsLocal ? null : (request.video as SelectedStream).vcodec;
  const audioCodec = request.audio
    ? request.audio.acodec
    : videoIsLocal
      ? null
      : (request.video as SelectedStream).acodec;

  // Burning text into the picture is a filter, which rules out stream copy.
  const copyable = !burn && !overlays && !frame && !normalize && canStreamCopy(request.container, videoCodec, audioCodec);
  args.push(...(request.cutMode === 'fast' && copyable ? copyArgs(request.container) : encodeArgs(request.container)));
  // Sequence pieces are joined by stream copy, so their audio must match too.
  if (normalize) args.push('-ar', '48000', '-ac', '2');

  // Filters are given bare filenames and ffmpeg runs in their directory, which
  // sidesteps the escaping rules for drive letters and backslashes inside a
  // filtergraph. Captions render first so overlays sit on top of them.
  // The frame is applied first so captions and text are laid out on the
  // picture the viewer will actually see.
  // Text is laid out on the picture the preview showed - the framed source -
  // so it goes on before a sequence piece is scaled and padded to the common size.
  const filters: string[] = [];
  if (frame) filters.push(frame);
  if (burn) filters.push(`subtitles=${path.basename(burn.path)}:force_style='${burn.style}'`);
  if (overlays) filters.push(`subtitles=${path.basename(overlays)}`);
  if (normalize) filters.push(normalizeFilter(normalize));
  if (filters.length > 0) args.push('-vf', filters.join(','));
  if (embed) {
    args.push('-c:s', request.container === 'mp4' ? 'mov_text' : 'webvtt');
    // Tag the track so players list it sensibly.
    args.push('-metadata:s:s:0', 'language=und');
  }

  args.push('-progress', 'pipe:1', '-nostats', '-loglevel', 'error');
  args.push(request.outputPath);
  return args;
}

/** Runs a clip/convert operation, reporting progress against `totalSeconds`. */
export async function runClip(request: ClipRequest): Promise<void> {
  const burn = request.captions?.mode === 'burn' ? request.captions : null;
  const filterFile = burn?.path ?? request.overlaysPath ?? null;
  await runFfmpeg(buildClipArgs(request), {
    onProgress: request.onProgress,
    signal: request.signal,
    cwd: filterFile && request.container !== 'mp3' ? path.dirname(filterFile) : undefined,
  });
}

export interface ConvertRequest {
  inputPath: string;
  outputPath: string;
  container: ContainerFormat;
  onProgress?: (progress: FfmpegProgress) => void;
  signal?: AbortSignal;
}

/**
 * Converts a finished file into the requested container, copying streams when
 * the codecs already fit so no quality is lost and no time is wasted.
 */
export async function runConvert(request: ConvertRequest): Promise<void> {
  const probe = await probeMedia(request.inputPath);
  const copyable = canStreamCopy(request.container, probe.videoCodec, probe.audioCodec);
  const args = [
    '-hide_banner', '-nostdin', '-y',
    '-i', request.inputPath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-sn', '-dn',
    ...(copyable ? copyArgs(request.container) : encodeArgs(request.container)),
    '-progress', 'pipe:1', '-nostats', '-loglevel', 'error',
    request.outputPath,
  ];
  await runFfmpeg(args, { onProgress: request.onProgress, signal: request.signal });
}

interface RunFfmpegOptions {
  onProgress?: (progress: FfmpegProgress) => void;
  signal?: AbortSignal;
  cwd?: string;
}

async function runFfmpeg(args: string[], options: RunFfmpegOptions): Promise<void> {
  const tool = await requireTool('ffmpeg');

  let stderr = '';
  const state: FfmpegProgress = { outSeconds: 0, speed: null, totalSize: null };

  const handle = spawnProcess(tool.command, [...tool.args, ...args], {
    signal: options.signal,
    cwd: options.cwd,
    onStdoutLine: (line) => {
      const separator = line.indexOf('=');
      if (separator === -1) return;
      const key = line.slice(0, separator).trim();
      const value = line.slice(separator + 1).trim();
      switch (key) {
        case 'out_time_us':
        case 'out_time_ms': {
          // Both keys are reported in microseconds by ffmpeg, despite the name.
          const micros = Number(value);
          if (Number.isFinite(micros) && micros >= 0) state.outSeconds = micros / 1_000_000;
          break;
        }
        case 'total_size': {
          const size = Number(value);
          state.totalSize = Number.isFinite(size) ? size : null;
          break;
        }
        case 'speed': {
          const speed = Number.parseFloat(value.replace('x', ''));
          state.speed = Number.isFinite(speed) ? speed : null;
          break;
        }
        case 'progress': {
          options.onProgress?.({ ...state });
          break;
        }
        default:
          break;
      }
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
    throw classifyFfmpegError(stderr || result.stderr);
  }
}

export interface ConcatRequest {
  /** Absolute paths, all produced with identical encoder settings. */
  inputs: string[];
  outputPath: string;
  container: OutputFormat;
  signal?: AbortSignal;
}

/**
 * Joins already-encoded sections with the concat demuxer and stream copy.
 * Every input came out of `runClip` with the same settings, so no re-encode
 * is needed and the join costs seconds, not minutes.
 */
export async function runConcat(request: ConcatRequest): Promise<void> {
  if (request.inputs.length === 0) {
    throw new AppError('There is nothing to join.', { code: 'internal', status: 500 });
  }
  const listPath = path.join(path.dirname(request.outputPath), 'concat.txt');
  const fs = await import('node:fs/promises');
  // The concat demuxer wants forward slashes and quotes around each path.
  const lines = request.inputs.map((input) => `file '${input.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
  await fs.writeFile(listPath, `${lines.join('\n')}\n`, 'utf8');

  const args = [
    '-hide_banner', '-nostdin', '-y',
    '-f', 'concat', '-safe', '0',
    '-i', listPath,
    '-c', 'copy',
    ...(request.container === 'mp4' ? ['-movflags', '+faststart'] : []),
    '-progress', 'pipe:1', '-nostats', '-loglevel', 'error',
    request.outputPath,
  ];
  await runFfmpeg(args, { signal: request.signal });
}

/** Reads duration, resolution and codecs from a local file. */
export async function probeMedia(filePath: string): Promise<MediaProbe> {
  const tool = await requireTool('ffprobe');
  const result = await run(
    tool.command,
    [
      ...tool.args,
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-show_entries', 'stream=index,codec_type,codec_name,width,height:stream_tags=language,title',
      '-of', 'json',
      filePath,
    ],
    { timeoutMs: PROBE_TIMEOUT_MS },
  );

  if (result.code !== 0) {
    throw new AppError(`Could not inspect ${path.basename(filePath)}.`, {
      code: 'probe-failed',
      status: 502,
      details: result.stderr,
    });
  }

  try {
    const parsed = JSON.parse(result.stdout) as {
      format?: { duration?: string };
      streams?: Array<{
        index?: number;
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        tags?: { language?: string; title?: string };
      }>;
    };
    const streams = parsed.streams ?? [];
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    const duration = Number(parsed.format?.duration);
    return {
      durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
      width: video?.width ?? null,
      height: video?.height ?? null,
      videoCodec: video?.codec_name ?? null,
      audioCodec: audio?.codec_name ?? null,
      subtitles: streams
        .filter((s) => s.codec_type === 'subtitle' && typeof s.index === 'number' && TEXT_SUBTITLES.has(s.codec_name ?? ''))
        .map((s) => ({ index: s.index!, codec: s.codec_name!, language: s.tags?.language ?? null, title: s.tags?.title ?? null })),
    };
  } catch {
    throw new AppError(`Could not read media details for ${path.basename(filePath)}.`, {
      code: 'probe-failed',
      status: 502,
      details: result.stdout,
    });
  }
}
