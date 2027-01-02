/**
 * Framely Bridge: the contract between the browser and the local companion.
 *
 * Framely Web is the editor, in the browser. Framely Bridge is an optional
 * companion on the user's computer that owns yt-dlp and FFmpeg and does
 * one narrow job: given an approved link, fetch and process the media on
 * that computer and hand the file to the browser, which stores it like an
 * uploaded file. The editor never knows the difference.
 *
 * This file is the whole protocol: the port, the routes, the job model,
 * the capability report - and, for the installer, the release manifest
 * the browser reads and the component catalogue it explains.
 * Both sides import it; neither invents its own.
 * How it is built, signed and released: BUILDING.md.
 */

import type { ImportPlan } from './importPlan.js';
import type { QualityChoice, QualityOffer } from './importQuality.js';
import type { SourceId } from './sources.js';
import type { CaptionTrack, VideoInfo } from './bridgeTypes.js';

/** Bumped when a browser and a Bridge can no longer understand each other. */
export const BRIDGE_PROTOCOL = 1;

/**
 * The web origins a Bridge answers, the product's public address first (the old one stays while installed apps use it). A release pins
 * them here; a development Bridge adds local origins (FRAMELY_ENV=development), and
 * FRAMELY_BRIDGE_ORIGINS overrides the list. Nothing else can call it.
 */
export const BRIDGE_TRUSTED_ORIGINS: readonly string[] = ['https://framely.tv', 'https://framely-livid.vercel.app'];

/** Where the Bridge listens, on the loopback interface only. */
export const BRIDGE_PORT = 8741;
/**
 * Where it goes when the computer won't let it have that one, in this order. Windows sets whole stretches of ports aside
 * for its own networking, different ones after each restart, and refuses them to every program; these are far apart, so
 * that no one stretch holds them all. The page looks in the same places, and nowhere else.
 */
export const BRIDGE_PORTS: readonly number[] = [BRIDGE_PORT, 18741, 28741, 38741];
export const BRIDGE_ORIGIN = `http://127.0.0.1:${BRIDGE_PORT}`;
export const BRIDGE_ORIGINS: readonly string[] = BRIDGE_PORTS.map((port) => `http://127.0.0.1:${port}`);

/**
 * The header every request from the browser carries. Browsers send custom
 * headers only after a CORS preflight the Bridge has answered, so a page
 * from an origin the Bridge does not allow never gets a response.
 */
export const BRIDGE_REQUEST_HEADER = 'X-Framely-Bridge';

