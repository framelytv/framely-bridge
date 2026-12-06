import { describe, expect, it } from 'vitest';
import { classifyFfmpegError, classifyYtDlpError, trimDetails } from '../server/lib/errors.js';

describe('classifyYtDlpError', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['ERROR: [youtube] abc: Private video. Sign in if you have been granted access', 'private', /private/i],
    ['ERROR: [youtube] abc: Join this channel to get access to members-only content', 'members-only', /members/i],
    ['ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.', 'age-restricted', /age-restricted/i],
    ['ERROR: [youtube] abc: The uploader has not made this video available in your country', 'geo-blocked', /your country/i],
    ['ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader', 'removed', /removed/i],
    ['ERROR: Unable to download webpage: <urlopen error [Errno -3] Temporary failure in name resolution>', 'network', /network/i],
    ['ERROR: [youtube] abc: Requested format is not available', 'no-formats', /streams/i],
    ['ERROR: unsupported URL: https://example.com/x', 'unsupported-url', /yt-dlp can download/i],
    ['ERROR: [youtube] abc: Sign in to confirm you’re not a bot', 'bot-check', /verification/i],
  ];

  it.each(cases)('maps %# onto a readable message', (output, code, messagePattern) => {
    const error = classifyYtDlpError(output);
    expect(error.code).toBe(code);
    expect(error.message).toMatch(messagePattern);
    // The raw output belongs in details, never in the headline message.
    expect(error.message).not.toContain('ERROR:');
    expect(error.details).toContain('ERROR:');
  });

  it('falls back to a generic message for unrecognised output', () => {
    const error = classifyYtDlpError('something entirely new went wrong');
    expect(error.code).toBe('downloader');
    expect(error.message).toBe('Unable to download this video.');
  });

  it('prefers the more specific rule when several could match', () => {
    const output = 'ERROR: Private video. This video is unavailable';
    expect(classifyYtDlpError(output).code).toBe('private');
  });
});

describe('classifyFfmpegError', () => {
  it('recognises a full disk', () => {
    const error = classifyFfmpegError('av_interleaved_write_frame(): No space left on device');
    expect(error.code).toBe('disk-space');
    expect(error.message).toMatch(/out of space/i);
  });

  it('recognises an unwritable destination', () => {
    expect(classifyFfmpegError('Permission denied').code).toBe('invalid-output-dir');
  });

  it('recognises a dropped connection', () => {
    expect(classifyFfmpegError('Server returned 403 Forbidden').code).toBe('network');
  });

  it('recognises a container/codec mismatch', () => {
    expect(classifyFfmpegError('Could not find tag for codec vp9 in stream #0').code).toBe(
      'unsupported-format',
    );
  });

  it('falls back to a generic processing message', () => {
    const error = classifyFfmpegError('some unexpected ffmpeg noise');
    expect(error.code).toBe('ffmpeg');
    expect(error.message).toBe('Unable to process this video.');
  });
});

describe('trimDetails', () => {
  it('keeps the tail, where the actual failure is', () => {
    const text = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n');
    const trimmed = trimDetails(text, 10);
    expect(trimmed).toContain('line 99');
    expect(trimmed).not.toContain('line 50');
    expect(trimmed.split('\n')[0]).toMatch(/earlier output omitted/);
  });

  it('drops blank lines and leaves short output untouched', () => {
    expect(trimDetails('a\n\n\nb')).toBe('a\nb');
  });
});
