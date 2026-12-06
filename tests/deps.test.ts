/**
 * PATH construction for spawned tools.
 *
 * yt-dlp looks up ffmpeg (for merging) and a JavaScript runtime at run time, so
 * the app hands it a PATH that includes the usual shim directories even when
 * the shell that launched the app did not have them.
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildToolPath } from '../server/services/deps.js';

const SEP = path.delimiter;
const always = () => true;

describe('buildToolPath', () => {
  it('prepends directories ahead of the existing PATH', () => {
    const result = buildToolPath(['/tools/bin'], `/usr/bin${SEP}/bin`, always);
    expect(result).toBe(`/tools/bin${SEP}/usr/bin${SEP}/bin`);
  });

  it('keeps the original entries and their order', () => {
    const existing = `/usr/bin${SEP}/bin${SEP}/opt/x`;
    const result = buildToolPath(['/tools/bin'], existing, always);
    expect(result.endsWith(existing)).toBe(true);
  });

  it('skips directories that do not exist', () => {
    const exists = (dir: string) => dir === '/real';
    const result = buildToolPath(['/missing', '/real'], '/usr/bin', exists);
    expect(result).toBe(`/real${SEP}/usr/bin`);
  });

  it('does not re-add a directory already on PATH', () => {
    const existing = `/tools/bin${SEP}/usr/bin`;
    expect(buildToolPath(['/tools/bin'], existing, always)).toBe(existing);
  });

  it('ignores a trailing separator when comparing entries', () => {
    const existing = `/tools/bin/${SEP}/usr/bin`;
    expect(buildToolPath(['/tools/bin'], existing, always)).toBe(existing);
  });

  it('de-duplicates repeats within the additions', () => {
    const result = buildToolPath(['/a', '/a', '/b'], '/usr/bin', always);
    expect(result).toBe(`/a${SEP}/b${SEP}/usr/bin`);
  });

  it('returns the existing value untouched when there is nothing to add', () => {
    const existing = `/usr/bin${SEP}/bin`;
    expect(buildToolPath([], existing, always)).toBe(existing);
    expect(buildToolPath(['/nope'], existing, () => false)).toBe(existing);
  });

  it('copes with an empty PATH', () => {
    expect(buildToolPath(['/a', '/b'], '', always)).toBe(`/a${SEP}/b`);
  });

  it('ignores empty entries rather than emitting a stray separator', () => {
    expect(buildToolPath([''], '/usr/bin', always)).toBe('/usr/bin');
  });

  it.runIf(process.platform === 'win32')(
    'treats Windows PATH entries as case-insensitive',
    () => {
      const existing = 'C:\\Tools\\Bin;C:\\Windows';
      expect(buildToolPath(['c:\\tools\\bin'], existing, always)).toBe(existing);
    },
  );

  it('stays stable when applied repeatedly', () => {
    const once = buildToolPath(['/a', '/b'], '/usr/bin', always);
    const twice = buildToolPath(['/a', '/b'], once, always);
    expect(twice).toBe(once);
  });
});