/** The routes, all under one prefix, none of them general. */
export const BRIDGE_ROUTES = {
  health: '/bridge/health',
  capabilities: '/bridge/capabilities',
  import: '/bridge/import',
  job: (id: string) => `/bridge/jobs/${encodeURIComponent(id)}`,
  cancel: (id: string) => `/bridge/jobs/${encodeURIComponent(id)}/cancel`,
  result: (id: string) => `/bridge/jobs/${encodeURIComponent(id)}/result`,
  /**
   * The same file as `result`, read while it is still being written - only
   * for a job whose plan delivers by stream (a direct source, no FFmpeg).
   * Ends with the file; aborts if the file changes under it, and the page
   * then falls back to `result`.
   */
  stream: (id: string) => `/bridge/jobs/${encodeURIComponent(id)}/stream`,
  captions: (id: string) => `/bridge/jobs/${encodeURIComponent(id)}/captions`,
  /** What a link offers - qualities, captions, sizes - before anything is downloaded. */
  probe: '/bridge/probe',
  /** A lighter editing copy of a large import, made after the original is handed over. */
  proxy: (id: string) => `/bridge/jobs/${encodeURIComponent(id)}/proxy`,
  /** One caption track of a supported link, fetched on its own (a project opened later). */
  linkCaptions: '/bridge/captions',
  /**
   * Opens Framely Bridge's own uninstall window on this computer (Windows
   * installations). Nothing is removed by this request: the person confirms
   * in the native window, which runs the installer's real uninstaller.
   */
  uninstallWindow: '/bridge/uninstall-window',
  /**
   * An MP3 of audio the page mixed: WAV in (`audio/wav`), MP3 out. `?bitrate=` is one of
   * MP3_BITRATES; nothing else crosses. Offered only when this Bridge's FFmpeg has an MP3 encoder (feature `mp3`).
   */
  encodeMp3: '/bridge/encode/mp3',
  /**
   * Speech-to-text (shared/speech.ts), offered when this Bridge carries Whisper (feature `speech`): the models' state,
   * adding (a download the person asked for, verified) and removing one, and transcribing a WAV the page sends.
   */
  speech: '/bridge/speech',
  speechInstall: '/bridge/speech/install',
  speechInstallCancel: '/bridge/speech/install/cancel',
  speechRemove: '/bridge/speech/remove',
  transcribe: '/bridge/transcribe',
  transcription: (id: string) => `/bridge/transcribe/${encodeURIComponent(id)}`,
  transcriptionResult: (id: string) => `/bridge/transcribe/${encodeURIComponent(id)}/result`,
  transcriptionCancel: (id: string) => `/bridge/transcribe/${encodeURIComponent(id)}/cancel`,
  /**
   * Local sound engines (feature `engines`, shared/engines.ts): what there is, adding and removing one the person asked
   * for, the computer's own file window for files they bring, and making a sound from a short typed brief.
   */
  engines: '/bridge/engines',
  engineInstall: (id: string) => `/bridge/engines/${encodeURIComponent(id)}/install`,
  engineInstallCancel: (id: string) => `/bridge/engines/${encodeURIComponent(id)}/install/cancel`,
  engineFiles: (id: string) => `/bridge/engines/${encodeURIComponent(id)}/files`,
  engineRemove: (id: string) => `/bridge/engines/${encodeURIComponent(id)}/remove`,
  engineMake: '/bridge/engines/make',
  engineJob: (id: string) => `/bridge/engines/jobs/${encodeURIComponent(id)}`,
  engineJobResult: (id: string) => `/bridge/engines/jobs/${encodeURIComponent(id)}/result`,
  engineJobCancel: (id: string) => `/bridge/engines/jobs/${encodeURIComponent(id)}/cancel`,
  /**
   * Framely AI with a bigger model (feature `assistant`, shared/ai/assistant/bridge.ts): how it stands, adding and
   * removing it, and one step of a request worked out. The page sends all of what is asked.
   */
  assistant: '/bridge/assistant',
  assistantInstall: '/bridge/assistant/install',
  assistantInstallCancel: '/bridge/assistant/install/cancel',
  assistantRemove: '/bridge/assistant/remove',
  assistantReady: '/bridge/assistant/ready',
  assistantThink: '/bridge/assistant/think',
  assistantThought: (id: string) => `/bridge/assistant/thoughts/${encodeURIComponent(id)}`,
  assistantThoughtCancel: (id: string) => `/bridge/assistant/thoughts/${encodeURIComponent(id)}/cancel`,
  /**
   * VST 3 plugins (feature `plugins`, shared/plugins.ts): looking for them when asked, allowing one, what it can be set
   * to, its own window, and putting a sound through it. Plugins go by id; where they are is never said.
   */
  plugins: '/bridge/plugins',
  pluginsLook: '/bridge/plugins/look',
  pluginStates: '/bridge/plugins/states',
  pluginState: (id: string) => `/bridge/plugins/states/${encodeURIComponent(id)}`,
  pluginJobs: '/bridge/plugins/jobs',
  pluginJob: (id: string, what: '' | 'sound' | 'result' | 'cancel' = '') => `/bridge/plugins/jobs/${encodeURIComponent(id)}${what && `/${what}`}`,
  pluginWindow: (id: string, what: '' | 'close' = '') => `/bridge/plugins/windows/${encodeURIComponent(id)}${what && `/${what}`}`,
  plugin: (id: string, what: 'allow' | 'describe' | 'window') => `/bridge/plugins/one/${encodeURIComponent(id)}/${what}`,
  /** Workspace folders (feature `workspaces`, server/services/bridgeWorkspaces.ts): approved folders, by id. */
  workspaces: '/bridge/workspaces',
  workspacePick: '/bridge/workspaces/pick',
  workspaceForget: (id: string) => `/bridge/workspaces/${encodeURIComponent(id)}/forget`,
  workspaceList: (id: string) => `/bridge/workspaces/${encodeURIComponent(id)}/list`,
  workspaceStat: (id: string) => `/bridge/workspaces/${encodeURIComponent(id)}/stat`,
  workspaceFile: (id: string) => `/bridge/workspaces/${encodeURIComponent(id)}/file`,
  workspaceWrite: (id: string) => `/bridge/workspaces/${encodeURIComponent(id)}/write`,
  workspaceRemove: (id: string) => `/bridge/workspaces/${encodeURIComponent(id)}/remove`,
  workspaceToken: (id: string) => `/bridge/workspaces/${encodeURIComponent(id)}/token`,
  workspaceMedia: (id: string) => `/bridge/workspaces/${encodeURIComponent(id)}/media`,
  /** Copies of a review kept available from this computer (feature `keep-reviews`, shared/keeping.ts), by id. */
  reviews: '/bridge/reviews',
  hosting: '/bridge/reviews/hosting',
  review: (id: string, what: '' | 'copy' | 'pause' | 'resume' | 'again' | 'stop' = '') => `/bridge/reviews/${encodeURIComponent(id)}${what && `/${what}`}`,
} as const;

