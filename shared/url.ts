/** YouTube URL recognition and normalisation. */

export type UrlKind = 'video' | 'playlist' | 'invalid';

export interface ParsedUrl {
  kind: UrlKind;
  /** 11-character video id, when the URL points at a single video. */
  videoId: string | null;
  /** Playlist id, when present (may accompany a video id). */
  playlistId: string | null;
  /**
   * Canonical URL to hand to yt-dlp. Shorts keep their `/shorts/` form so the
   * distinction survives every hop; everything else becomes `watch?v=`.
   */
  normalized: string | null;
  /** True when the link was a YouTube Short. */
  shorts: boolean;
  /** Original input, trimmed. */
  input: string;
  reason?: string;
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{2,64}$/;

const HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

const PATH_PREFIXES = new Set(['shorts', 'embed', 'live', 'v']);

/**
 * Splits a blob of pasted text into candidate URLs. Handles newlines,
 * commas and whitespace-separated lists.
 */
export function splitUrlList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Parses and classifies a single YouTube URL. */
export function parseYouTubeUrl(input: string): ParsedUrl {
  const trimmed = input.trim();
  const base: ParsedUrl = {
    kind: 'invalid',
    videoId: null,
    playlistId: null,
    normalized: null,
    shorts: false,
    input: trimmed,
  };
  if (!trimmed) return { ...base, reason: 'Empty URL' };

  // A bare video id is a convenient shorthand when pasting from elsewhere.
  if (VIDEO_ID_RE.test(trimmed) && !trimmed.includes('.')) {
    return {
      ...base,
      kind: 'video',
      videoId: trimmed,
      normalized: `https://www.youtube.com/watch?v=${trimmed}`,
    };
  }

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return { ...base, reason: 'Not a valid URL' };
  }

  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) {
    return { ...base, reason: 'Only YouTube URLs are supported' };
  }

  const rawPlaylist = url.searchParams.get('list');
  const playlistId = rawPlaylist && PLAYLIST_ID_RE.test(rawPlaylist) ? rawPlaylist : null;

  const videoId = extractVideoId(url, host);
  if (videoId) {
    const shorts = url.pathname.split('/').filter(Boolean)[0] === 'shorts';
    return {
      ...base,
      kind: 'video',
      videoId,
      playlistId,
      shorts,
      normalized: shorts
        ? `https://www.youtube.com/shorts/${videoId}`
        : `https://www.youtube.com/watch?v=${videoId}`,
    };
  }

  if (playlistId) {
    return {
      ...base,
      kind: 'playlist',
      playlistId,
      normalized: `https://www.youtube.com/playlist?list=${playlistId}`,
    };
  }

  return { ...base, reason: 'No video or playlist id found in this URL' };
}

function extractVideoId(url: URL, host: string): string | null {
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    return validId(url.pathname.slice(1).split('/')[0]);
  }
  const v = url.searchParams.get('v');
  if (v && VIDEO_ID_RE.test(v)) return v;

  const segments = url.pathname.split('/').filter(Boolean);
  const [first, second] = segments;
  if (!first) return null;
  if (PATH_PREFIXES.has(first)) return validId(second);
  return null;
}

function validId(candidate: string | undefined): string | null {
  return candidate && VIDEO_ID_RE.test(candidate) ? candidate : null;
}

/* ---------- Every supported source ---------- */

export type MediaSource = 'youtube' | 'shorts' | 'instagram' | 'tiktok' | 'x' | 'upload';

export interface ParsedMediaUrl {
  kind: 'video' | 'playlist' | 'file' | 'invalid';
  source: MediaSource | null;
  /** YouTube video id; other sources identify videos by their yt-dlp id after metadata. */
  videoId: string | null;
  playlistId: string | null;
  /** Canonical URL (or `file://` URL) to hand to the backend. */
  normalized: string | null;
  input: string;
  reason?: string;
}

const TIKTOK_HOSTS = new Set(['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com']);
const INSTAGRAM_HOSTS = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com']);
const X_HOSTS = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);

/** Absolute Windows (`C:\…`) or POSIX (`/…`) paths and `file://` URLs. */
export function isLocalPath(input: string): boolean {
  const trimmed = input.trim();
  return /^file:\/\//i.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed) || (trimmed.startsWith('/') && !trimmed.startsWith('//'));
}

/** `file://` URL for a local path (already a file URL is returned unchanged). */
export function toFileUrl(input: string): string {
  const trimmed = input.trim();
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  const normalised = trimmed.replace(/\\/g, '/');
  return `file:///${normalised.replace(/^\/+/, '')}`;
}

/** Local path from a `file://` URL. */
export function fromFileUrl(url: string): string {
  const rest = url.replace(/^file:\/\/\/?/i, '');
  const decoded = decodeURIComponent(rest);
  // `C:/x` stays a Windows path; anything else is POSIX-style.
  return /^[A-Za-z]:\//.test(decoded) ? decoded : `/${decoded}`;
}

/**
 * Classifies any link the app accepts. YouTube keeps its strict parsing;
 * other platforms are recognised by host and normalised to https, leaving
 * the path for yt-dlp to interpret.
 */
export function parseMediaUrl(input: string): ParsedMediaUrl {
  const trimmed = input.trim();
  const base: ParsedMediaUrl = { kind: 'invalid', source: null, videoId: null, playlistId: null, normalized: null, input: trimmed };
  if (!trimmed) return { ...base, reason: 'Empty URL' };

  if (isLocalPath(trimmed)) {
    return { ...base, kind: 'file', source: 'upload', normalized: toFileUrl(trimmed) };
  }

  const youtube = parseYouTubeUrl(trimmed);
  if (youtube.kind !== 'invalid') {
    return {
      ...base,
      kind: youtube.kind,
      source: youtube.shorts ? 'shorts' : 'youtube',
      videoId: youtube.videoId,
      playlistId: youtube.playlistId,
      normalized: youtube.normalized,
    };
  }

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return { ...base, reason: 'Not a valid URL' };
  }
  const host = url.hostname.toLowerCase();
  let source: MediaSource | null = null;
  if (TIKTOK_HOSTS.has(host)) source = 'tiktok';
  else if (INSTAGRAM_HOSTS.has(host)) source = 'instagram';
  else if (X_HOSTS.has(host)) source = 'x';
  if (!source) return { ...base, reason: 'Only YouTube, TikTok, Instagram and X links are supported' };
  if (url.pathname === '/' || url.pathname === '') return { ...base, source, reason: 'That link does not point at a post' };

  url.protocol = 'https:';
  url.hash = '';
  // Tracking parameters change per share; the post is identified by its path.
  if (source !== 'tiktok' || !host.startsWith('v')) url.search = '';
  return { ...base, kind: 'video', source, normalized: url.toString() };
}
