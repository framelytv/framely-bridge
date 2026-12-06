/**
 * Choosing what to import from a link.
 *
 * Four different things are easy to confuse, so they are kept apart:
 *
 *   source quality   what the platform offers (this module reads it from
 *                    yt-dlp's format list - nothing is assumed)
 *   import quality   what the person chooses to bring in; never more than
 *                    the source has, and the offer says so rather than
 *                    silently handing over less
 *   editing quality  what the preview plays: for 4K a lighter editing copy
 *                    (a proxy) keeps scrubbing smooth
 *   export quality   what the file is rendered at, from the original
 *
 * `qualityOffers` turns the format list into the options a person sees -
 * one per real resolution, with the frame rate, codec, HDR availability,
 * an approximate size and how much work the Bridge will do - and
 * `qualityPolicy` is exactly what the Bridge then asks yt-dlp for.
 */

import { planImport, selectedFormatOf, videoCodecOf, type ImportPath, type VideoCodec } from './importPlan.js';

/** The fields of a yt-dlp format this module reads. */
export interface OfferFormat {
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
  tbr?: number | null;
  vbr?: number | null;
  abr?: number | null;
  dynamic_range?: string | null;
  format_note?: string | null;
}

/**
 * What an import asks for: the best the source has, or at most this many
 * pixels tall - the *actual* height of the offer picked (a portrait Full HD
 * video is 1920 tall), so the cap never excludes the very version chosen.
 */
export type QualityChoice = 'best' | { height: number; tier: number };

export const QUALITY_TIERS = [2160, 1440, 1080, 720, 480, 360] as const;

export function isQualityChoice(value: unknown): value is QualityChoice {
  if (value === 'best') return true;
  if (!value || typeof value !== 'object') return false;
  const { height, tier } = value as { height?: unknown; tier?: unknown };
  return typeof height === 'number' && Number.isInteger(height) && height >= 144 && height <= 4320 && QUALITY_TIERS.includes(tier as never);
}

export interface QualityOffer {
  /** The tier: 2160, 1440, 1080, 720, 480 or 360 (by the shorter side). */
  tier: number;
  /** Actual pixel height the Bridge will fetch; what the import request sends. */
  height: number;
  width: number | null;
  /** "4K", "1440p", "Full HD"... */
  name: string;
  /** "2160p60 · VP9", for the detail line. */
  detail: string;
  fps: number | null;
  codec: VideoCodec;
  /** The platform also has an HDR version at this height (Framely fetches the standard one). */
  hdr: boolean;
  /** Picture and sound together, bytes; null when the platform does not say and the bitrate is unknown. */
  approxBytes: number | null;
  /** What the Bridge does with it: copy it as is, copy into MP4, or convert. */
  path: ImportPath;
  hasAudio: boolean;
  /** Larger than a browser can keep; not selectable. */
  tooLarge: boolean;
  recommended: boolean;
}

const MIN_HEIGHT = 144;
/** Above this, playback in the editor benefits from a lighter editing copy. */
export const PROXY_ABOVE_HEIGHT = 1080;

const hasVideo = (format: OfferFormat): boolean => !!format.vcodec && format.vcodec !== 'none';
const hasAudio = (format: OfferFormat): boolean => !!format.acodec && format.acodec !== 'none';
const isHdr = (format: OfferFormat): boolean => !!format.dynamic_range && format.dynamic_range.toUpperCase() !== 'SDR';

function bytesOf(format: OfferFormat, duration: number | null, kbps: number | null | undefined = format.tbr): number | null {
  const size = format.filesize ?? format.filesize_approx ?? null;
  if (size && size > 0) return size;
  if (kbps && duration && duration > 0) return Math.round((kbps * 1000 / 8) * duration);
  return null;
}

/** Codec preference: H.264 up to 1080p (plays everywhere, streams directly); above, VP9 (hardware-decoded widely) before AV1. */
function codecRank(codec: VideoCodec, height: number): number {
  const order: VideoCodec[] = height <= 1080 ? ['h264', 'vp9', 'av1', 'vp8', 'hevc', 'other', 'unknown'] : ['vp9', 'av1', 'h264', 'hevc', 'vp8', 'other', 'unknown'];
  const index = order.indexOf(codec);
  return index === -1 ? order.length : index;
}

/** The format yt-dlp will pick at a height under `qualityPolicy` (same preferences, in the same order). */
function pickAtHeight(formats: OfferFormat[], height: number): OfferFormat | null {
  const candidates = formats.filter((format) => hasVideo(format) && format.height === height);
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => {
    const hdr = Number(isHdr(a)) - Number(isHdr(b));
    if (hdr !== 0) return hdr;
    const codec = codecRank(videoCodecOf(a.vcodec), height) - codecRank(videoCodecOf(b.vcodec), height);
    if (codec !== 0) return codec;
    const fps = (b.fps ?? 0) - (a.fps ?? 0);
    if (fps !== 0) return fps;
    const direct = Number(!/m3u8|dash/i.test(b.protocol ?? '')) - Number(!/m3u8|dash/i.test(a.protocol ?? ''));
    if (direct !== 0) return direct;
    const mp4 = Number((b.ext ?? '') === 'mp4') - Number((a.ext ?? '') === 'mp4');
    if (mp4 !== 0) return mp4;
    return (b.tbr ?? 0) - (a.tbr ?? 0);
  })[0]!;
}

