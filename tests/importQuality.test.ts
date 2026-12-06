/**
 * Import quality from real platform format lists: only resolutions that
 * exist are offered, 4K is not pretended where there is none, HDR is noted
 * and the standard version fetched, and what the Bridge asks yt-dlp for
 * matches what was offered.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isQualityChoice, qualityOffers, qualityPolicy, wantsProxy, type OfferFormat } from '../shared/importQuality.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const load = (name: string): { duration: number; formats: OfferFormat[] } => JSON.parse(fs.readFileSync(path.join(fixtures, name), 'utf8'));
const GB = 1024 ** 3;

describe('what a link offers', () => {
  it('a 4K YouTube video: every real tier, standard (not HDR) VP9 at 4K, direct downloads with sizes', () => {
    const { duration, formats } = load('formats-youtube-4k.json');
    const offers = qualityOffers(formats, duration, { maxBytes: 2 * GB, canTranscode: true });
    expect(offers.map((offer) => offer.tier)).toEqual([2160, 1440, 1080, 720, 480, 360]);
    const uhd = offers[0]!;
    expect(uhd.name).toBe('4K');
    expect(uhd.detail).toBe('2160p60 · VP9');
    expect(uhd.hdr).toBe(true);
    expect(uhd.path).toBe('remux');
    // 942 MB of video plus the audio: known, not guessed from a bitrate.
    expect(uhd.approxBytes).toBeGreaterThan(940_000_000);
    expect(uhd.approxBytes).toBeLessThan(960_000_000);
    const fullHd = offers.find((offer) => offer.tier === 1080)!;
    expect(fullHd.detail).toBe('1080p60 · H.264');
    expect(fullHd.recommended).toBe(true);
    expect(offers.filter((offer) => offer.recommended)).toHaveLength(1);
  });

  it('a 1080p video offers no 4K and no 1440p', () => {
    const { duration, formats } = load('formats-youtube-1080.json');
    const offers = qualityOffers(formats, duration, { maxBytes: 2 * GB, canTranscode: true });
    expect(offers[0]!.tier).toBe(1080);
    expect(offers.some((offer) => offer.tier > 1080)).toBe(false);
  });

  it('marks what a browser cannot hold instead of offering it', () => {
    const { duration, formats } = load('formats-youtube-4k.json');
    const offers = qualityOffers(formats, duration, { maxBytes: 500 * 1024 * 1024, canTranscode: true });
    expect(offers[0]!.tooLarge).toBe(true);
    expect(offers.find((offer) => offer.recommended)!.tooLarge).toBe(false);
  });

  it('names a portrait video by its shorter side, and caps by its real height', () => {
    const offers = qualityOffers(
      [
        { format_id: 'v1', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'none', width: 1080, height: 1920, fps: 30, filesize: 50_000_000, protocol: 'https' },
        { format_id: 'v2', ext: 'mp4', vcodec: 'avc1.4d401f', acodec: 'none', width: 720, height: 1280, fps: 30, filesize: 25_000_000, protocol: 'https' },
        { format_id: 'a', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, filesize: 1_000_000, protocol: 'https' },
      ],
      60,
      { maxBytes: 2 * GB, canTranscode: true },
    );
    expect(offers.map((offer) => [offer.name, offer.height, offer.tier])).toEqual([['Full HD', 1920, 1080], ['HD', 1280, 720]]);
    const policy = qualityPolicy({ height: offers[0]!.height, tier: offers[0]!.tier });
    expect(policy.selector).toContain('height<=1920');
    expect(policy.sort.startsWith('res:1080,hdr:sdr,vcodec:h264')).toBe(true);
  });
});

describe('what the Bridge asks for', () => {
  it('prefers H.264 up to Full HD and VP9 above it, standard dynamic range and direct downloads', () => {
    expect(qualityPolicy({ height: 1080, tier: 1080 })).toEqual({ selector: 'bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b', sort: 'res:1080,hdr:sdr,vcodec:h264,acodec:m4a,proto:https,ext:mp4' });
    expect(qualityPolicy({ height: 2160, tier: 2160 }).sort).toBe('res:2160,hdr:sdr,vcodec:vp9,acodec:m4a,proto:https,ext:mp4');
    expect(qualityPolicy('best')).toEqual({ selector: 'bv*+ba/b', sort: 'res,hdr:sdr,vcodec:vp9,acodec:m4a,proto:https,ext:mp4' });
  });

  it('validates choices from a page', () => {
    expect(isQualityChoice('best')).toBe(true);
    expect(isQualityChoice({ height: 2160, tier: 2160 })).toBe(true);
    expect(isQualityChoice({ height: 2160, tier: 999 })).toBe(false);
    expect(isQualityChoice({ height: '2160;rm -rf', tier: 2160 })).toBe(false);
    expect(isQualityChoice(1080)).toBe(false);
    expect(isQualityChoice(null)).toBe(false);
  });

  it('offers an editing copy above Full HD only', () => {
    expect(wantsProxy(2160, 3840)).toBe(true);
    expect(wantsProxy(1440, 2560)).toBe(true);
    expect(wantsProxy(1920, 1080)).toBe(false);
    expect(wantsProxy(1080, 1920)).toBe(false);
  });
});
