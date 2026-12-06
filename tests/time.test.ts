import { describe, expect, it } from 'vitest';
import {
  clipDuration,
  clockSeconds,
  clockTime,
  formatDuration,
  formatTimestamp,
  parseTimestamp,
  roundMs,
  timestampForFilename,
} from '../shared/time.js';

describe('the editor clocks', () => {
  it('keep the hours from an hour on (an hour-long video read 00:00.00)', () => {
    expect(clockTime(0)).toBe('00:00.00');
    expect(clockTime(75.256)).toBe('01:15.25');
    expect(clockTime(3599.99)).toBe('59:59.99');
    expect(clockTime(3600)).toBe('1:00:00.00');
    expect(clockTime(3 * 3600 + 62.5)).toBe('3:01:02.50');
    expect(clockSeconds(75.9)).toBe('01:15');
    expect(clockSeconds(3725)).toBe('1:02:05');
  });
});

describe('formatTimestamp', () => {
  it('renders HH:MM:SS.mmm', () => {
    expect(formatTimestamp(0)).toBe('00:00:00.000');
    expect(formatTimestamp(83.45)).toBe('00:01:23.450');
    expect(formatTimestamp(167.125)).toBe('00:02:47.125');
    expect(formatTimestamp(3661.5)).toBe('01:01:01.500');
  });

  it('rounds to milliseconds without rolling seconds incorrectly', () => {
    expect(formatTimestamp(59.9996)).toBe('00:01:00.000');
    expect(formatTimestamp(59.9994)).toBe('00:00:59.999');
  });

  it('clamps negative and non-finite input to zero', () => {
    expect(formatTimestamp(-5)).toBe('00:00:00.000');
    expect(formatTimestamp(Number.NaN)).toBe('00:00:00.000');
  });
});

describe('parseTimestamp', () => {
  it('accepts every documented shape', () => {
    expect(parseTimestamp('12')).toBe(12);
    expect(parseTimestamp('12.5')).toBe(12.5);
    expect(parseTimestamp('1:23')).toBe(83);
    expect(parseTimestamp('01:23.450')).toBe(83.45);
    expect(parseTimestamp('00:02:47.125')).toBe(167.125);
    expect(parseTimestamp('1:00:00')).toBe(3600);
  });

  it('pads fractional digits on the right', () => {
    expect(parseTimestamp('0:00.5')).toBe(0.5);
    expect(parseTimestamp('0:00.05')).toBe(0.05);
    expect(parseTimestamp('0:00.005')).toBe(0.005);
  });

  it('accepts a comma as the decimal separator', () => {
    expect(parseTimestamp('01:23,450')).toBe(83.45);
  });

  it('rejects malformed input', () => {
    expect(parseTimestamp('')).toBeNull();
    expect(parseTimestamp('abc')).toBeNull();
    expect(parseTimestamp('1:99')).toBeNull();
    expect(parseTimestamp('99')).toBeNull();
    expect(parseTimestamp('--:--')).toBeNull();
  });

  it('round-trips with formatTimestamp', () => {
    for (const seconds of [0, 0.001, 1.5, 83.45, 167.125, 3661.999]) {
      expect(parseTimestamp(formatTimestamp(seconds))).toBeCloseTo(seconds, 3);
    }
  });
});

describe('clipDuration', () => {
  it('computes the length of a range', () => {
    expect(clipDuration(83.45, 167.125)).toBe(83.675);
  });

  it('returns zero for empty or inverted ranges', () => {
    expect(clipDuration(10, 10)).toBe(0);
    expect(clipDuration(20, 10)).toBe(0);
  });

  it('matches the worked example from the spec', () => {
    const start = parseTimestamp('00:01:23.450')!;
    const end = parseTimestamp('00:02:47.125')!;
    expect(formatTimestamp(clipDuration(start, end))).toBe('00:01:23.675');
  });
});

describe('helpers', () => {
  it('rounds float dust away', () => {
    expect(roundMs(1.2300000000000002)).toBe(1.23);
  });

  it('formats compact durations', () => {
    expect(formatDuration(65)).toBe('1:05');
    expect(formatDuration(3725)).toBe('1:02:05');
    expect(formatDuration(null)).toBe('--:--');
  });

  it('makes timestamps filename-safe', () => {
    expect(timestampForFilename(83.45)).toBe('00-01-23-450');
  });
});