/** What this Bridge can do beyond protocol 1's import, so an older Bridge is recognised rather than guessed at. */
export type BridgeFeature = 'probe' | 'quality' | 'captions' | 'proxy' | 'uninstall-window' | 'mp3' | 'speech' | 'workspaces' | 'keep-reviews' | 'engines' | 'plugins' | 'assistant';
/** Always present; `uninstall-window`, `mp3` and `speech` are added by an installation that has them (capabilities). */
export const BRIDGE_FEATURES: readonly BridgeFeature[] = ['probe', 'quality', 'captions', 'proxy', 'workspaces'];

/** MP3 bitrates the Bridge makes, kbit/s. */
export const MP3_BITRATES = [128, 192, 256, 320] as const;
/** The largest WAV the Bridge takes for an MP3: six hours (the longest mix the page makes) of 16-bit stereo at 48 kHz (and a minute for an effect's tail), an RF64 file. */
export const MAX_MP3_INPUT_BYTES = (6 * 3600 + 60) * 48_000 * 4;

/** Caption tracks one import may fetch alongside the media. */
export const MAX_IMPORT_CAPTIONS = 4;

export interface BridgeCaptionRequest {
  lang: string;
  kind: 'manual' | 'auto';
}

/** The body of `POST /bridge/import`. Only `url` existed before; the rest is optional and validated. */
export interface BridgeImportRequest {
  url: string;
  /** Default: the Bridge's own profile (FRAMELY_IMPORT_PROFILE). */
  quality?: QualityChoice;
  captions?: BridgeCaptionRequest[];
  /** Make a lighter editing copy when the import is larger than Full HD. */
  proxy?: boolean;
}

/** `POST /bridge/probe`: the choices a link offers. */
export interface BridgeProbe {
  url: string;
  platform: BridgePlatform;
  title: string;
  uploader: string | null;
  duration: number | null;
  thumbnail: string | null;
  /** Highest first; only resolutions the platform really has. */
  offers: QualityOffer[];
  captions: CaptionTrack[];
  maxBytes: number;
  /** This Bridge can convert codecs browsers do not play, and make editing copies. */
  canTranscode: boolean;
}

export type BridgeSideStatus = 'pending' | 'working' | 'ready' | 'failed' | 'skipped';

export interface BridgeCaptionStatus extends BridgeCaptionRequest {
  name: string;
  status: BridgeSideStatus;
  /** vtt, srt, ttml or json3: the browser reads any of them. */
  format?: string;
  message?: string;
}

export interface BridgeProxyStatus {
  status: BridgeSideStatus;
  progress?: number;
  bytes?: number;
  height?: number;
  message?: string;
}

/** A platform the Bridge can fetch from. Mirrors the product's source list, minus files. */
export type BridgePlatform = Exclude<SourceId, 'upload'>;

/**
 * How much of a source the Bridge fetches. The editor renders at 30 fps and
 * exports 1080p at most, so a 60 fps master is bytes the product throws away;
 * resolution is never traded for frame rate, though (a 1080p60-only video is
 * fetched at 1080p60, not dropped to 480p30). FRAMELY_IMPORT_PROFILE picks it.
 */
export type BridgeImportProfile = 'fast' | 'balanced' | 'high';

