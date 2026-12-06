import { describe, expect, it } from 'vitest';
import { chapterAt, chapterJobs, normalizeChapters } from '../shared/chapters.js';

const RAW = [
  { start_time: 0, end_time: 62.5, title: 'Intro' },
  { start_time: 62.5, end_time: 190, title: 'Part: One / Two' },
  { start_time: 190, end_time: null, title: '' },
  { start_time: null, end_time: 300, title: 'broken' },
  { start_time: 400, end_time: 350, title: 'inverted' },
];

describe('normalizeChapters', () => {
  it('numbers valid chapters, names untitled ones and fills a missing end', () => {
    const chapters = normalizeChapters(RAW, 600);
    expect(chapters).toEqual([
      { index: 0, title: 'Intro', start: 0, end: 62.5 },
      { index: 1, title: 'Part: One / Two', start: 62.5, end: 190 },
      { index: 2, title: 'Chapter 3', start: 190, end: 600 },
    ]);
  });

  it('drops a trailing chapter with no end when the duration is unknown', () => {
    expect(normalizeChapters(RAW, null)).toHaveLength(2);
  });

  it('copes with nothing at all', () => {
    expect(normalizeChapters(null, 100)).toEqual([]);
    expect(normalizeChapters(undefined, 100)).toEqual([]);
  });
});

describe('chapterJobs', () => {
  const chapters = normalizeChapters(RAW, 600);

  it('creates one clip per selected chapter, in chapter order', () => {
    const jobs = chapterJobs('My Video', chapters, [2, 0]);
    expect(jobs.map((job) => job.clip)).toEqual([
      { start: 0, end: 62.5 },
      { start: 190, end: 600 },
    ]);
  });

  it('names files with a zero-padded number and a sanitised title', () => {
    const jobs = chapterJobs('My Video', chapters, [1]);
    expect(jobs[0]?.filename).toBe('My Video - 02 Part One Two');
  });

  it('ignores indexes that do not exist', () => {
    expect(chapterJobs('x', chapters, [7, 99])).toEqual([]);
  });

  it('returns nothing for an empty selection', () => {
    expect(chapterJobs('x', chapters, [])).toEqual([]);
  });
});

describe('chapterAt', () => {
  const chapters = normalizeChapters(RAW, 600);

  it('finds the chapter containing a time', () => {
    expect(chapterAt(chapters, 100)?.title).toBe('Part: One / Two');
    expect(chapterAt(chapters, 0)?.index).toBe(0);
    // Boundaries belong to the chapter that starts there.
    expect(chapterAt(chapters, 62.5)?.index).toBe(1);
  });

  it('returns null outside every chapter', () => {
    expect(chapterAt(chapters, 700)).toBeNull();
    expect(chapterAt([], 5)).toBeNull();
  });
});