function bestAudio(formats: OfferFormat[]): OfferFormat | null {
  const audio = formats.filter((format) => hasAudio(format) && !hasVideo(format));
  if (audio.length === 0) return null;
  return [...audio].sort((a, b) => Number((b.ext ?? '') === 'm4a') - Number((a.ext ?? '') === 'm4a') || (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0))[0]!;
}

export function qualityName(height: number): string {
  if (height >= 4320) return '8K';
  if (height >= 2160) return '4K';
  if (height >= 1440) return '1440p';
  if (height >= 1080) return 'Full HD';
  if (height >= 720) return 'HD';
  return `${height}p`;
}

const CODEC_LABEL: Record<VideoCodec, string> = { h264: 'H.264', hevc: 'HEVC', vp9: 'VP9', vp8: 'VP8', av1: 'AV1', other: 'other codec', unknown: '', none: '' };

/** The tier a picture falls under, by its shorter side. */
function tierFor(height: number): number {
  if (height >= 2160) return 2160;
  if (height >= 1440) return 1440;
  if (height >= 1080) return 1080;
  if (height >= 720) return 720;
  if (height >= 480) return 480;
  return 360;
}

/**
 * The options offered for a source, highest first: one per quality tier the
 * platform really has (a vertical 1080×1920 video is "Full HD", not 4K),
 * each with what it costs. `best` is not repeated; the first offer is it.
 */
export function qualityOffers(formats: readonly OfferFormat[], duration: number | null, options: { maxBytes: number; canTranscode: boolean }): QualityOffer[] {
  const list = [...formats];
  const audio = bestAudio(list);
  const audioBytes = audio ? bytesOf(audio, duration, audio.abr ?? audio.tbr) : 0;
  // A tier is named by the *shorter* side, so portrait video is judged like landscape.
  const tierOf = (format: OfferFormat): number => Math.min(format.height ?? 0, format.width ?? format.height ?? 0) || (format.height ?? 0);
  const byTier = new Map<number, number>();
  for (const format of list) {
    if (!hasVideo(format) || !format.height || format.height < MIN_HEIGHT) continue;
    const tier = tierFor(tierOf(format));
    // Within a tier, the tallest height present is the one offered.
    byTier.set(tier, Math.max(byTier.get(tier) ?? 0, format.height));
  }
  const offers: QualityOffer[] = [];
  for (const [tier, height] of [...byTier.entries()].sort((a, b) => b[0] - a[0])) {
    const video = pickAtHeight(list, height);
    if (!video) continue;
    const progressive = hasAudio(video);
    const pair = progressive || !audio ? [video] : [video, audio];
    const plan = planImport(pair.map((format) => selectedFormatOf(format)), options.canTranscode);
    const videoBytes = bytesOf(video, duration, video.vbr ?? video.tbr);
    const approxBytes = videoBytes === null ? null : videoBytes + (progressive ? 0 : audioBytes ?? 0);
    const fps = video.fps ? Math.round(video.fps) : null;
    const codec = videoCodecOf(video.vcodec);
    const tierHeight = tierOf(video);
    offers.push({
      tier,
      height,
      width: video.width ?? null,
      name: qualityName(tierHeight),
      detail: [`${tierHeight}p${fps && fps > 30 ? fps : ''}`, CODEC_LABEL[codec]].filter(Boolean).join(' · '),
      fps,
      codec,
      hdr: list.some((format) => format.height === height && hasVideo(format) && isHdr(format)),
      approxBytes,
      path: plan.path,
      hasAudio: progressive || audio !== null,
      tooLarge: approxBytes !== null && approxBytes > options.maxBytes,
      recommended: false,
    });
  }
  // Recommended: the sharpest that still plays smoothly without a proxy and fits.
  const recommended = offers.find((offer) => offer.tier <= 1080 && !offer.tooLarge) ?? offers.find((offer) => !offer.tooLarge);
  if (recommended) recommended.recommended = true;
  return offers;
}

/**
 * The yt-dlp selection for a choice. `-f` caps the height (anything the
 * platform has up to it); `-S` orders what is left: resolution first (so a
 * height is never traded away), then standard over HDR (browsers show HDR
 * washed out on a canvas), then the codec that suits the height, AAC audio,
 * a direct download over segments (a known size, honest progress) and MP4.
 * The frame rate is kept as published.
 */
export function qualityPolicy(choice: QualityChoice): { selector: string; sort: string } {
  const cap = choice === 'best' ? null : choice.height;
  const selector = cap ? `bv*[height<=${cap}]+ba/b[height<=${cap}]/bv*+ba/b` : 'bv*+ba/b';
  // `res` sorts by the shorter side - the tier - so a portrait Full HD video (1080 × 1920) is found by 1080.
  const vcodec = choice !== 'best' && choice.tier <= 1080 ? 'vcodec:h264' : 'vcodec:vp9';
  const sort = [choice === 'best' ? 'res' : `res:${choice.tier}`, 'hdr:sdr', vcodec, 'acodec:m4a', 'proto:https', 'ext:mp4'].join(',');
  return { selector, sort };
}

/** Whether an import at this height gets an editing copy offered. */
export function wantsProxy(height: number | null, width: number | null = null): boolean {
  const shorter = Math.min(height ?? 0, width ?? height ?? 0) || (height ?? 0);
  return shorter > PROXY_ABOVE_HEIGHT;
}
