/**
 * What the Bridge asks for, and what it reports having done.
 *
 * The format policy is the part that decides how many bytes an import
 * costs, and it has one trap worth a permanent test: filtering by frame
 * rate silently sacrifices resolution, while sorting does not. The rest is
 * the arithmetic behind the progress bar and the measured timings - both of
 * which must survive a download made of two files.
 */

import { describe, expect, it } from 'vitest';
import { bridgeFormatPolicy } from '../shared/formats.js';
import { BRIDGE_IMPORT_PROFILES, type BridgeImportProfile } from '../shared/bridge.js';

describe('the import format policy', () => {
  it('caps the height per profile and never filters by frame rate', () => {
    for (const [profile, expected] of [
      ['fast', 720],
      ['balanced', 1080],
      ['high', 2160],
    ] as const) {
      const policy = bridgeFormatPolicy(profile);
      expect(policy.selector, profile).toContain(`height<=${expected}`);
      expect(policy.sort, profile).toContain(`res:${expected}`);
      // A frame-rate *filter* would match a 480p30 stream on a 1080p60-only
      // video and quietly throw away three quarters of the resolution.
      expect(policy.selector, profile).not.toMatch(/fps\s*<=/);
      expect(policy.selector, profile).not.toMatch(/fps\s*=/);
    }
  });

  it('prefers 30 fps below resolution, so height is never traded for it', () => {
    const balanced = bridgeFormatPolicy('balanced');
    const fields = balanced.sort.split(',');
    expect(fields[0]).toBe('res:1080');
    expect(fields).toContain('fps:30');
    expect(fields.indexOf('res:1080')).toBeLessThan(fields.indexOf('fps:30'));
  });

  it('asks for what the browser can edit fastest, and never for a codec change', () => {
    const balanced = bridgeFormatPolicy('balanced');
    expect(balanced.sort).toContain('vcodec:h264');
    expect(balanced.sort).toContain('ext:mp4');
    // Nothing here may ask yt-dlp to re-encode: no --recode, no conversion.
    expect(JSON.stringify(balanced)).not.toMatch(/recode|convert|reencode/i);
  });

  it('keeps the source frame rate at the high profile', () => {
    expect(bridgeFormatPolicy('high').sort).not.toContain('fps:');
  });

  it('describes every profile for the screens that show it', () => {
    for (const profile of ['fast', 'balanced', 'high'] as BridgeImportProfile[]) {
      const info = BRIDGE_IMPORT_PROFILES[profile];
      expect(info.label.length).toBeGreaterThan(0);
      expect(info.note.length).toBeGreaterThan(0);
      expect(info.maxHeight).toBe(Number(/res:(\d+)/.exec(bridgeFormatPolicy(profile).sort)![1]));
    }
  });
});

/**
 * yt-dlp counts bytes per file. A merged download is two of them, so the
 * counter goes back to zero half way through; this is the arithmetic that
 * turns that into one rising number (server/services/bridge.ts).
 */
function accumulate(reports: Array<{ downloadedBytes: number | null; totalBytes: number | null }>): Array<{ downloaded: number; total: number | null }> {
  const transferred = { done: 0, current: 0 };
  return reports.map((progress) => {
    const current = progress.downloadedBytes ?? 0;
    if (current < transferred.current) transferred.done += transferred.current;
    transferred.current = current;
    return { downloaded: transferred.done + current, total: progress.totalBytes ? transferred.done + progress.totalBytes : null };
  });
}

describe('download progress across a merged download', () => {
  it('never goes backwards when the audio file starts', () => {
    const steps = accumulate([
      { downloadedBytes: 10, totalBytes: 100 },
      { downloadedBytes: 60, totalBytes: 100 },
      { downloadedBytes: 100, totalBytes: 100 },
      // The audio stream: yt-dlp's counter restarts.
      { downloadedBytes: 2, totalBytes: 20 },
      { downloadedBytes: 20, totalBytes: 20 },
    ]);
    const downloaded = steps.map((step) => step.downloaded);
    expect(downloaded).toEqual([10, 60, 100, 102, 120]);
    for (let index = 1; index < downloaded.length; index += 1) expect(downloaded[index]!).toBeGreaterThanOrEqual(downloaded[index - 1]!);
    expect(steps.at(-1)).toEqual({ downloaded: 120, total: 120 });
  });

  it('reports the whole download for the speed figure, not the last file', () => {
    const steps = accumulate([
      { downloadedBytes: 250_000_000, totalBytes: 250_000_000 },
      { downloadedBytes: 5_000_000, totalBytes: 5_000_000 },
    ]);
    // 255 MB across both files: a speed computed from the last one alone would be twenty times too slow.
    expect(steps.at(-1)!.downloaded).toBe(255_000_000);
  });

  it('leaves the total unknown rather than inventing one', () => {
    expect(accumulate([{ downloadedBytes: 10, totalBytes: null }])).toEqual([{ downloaded: 10, total: null }]);
  });
});