export const BRIDGE_IMPORT_PROFILES: Record<BridgeImportProfile, { label: string; note: string; maxHeight: number; preferThirty: boolean }> = {
  fast: { label: 'Fast', note: 'Up to 720p - quickest to fetch, fine for social cuts.', maxHeight: 720, preferThirty: true },
  balanced: { label: 'Balanced', note: 'Up to 1080p, 30 fps where the platform offers it.', maxHeight: 1080, preferThirty: true },
  high: { label: 'High quality', note: 'Up to 4K at the source frame rate. Large downloads.', maxHeight: 2160, preferThirty: false },
};

/** What an import actually cost, measured by the Bridge. Diagnostics, never a guess. */
export interface BridgeJobTimings {
  /** Reading the platform's metadata with yt-dlp. */
  resolveMs: number;
  /** Fetching the media itself. */
  downloadMs: number;
  /** Merging video and audio (a remux) or re-encoding (a transcode); 0 when the source needed neither. */
  processMs: number;
  /** Bytes fetched from the platform. */
  bytes: number;
}

export interface BridgeTool {
  available: boolean;
  version: string | null;
  /** True when the tool is the copy that came with the Bridge, verified against its install manifest. */
  bundled?: boolean;
}

/** How this Bridge came to be on the computer. */
export interface BridgeInstallInfo {
  /** From an installer (true) or run from the source repository by a developer (false). */
  packaged: boolean;
  /** `windows` | `macos` | `linux`, and the CPU architecture. */
  platform: string;
  arch: string;
  /** Every bundled component matched the checksum recorded at build time; null when nothing is bundled. */
  verified: boolean | null;
  /** Whether the Bridge is set to start with the user's session, when it knows. */
  autostart: boolean | null;
}

/** What a Bridge says about itself; the browser trusts this over any list of its own. */
export interface BridgeCapabilities {
  name: 'Framely Bridge';
  version: string;
  protocol: number;
  /** Which platforms this Bridge will accept links for. */
  platforms: Record<BridgePlatform, boolean>;
  tools: { ytDlp: BridgeTool; ffmpeg: BridgeTool };
  workspace: { available: boolean };
  /** How large a fetched file may be, in bytes; the browser has to hold it. */
  maxBytes: number;
  /** Absent from Bridges older than the installer work; the browser treats that as a development Bridge. */
  install?: BridgeInstallInfo;
  /** How much of a source this Bridge fetches when an import does not say. */
  profile?: BridgeImportProfile;
  /** Absent from Bridges before quality selection. */
  features?: BridgeFeature[];
  /**
   * Whether this Bridge can re-encode a source no browser reliably plays
   * (HEVC, AC-3...), and with what. False on a remux-only FFmpeg (macOS):
   * such a source is then imported as it is, with a warning.
   */
  transcode?: { available: boolean; encoders: string[] };
  /**
   * What this installation consists of, from its install manifest: Framely
   * Bridge itself and the third-party programs bundled with it. Versions and
   * licences only - no paths. Absent on a development Bridge and on Bridges
   * older than 1.5.0.
   */
  components?: Array<{ id: string; version: string; licence: string | null }>;
}

export type BridgeJobStatus = 'queued' | 'resolving' | 'downloading' | 'processing' | 'preparing' | 'complete' | 'failed' | 'cancelled';

export interface BridgeJobError {
  code: string;
  message: string;
  /** Technical detail, for "View details"; never secrets or paths. */
  details?: string;
}

export interface BridgeImportJob {
  id: string;
  status: BridgeJobStatus;
  sourceUrl: string;
  platform: BridgePlatform;
  /** 0-1 while downloading or processing; absent when unknown. */
  progress?: number;
  /** Bytes fetched so far and expected, when yt-dlp reports them. */
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  /** What the platform said about the video, once resolved. */
  info?: VideoInfo;
  /** The produced file, once complete. */
  result?: { filename: string; mimeType: string; bytes: number };
  error?: BridgeJobError;
  /** Measured stage times, once the job has finished. */
  timings?: BridgeJobTimings;
  /** How the Bridge handles this source (shared/importPlan.ts), once resolved. */
  plan?: ImportPlan;
  /** The H.264 encoder that did a transcode; absent otherwise. */
  encoder?: string;
  /** What was asked for. */
  requested?: { quality: QualityChoice | null; captions: BridgeCaptionRequest[]; proxy: boolean };
  /** Caption tracks fetched alongside the media. */
  captions?: BridgeCaptionStatus[];
  /** The editing copy, when one was asked for and the import is large. */
  proxy?: BridgeProxyStatus;
  /** Something the person should know, e.g. that the source had no higher version than this. */
  note?: string;
  createdAt: number;
  completedAt?: number;
}

