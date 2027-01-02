/**
 * Error model.
 *
 * Raw yt-dlp / ffmpeg output is never shown as the primary message. Each error
 * carries a plain sentence for the UI plus the original output behind
 * "Technical details".
 */

import type { JobError } from '../../shared/bridgeTypes.js';

export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: string;

  constructor(
    message: string,
    options: { code?: string; status?: number; details?: string } = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.code = options.code ?? 'error';
    this.status = options.status ?? 400;
    this.details = options.details ?? '';
  }

  toJobError(): JobError {
    return { message: this.message, code: this.code, details: this.details };
  }
}

interface Rule {
  code: string;
  message: string;
  test: RegExp;
}

/**
 * Ordered most-specific-first: the first match wins, so narrow rules such as
 * "members-only" must precede broad ones such as "unavailable".
 */
const YTDLP_RULES: Rule[] = [
  {
    code: 'private',
    message: 'This video is private, so it cannot be downloaded.',
    test: /private video|video is private|protected tweet|private account|this account is private/i,
  },
  {
    code: 'no-media',
    message: 'That post does not contain a video.',
    test: /no video could be found|does not contain any video|no media found/i,
  },
  {
    code: 'login-required',
    message: 'This platform asked for a signed-in account, which this app does not use. Public posts usually work; this one could not be read anonymously.',
    test: /login required|log in|logged in|requested content is not available, rate-limit reached|rate-limit reached|use --cookies|cookies-from-browser|Requested content is not available/i,
  },
  {
    code: 'members-only',
    message: 'This video is available to channel members only.',
    test: /members[- ]only|join this channel/i,
  },
  {
    code: 'age-restricted',
    message:
      'This video is age-restricted and cannot be accessed without signing in.',
    test: /age[- ]restricted|confirm your age|inappropriate for some users|sign in to confirm your age/i,
  },
  {
    code: 'geo-blocked',
    message: 'This video is not available in your country.',
    // yt-dlp phrases this several ways, e.g. "The uploader has not made this
    // video available in your country".
    test: /available in your country|geo.?restrict|blocked it in your country/i,
  },
  {
    code: 'removed',
    message: 'This video has been removed or no longer exists.',
    test: /has been removed|video unavailable|does not exist|account associated with this video has been terminated|removed by the uploader/i,
  },
  {
    code: 'live',
    message: 'This is a live stream, which cannot be clipped until it ends.',
    test: /is live|live event will begin|premieres in/i,
  },
  {
    code: 'bot-check',
    message:
      'The site asked for sign-in verification, which Framely does not do. Try again later, or use a video file you have.',
    test: /sign in to confirm you.?re not a bot|confirm you.?re not a bot/i,
  },
  {
    code: 'unsupported-url',
    message: 'That link is not something yt-dlp can download.',
    test: /unsupported url|is not a valid url/i,
  },
  {
    code: 'network',
    message: 'Network problem while contacting the site. Check your connection.',
    test: /unable to download|temporary failure in name resolution|connection reset|timed out|network is unreachable|getaddrinfo|ssl|certificate/i,
  },
  {
    code: 'no-formats',
    message: 'No downloadable video streams were offered for this video.',
    test: /requested format (is )?not available|no video formats found/i,
  },
  {
    code: 'outdated',
    message:
      'yt-dlp could not read this video. It is usually out of date - update it and try again.',
    test: /unable to extract|nsig extraction failed|player response|signature extraction/i,
  },
];

const FFMPEG_RULES: Rule[] = [
  {
    code: 'disk-space',
    message: 'The output drive ran out of space.',
    test: /no space left on device|not enough space/i,
  },
  {
    code: 'invalid-output-dir',
    message: 'The output folder could not be written to.',
    test: /permission denied|read[- ]only file system|no such file or directory/i,
  },
  {
    code: 'network',
    message: 'The connection to the site dropped while transferring media.',
    test: /connection reset|end of file|server returned 40[0-9]|server returned 5[0-9][0-9]|error in the pull function|timed out/i,
  },
  {
    code: 'unsupported-format',
    message: 'The selected streams cannot be written to the chosen format.',
    test: /could not find tag|incompatible with output|encoder not found|unknown encoder|codec not currently supported/i,
  },
  {
    code: 'empty-output',
    message:
      'The selected range produced no video. Check that the start time is before the end time.',
    test: /output file is empty|does not contain any stream/i,
  },
];

/** Checked before the general rules when the failure was fetching a caption track. */
const CAPTION_RULES: Rule[] = [
  {
    code: 'rate-limited',
    // YouTube answers this way, every time, for its automatic translations (the editor then translates the original on
    // the device); for any other track it is a real limit that passes.
    message: 'The platform refused that caption track (too many requests). An automatic translation is refused this way every time; the track it was translated from still downloads. For any other track, wait a minute and try again.',
    test: /subtitles?[^\n]*(?:429|too many requests)/i,
  },
  {
    code: 'no-captions',
    message: 'The platform did not hand over that caption track. It may need sign-in (cookies) or no longer exist.',
    test: /no subtitles for the requested languages|there are no (?:automatic )?(?:subtitles|captions)|po token/i,
  },
  {
    code: 'network',
    message: 'The caption track could not be downloaded: the connection to the platform failed.',
    test: /unable to download (?:video )?subtitles?/i,
  },
];

/** Maps yt-dlp output onto a user-readable error. */
export function classifyYtDlpError(output: string, fallbackCode = 'downloader'): AppError {
  if (fallbackCode === 'captions') {
    return classify(output, [...CAPTION_RULES, ...YTDLP_RULES], { code: 'captions', message: 'That caption track could not be downloaded.' });
  }
  return classify(output, YTDLP_RULES, {
    code: fallbackCode,
    message: 'Unable to download this video.',
  });
}

/** Maps ffmpeg output onto a user-readable error. */
export function classifyFfmpegError(output: string): AppError {
  return classify(output, FFMPEG_RULES, {
    code: 'ffmpeg',
    message: 'Unable to process this video.',
  });
}

function classify(
  output: string,
  rules: Rule[],
  fallback: { code: string; message: string },
): AppError {
  const text = output ?? '';
  for (const rule of rules) {
    if (rule.test.test(text)) {
      return new AppError(rule.message, {
        code: rule.code,
        status: 502,
        details: trimDetails(text),
      });
    }
  }
  return new AppError(fallback.message, {
    code: fallback.code,
    status: 502,
    details: trimDetails(text),
  });
}

/**
 * Keeps technical details to a readable size - the tail is where the actual
 * failure is, so the head is dropped when trimming.
 */
export function trimDetails(text: string, maxLines = 60): string {
  const lines = (text ?? '')
    .split(/\r\n|\r|\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    // A single line can itself be enormous (a JSON dump); cap each one so the
    // details panel stays readable.
    .map((line) => (line.length > MAX_DETAIL_LINE ? `${line.slice(0, MAX_DETAIL_LINE)}…` : line));
  const tail = lines.slice(-maxLines);
  const prefix = lines.length > tail.length ? ['... (earlier output omitted)'] : [];
  return [...prefix, ...tail].join('\n');
}

const MAX_DETAIL_LINE = 500;

/** Normalises anything thrown into a JobError. */
export function toJobError(error: unknown): JobError {
  if (error instanceof AppError) return error.toJobError();
  if (error instanceof Error) {
    return { message: error.message, code: 'error', details: error.stack ?? '' };
  }
  return { message: String(error), code: 'error', details: '' };
}
