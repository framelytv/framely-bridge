import { describe, expect, it } from 'vitest';
import { applyFilenameTemplate, sanitizeFilename, uniqueFilename } from '../shared/filename.js';

describe('sanitizeFilename', () => {
  it('strips characters Windows forbids', () => {
    expect(sanitizeFilename('a<b>c:d"e/f\\g|h?i*j')).toBe('a b c d e f g h i j');
  });

  it('removes control characters', () => {
    expect(sanitizeFilename(`clip${String.fromCharCode(7)}name`)).toBe('clip name');
  });

  it('collapses whitespace and trims trailing dots and spaces', () => {
    expect(sanitizeFilename('  My    Video ... ')).toBe('My Video');
  });

  it('escapes reserved device names', () => {
    expect(sanitizeFilename('CON')).toBe('_CON');
    expect(sanitizeFilename('lpt1')).toBe('_lpt1');
  });

  it('falls back when nothing usable remains', () => {
    expect(sanitizeFilename('///', 'fallback')).toBe('fallback');
    expect(sanitizeFilename('')).toBe('video');
  });

  it('keeps unicode and truncates very long names', () => {
    expect(sanitizeFilename('Café – Übung 日本語')).toBe('Café – Übung 日本語');
    expect(sanitizeFilename('x'.repeat(400)).length).toBe(150);
  });
});

describe('applyFilenameTemplate', () => {
  const vars = {
    title: 'My Great Video',
    videoId: 'dQw4w9WgXcQ',
    uploader: 'Some Channel',
    quality: '1080',
    format: 'mp4',
    clip: { start: 83.45, end: 167.125 },
    date: new Date(2026, 8, 9, 14, 5, 30),
  };

  it('produces the filename shape from the spec', () => {
    expect(applyFilenameTemplate('{title} {clip}', vars)).toBe(
      'My Great Video [00-01-23-450 to 00-02-47-125]',
    );
  });

  it('substitutes every supported placeholder', () => {
    expect(applyFilenameTemplate('{uploader}-{id}-{quality}-{format}-{start}-{end}', vars)).toBe(
      'Some Channel-dQw4w9WgXcQ-1080-mp4-00-01-23-450-00-02-47-125',
    );
    expect(applyFilenameTemplate('{date} {time}', vars)).toBe('2026-09-09 14-05-30');
  });

  it('leaves an unknown placeholder visible instead of dropping it', () => {
    expect(applyFilenameTemplate('{title} {nope}', vars)).toBe('My Great Video {nope}');
  });

  it('omits the clip suffix when the whole video is downloaded', () => {
    expect(applyFilenameTemplate('{title} {clip}', { ...vars, clip: null })).toBe('My Great Video');
  });

  it('sanitises the rendered result', () => {
    expect(applyFilenameTemplate('{title}', { ...vars, title: 'A/B: C?' })).toBe('A B C');
  });
});

describe('uniqueFilename', () => {
  it('returns the plain name when nothing collides', () => {
    expect(uniqueFilename('clip', 'mp4', () => false)).toBe('clip.mp4');
  });

  it('appends a counter until the name is free', () => {
    const taken = new Set(['clip.mp4', 'clip (2).mp4']);
    expect(uniqueFilename('clip', 'mp4', (name) => taken.has(name))).toBe('clip (3).mp4');
  });
});
