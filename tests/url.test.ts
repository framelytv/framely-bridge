import { describe, expect, it } from 'vitest';
import { parseYouTubeUrl, splitUrlList } from '../shared/url.js';

const ID = 'dQw4w9WgXcQ';

describe('parseYouTubeUrl', () => {
  it('accepts standard watch URLs', () => {
    const parsed = parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}`);
    expect(parsed.kind).toBe('video');
    expect(parsed.videoId).toBe(ID);
    expect(parsed.normalized).toBe(`https://www.youtube.com/watch?v=${ID}`);
  });

  it('keeps the /shorts/ form for Shorts so the app can treat them as such', () => {
    const parsed = parseYouTubeUrl(`https://youtube.com/shorts/${ID}?feature=share`);
    expect(parsed.kind).toBe('video');
    expect(parsed.shorts).toBe(true);
    expect(parsed.normalized).toBe(`https://www.youtube.com/shorts/${ID}`);
    expect(parseYouTubeUrl(`https://youtu.be/${ID}`).shorts).toBe(false);
  });

  it('accepts short, mobile, shorts, embed and live forms', () => {
    const urls = [
      `https://youtu.be/${ID}`,
      `https://m.youtube.com/watch?v=${ID}`,
      `https://www.youtube.com/shorts/${ID}`,
      `https://www.youtube.com/embed/${ID}`,
      `https://www.youtube.com/live/${ID}`,
      `https://music.youtube.com/watch?v=${ID}`,
      `https://www.youtube-nocookie.com/embed/${ID}`,
    ];
    for (const url of urls) {
      const parsed = parseYouTubeUrl(url);
      expect(parsed.kind, url).toBe('video');
      expect(parsed.videoId, url).toBe(ID);
    }
  });

  it('normalises URLs with extra query parameters', () => {
    const parsed = parseYouTubeUrl(`https://youtu.be/${ID}?t=42&feature=share`);
    expect(parsed.normalized).toBe(`https://www.youtube.com/watch?v=${ID}`);
  });

  it('treats a watch URL inside a playlist as a single video', () => {
    const parsed = parseYouTubeUrl(`https://www.youtube.com/watch?v=${ID}&list=PL1234567890`);
    expect(parsed.kind).toBe('video');
    expect(parsed.videoId).toBe(ID);
    expect(parsed.playlistId).toBe('PL1234567890');
  });

  it('classifies bare playlist URLs separately', () => {
    const parsed = parseYouTubeUrl('https://www.youtube.com/playlist?list=PLabcdef123');
    expect(parsed.kind).toBe('playlist');
    expect(parsed.playlistId).toBe('PLabcdef123');
    expect(parsed.videoId).toBeNull();
  });

  it('accepts a bare video id', () => {
    expect(parseYouTubeUrl(ID).kind).toBe('video');
  });

  it('accepts URLs without a scheme', () => {
    expect(parseYouTubeUrl(`youtube.com/watch?v=${ID}`).videoId).toBe(ID);
  });

  it('rejects non-YouTube and malformed URLs', () => {
    const cases = [
      '',
      'not a url',
      'https://vimeo.com/123456',
      'https://example.com/watch?v=abc',
      'https://www.youtube.com/',
      'https://www.youtube.com/watch?v=tooshort',
      'https://www.youtube.com/@somechannel',
    ];
    for (const url of cases) {
      const parsed = parseYouTubeUrl(url);
      expect(parsed.kind, url).toBe('invalid');
      expect(parsed.reason, url).toBeTruthy();
    }
  });

  it('does not treat a URL-looking string as a bare id', () => {
    expect(parseYouTubeUrl('example.com').kind).toBe('invalid');
  });
});

describe('splitUrlList', () => {
  it('splits on newlines, spaces and commas', () => {
    const text = `https://youtu.be/${ID}\n  https://www.youtube.com/watch?v=${ID}, ${ID}\r\n\n`;
    expect(splitUrlList(text)).toEqual([
      `https://youtu.be/${ID}`,
      `https://www.youtube.com/watch?v=${ID}`,
      ID,
    ]);
  });

  it('returns nothing for blank input', () => {
    expect(splitUrlList('   \n  ')).toEqual([]);
  });
});