/** The maximum the Bridge will hand a browser: beyond this a file belongs on disk, not in IndexedDB. */
export const BRIDGE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** Human labels for the states, as the import screen shows them. */
export const BRIDGE_STATUS_LABELS: Record<BridgeJobStatus, string> = {
  queued: 'Ready',
  resolving: 'Resolving source',
  downloading: 'Downloading to your computer',
  processing: 'Processing locally',
  preparing: 'Preparing media',
  complete: 'Ready',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

// ---------------------------------------------------------------------------
// The installer: what is in a Bridge, and where releases come from.
// ---------------------------------------------------------------------------

/**
 * The official release location: installers are GitHub Release assets of
 * this repository. Framely reads the release manifest from there and
 * refuses any installer URL that is not under this location. Like
 * BRIDGE_TRUSTED_ORIGINS, a deliberately pinned product constant.
 */
export const BRIDGE_RELEASE_REPO = 'framelytv/framely-bridge';
/** Where the written source offer in the Bridge's notices sends a request for source code. */
export const SOURCE_REQUEST_ADDRESS = 'contact@framely.tv';
/**
 * Every location installers and release notes may come from. One today; if
 * releases ever move again, the new location joins this list until a release
 * from there is out, then the old one leaves it. Pinned like the location.
 */
export const BRIDGE_RELEASE_REPOS: readonly string[] = [BRIDGE_RELEASE_REPO];
export const BRIDGE_RELEASE_DOWNLOAD_PREFIX = `https://github.com/${BRIDGE_RELEASE_REPO}/releases/download/`;
export const BRIDGE_RELEASE_DOWNLOAD_PREFIXES: readonly string[] = BRIDGE_RELEASE_REPOS.map((repo) => `https://github.com/${repo}/releases/download/`);
export const BRIDGE_RELEASE_MANIFEST_URL = `https://github.com/${BRIDGE_RELEASE_REPO}/releases/latest/download/framely-bridge-release.json`;
export const BRIDGE_RELEASE_MANIFEST_NAME = 'framely-bridge-release.json';
export const BRIDGE_RELEASE_SCHEMA = 1;

/** The installers a release may carry. */
export type BridgeTarget = 'windows-x64' | 'windows-arm64' | 'macos-arm64' | 'macos-x64' | 'linux-x64-deb' | 'linux-arm64-deb';

export type BridgeOs = 'windows' | 'macos' | 'linux';

export interface BridgeTargetInfo {
  id: BridgeTarget;
  os: BridgeOs;
  /** As shown to a person choosing. */
  label: string;
  archLabel: string;
  /** The installer's file kind, for the "open it" instruction. */
  kind: 'exe' | 'pkg' | 'deb';
}

export const BRIDGE_TARGETS: readonly BridgeTargetInfo[] = [
  { id: 'windows-x64', os: 'windows', label: 'Windows', archLabel: 'x64 (most PCs)', kind: 'exe' },
  { id: 'windows-arm64', os: 'windows', label: 'Windows', archLabel: 'ARM64', kind: 'exe' },
  { id: 'macos-arm64', os: 'macos', label: 'macOS', archLabel: 'Apple silicon', kind: 'pkg' },
  { id: 'macos-x64', os: 'macos', label: 'macOS', archLabel: 'Intel', kind: 'pkg' },
  { id: 'linux-x64-deb', os: 'linux', label: 'Linux', archLabel: 'Debian / Ubuntu, x64', kind: 'deb' },
  { id: 'linux-arm64-deb', os: 'linux', label: 'Linux', archLabel: 'Debian / Ubuntu, ARM64', kind: 'deb' },
];

export const targetInfo = (id: BridgeTarget): BridgeTargetInfo => BRIDGE_TARGETS.find((target) => target.id === id)!;

/** The components a Bridge installs. Versions and sizes come from the build; these are the facts that do not change per build. */
export type BridgeComponentId = 'bridge' | 'node' | 'yt-dlp' | 'ffmpeg' | 'whisper' | 'config' | 'workspace-folders' | 'workspace';

export interface BridgeComponentInfo {
  id: BridgeComponentId;
  name: string;
  /** Framely's own, or a third party's. */
  origin: 'framely' | 'third-party';
  kind: 'application' | 'runtime' | 'dependency' | 'configuration' | 'storage';
  /** One line: what it is. */
  summary: string;
  /** Why the Bridge needs it. */
  purpose: string;
  licence: string;
  project: string | null;
  /** Whether the installer carries a file for it (false: created on the computer, no download). */
  installed: boolean;
}

export const BRIDGE_COMPONENTS: readonly BridgeComponentInfo[] = [
  {
    id: 'bridge',
    name: 'Framely Bridge',
    origin: 'framely',
    kind: 'application',
    summary: 'Your local Framely companion.',
    purpose: 'The local service that connects Framely’s browser editor to the media tools on your computer. It listens on this computer only and accepts nothing but supported video links. On Windows it has an icon in the notification area to show its status, start, stop or quit it.',
    licence: 'Apache-2.0',
    project: `https://github.com/${BRIDGE_RELEASE_REPO}`,
    installed: true,
  },
  {
    id: 'node',
    name: 'Node.js runtime',
    origin: 'third-party',
    kind: 'runtime',
    summary: 'The runtime Framely Bridge is built on, compiled into the Bridge executable.',
    purpose: 'Framely Bridge is written in TypeScript and runs on Node.js. The runtime is embedded in the Bridge program itself (a single executable), so nothing separate is installed and nothing else on your computer changes.',
    licence: 'MIT',
    project: 'https://nodejs.org',
    installed: true,
  },
  {
    id: 'yt-dlp',
    name: 'yt-dlp',
    origin: 'third-party',
    kind: 'dependency',
    summary: 'Third-party media extraction dependency.',
    purpose: 'A media extraction and download tool used by Framely Bridge for supported online video sources. It reads the video’s title, chapters and captions and downloads the media on your computer.',
    licence: 'Unlicense (public domain); its standalone build includes third-party components under their own licences',
    project: 'https://github.com/yt-dlp/yt-dlp',
    installed: true,
  },
  {
    id: 'ffmpeg',
    name: 'FFmpeg',
    origin: 'third-party',
    kind: 'dependency',
    summary: 'Third-party media processing dependency.',
    purpose: 'A widely used media processing tool. Framely Bridge uses it to merge video and audio when a platform serves them separately and to prepare the file locally, converting a video only when Framely could not otherwise edit it. The Bridge ships an LGPL build.',
    licence: 'LGPL, no GPL components (v3 in the Windows and Linux builds, v2.1 in the macOS build)',
    project: 'https://ffmpeg.org',
    installed: true,
  },
  {
    id: 'whisper',
    name: 'whisper.cpp',
    origin: 'third-party',
    kind: 'dependency',
    summary: 'Third-party speech recognition program, used only when you ask.',
    purpose: 'Turns the speech in a video into captions timed word by word, on this computer, when you ask Framely to transcribe. Its speech model is not part of the installer: Framely Bridge downloads one only when you add speech-to-text, checks it against a fixed SHA-256, and keeps it until you remove it.',
    licence: 'MIT',
    project: 'https://github.com/ggml-org/whisper.cpp',
    installed: true,
  },
  {
    id: 'config',
    name: 'Bridge configuration',
    origin: 'framely',
    kind: 'configuration',
    summary: 'Framely configuration files.',
    purpose: 'A small folder in your user profile holding the Bridge’s settings, its install record (version and component checksums) and its log. No media, no cookies, no credentials.',
    licence: '—',
    project: null,
    installed: false,
  },
  {
    id: 'workspace-folders',
    name: 'Workspace folders you approved',
    origin: 'framely',
    kind: 'storage',
    summary: 'Folders you chose for Framely projects, opened only by you.',
    purpose: 'When you keep a Framely project in a workspace folder and your browser cannot open folders itself, the Bridge opens it for Framely - only folders you chose in this computer’s own folder dialog. It reads them, and writes only Framely’s manifest, its .framely folder, Exports and Media: your own files are never changed or removed. The page sees the folder’s name, never its path. Forget a folder in Framely, or from the tray, and it is closed again.',
    licence: '—',
    project: null,
    installed: false,
  },
  {
    id: 'workspace',
    name: 'Temporary media workspace',
    origin: 'framely',
    kind: 'storage',
    summary: 'Used while Bridge processes an import.',
    purpose: 'A folder in your system’s temporary directory where an import is downloaded and merged. Each import gets its own subfolder, deleted as soon as the browser has collected the file, and swept on cancel, failure and start-up.',
    licence: '—',
    project: null,
    installed: false,
  },
];

export const componentInfo = (id: BridgeComponentId): BridgeComponentInfo => BRIDGE_COMPONENTS.find((component) => component.id === id)!;

/** One component as the build recorded it: what it measured, not what a document says. */
export interface BridgeReleaseComponent {
  id: BridgeComponentId;
  version: string;
  /** Installed size in bytes, summed over the component's files. */
  bytes: number;
}

export interface BridgeReleasePlatform {
  target: BridgeTarget;
  /** The installer file, under BRIDGE_RELEASE_DOWNLOAD_PREFIX. */
  installer: string;
  filename: string;
  sha256: string;
  bytes: number;
  /** `stable`: the intended experience. `preview`: built and published, not yet verified on hardware by Framely. */
  status: 'stable' | 'preview';
  /**
   * Code-signed (Windows Authenticode, macOS Developer ID + notarised).
   * Measured from the produced file by the release build, never assumed;
   * false is shown to the person, never hidden.
   */
  signed: boolean;
  /**
   * The publisher the operating system will name, read out of the
   * signature. Absent on an unsigned build - which is the honest answer,
   * because Windows will then say "Unknown publisher".
   */
  publisher?: string;
  components: BridgeReleaseComponent[];
}

/** framely-bridge-release.json, as the release workflow writes it. */
export interface BridgeRelease {
  schema: number;
  name: 'Framely Bridge';
  version: string;
  protocol: number;
  /** Bridges older than this are asked to update. */
  minimumVersion: string;
  releasedAt: string;
  /** The release page, for release notes. */
  notes: string;
  platforms: Partial<Record<BridgeTarget, BridgeReleasePlatform>>;
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256 = /^[a-f0-9]{64}$/;

/**
 * Accepts a release manifest only in the exact shape the release workflow
 * writes, with every installer under the official release origin. Anything
 * else is refused: remote metadata never gets to name an arbitrary file.
 */
export function parseBridgeRelease(raw: unknown, downloadPrefix: string | readonly string[] = BRIDGE_RELEASE_DOWNLOAD_PREFIXES): BridgeRelease {
  const prefixes: readonly string[] = typeof downloadPrefix === 'string' ? [downloadPrefix] : downloadPrefix;
  const fail = (why: string): never => {
    throw new Error(`Release manifest refused: ${why}`);
  };
  const str = (value: unknown, why: string, test: (s: string) => boolean = (s) => s.length > 0): string => (typeof value === 'string' && test(value) ? value : fail(why));
  const int = (value: unknown, why: string, min: number): number => (typeof value === 'number' && Number.isInteger(value) && value >= min ? value : fail(why));
  if (!raw || typeof raw !== 'object') fail('not an object');
  const r = raw as Record<string, unknown>;
  if (r.schema !== BRIDGE_RELEASE_SCHEMA) fail(`schema ${String(r.schema)}`);
  if (r.name !== 'Framely Bridge') fail('name');
  const version = str(r.version, 'version', (v) => SEMVER.test(v));
  const minimumVersion = str(r.minimumVersion, 'minimumVersion', (v) => SEMVER.test(v));
  const protocol = int(r.protocol, 'protocol', 1);
  const releasedAt = str(r.releasedAt, 'releasedAt', (v) => !Number.isNaN(Date.parse(v)));
  const notes = str(r.notes, 'notes', (v) => BRIDGE_RELEASE_REPOS.some((repo) => v.startsWith(`https://github.com/${repo}/`)));
  if (!r.platforms || typeof r.platforms !== 'object') fail('platforms');
  const platforms: Partial<Record<BridgeTarget, BridgeReleasePlatform>> = {};
  for (const [key, value] of Object.entries(r.platforms as Record<string, unknown>)) {
    const target = BRIDGE_TARGETS.find((info) => info.id === key) ?? fail(`unknown target ${key}`);
    if (!value || typeof value !== 'object') fail(`${key}: not an object`);
    const p = value as Record<string, unknown>;
    if (p.target !== key) fail(`${key}: target`);
    const installer = str(p.installer, `${key}: installer is not under the official release location`, (v) => prefixes.some((prefix) => v.startsWith(prefix)) &&!/[\s"'<>]/.test(v) && !v.split('/').includes('..') && !v.includes('?') && !v.includes('#'));
    const filename = str(p.filename, `${key}: filename`, (v) => /^[A-Za-z0-9._-]+$/.test(v) && installer.endsWith(`/${v}`));
    const sha256 = str(p.sha256, `${key}: sha256`, (v) => SHA256.test(v));
    const bytes = int(p.bytes, `${key}: bytes`, 1);
    const status = p.status === 'stable' || p.status === 'preview' ? p.status : fail(`${key}: status`);
    const signed = typeof p.signed === 'boolean' ? p.signed : fail(`${key}: signed`);
    // A publisher name is shown to a person as who the software is from, so it is
    // plain text of a sane length or it is not shown at all.
    const publisher = p.publisher === undefined ? undefined : str(p.publisher, `${key}: publisher`, (v) => v.length <= 120 && !/[<>"'\r\n]/.test(v));
    if (!Array.isArray(p.components) || p.components.length === 0) fail(`${key}: components`);
    const components: BridgeReleaseComponent[] = [];
    for (const component of p.components as unknown[]) {
      if (!component || typeof component !== 'object') fail(`${key}: component`);
      const c = component as Record<string, unknown>;
      const id = BRIDGE_COMPONENTS.find((info) => info.id === c.id)?.id ?? fail(`${key}: component ${String(c.id)}`);
      components.push({ id, version: str(c.version, `${key}: ${id} version`, (v) => v.length <= 64), bytes: int(c.bytes, `${key}: ${id} bytes`, 0) });
    }
    platforms[target.id] = { target: target.id, installer, filename, sha256, bytes, status, signed, ...(publisher ? { publisher } : {}), components };
  }
  return { schema: BRIDGE_RELEASE_SCHEMA, name: 'Framely Bridge', version, protocol, minimumVersion, releasedAt, notes, platforms };
}

/** -1, 0, 1 for semantic versions (pre-release tags compare as older than the release). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.split('-', 2);
    return { nums: (core ?? '').split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre ?? null };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/**
 * Which installer fits a computer, from what a browser can say about it.
 * Chromium's client hints give the architecture; other browsers only the
 * OS, and then the person is asked. `null` means: ask, or unsupported.
 */
export function resolveBridgeTarget(hints: { platform: string; arch?: string | null; bitness?: string | null; mobile?: boolean }): { os: BridgeOs | null; target: BridgeTarget | null } {
  const platform = hints.platform.toLowerCase();
  if (hints.mobile) return { os: null, target: null };
  // Chrome OS is not Linux for this purpose: a Bridge in its Linux container is not on the browser's loopback.
  const os: BridgeOs | null = /windows|win32|win64/.test(platform) ? 'windows' : /mac|darwin/.test(platform) ? 'macos' : /linux|x11/.test(platform) && !/android|cros|chrome os/.test(platform) ? 'linux' : null;
  if (!os) return { os: null, target: null };
  const arch = (hints.arch ?? '').toLowerCase();
  const arm = arch === 'arm' || arch === 'arm64' || arch === 'aarch64';
  const x86 = arch === 'x86' || arch === 'x86_64' || arch === 'amd64' || arch === 'x64';
  if (!arm && !x86) return { os, target: null };
  if (os === 'windows') return { os, target: x86 && hints.bitness === '32' ? null : arm ? 'windows-arm64' : 'windows-x64' };
  if (os === 'macos') return { os, target: arm ? 'macos-arm64' : 'macos-x64' };
  return { os, target: arm ? 'linux-arm64-deb' : 'linux-x64-deb' };
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
