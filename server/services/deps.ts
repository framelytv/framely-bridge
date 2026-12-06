/**
 * Locates yt-dlp, ffmpeg and ffprobe.
 *
 * Lookup order: the tools bundled with Framely Bridge (FRAMELY_BRIDGE_TOOLS,
 * set by the packaged Bridge; never by a request), then the configured path,
 * then PATH, then well-known install locations for the current platform,
 * then (for yt-dlp only) the Python module. Nothing is ever downloaded
 * automatically.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DependencyInfo, DependencyReport } from '../../shared/bridgeTypes.js';
import { AppError } from '../lib/errors.js';
import { run } from '../lib/proc.js';
import { getSettings } from './settings.js';

export type DependencyName = 'yt-dlp' | 'ffmpeg' | 'ffprobe';

/** A runnable tool: the executable plus any fixed leading arguments. */
export interface ResolvedTool {
  command: string;
  args: string[];
  version: string | null;
  /** Human-readable form, e.g. `python -m yt_dlp`. */
  display: string;
}

interface Detection {
  info: DependencyInfo;
  tool: ResolvedTool | null;
}

const VERSION_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 30_000;

/**
 * Flag each tool answers a version query with. The ffmpeg family rejects the
 * GNU-style double dash (`ffmpeg --version` exits non-zero), so this cannot be
 * one shared string.
 */
const VERSION_FLAG: Record<DependencyName, string> = {
  'yt-dlp': '--version',
  ffmpeg: '-version',
  ffprobe: '-version',
};

let cache: { report: DependencyReport; tools: Map<DependencyName, ResolvedTool>; at: number } | null =
  null;

/** Discards the cached detection, e.g. after the user edits a path. */
export function invalidateDependencyCache(): void {
  cache = null;
}

export async function detectDependencies(force = false): Promise<DependencyReport> {
  await ensureDetected(force);
  return cache!.report;
}

/**
 * Returns a runnable tool or throws an AppError explaining what to install.
 * Every call site funnels through here, so a missing binary can never turn
 * into a raw ENOENT further down.
 */
export async function requireTool(name: DependencyName): Promise<ResolvedTool> {
  await ensureDetected(false);
  const tool = cache!.tools.get(name);
  if (tool) return tool;
  throw new AppError(missingMessage(name), {
    code: `missing-${name}`,
    status: 503,
    details: `${name} was not found on PATH or in any known install location. Set its path in Settings.`,
  });
}

function missingMessage(name: DependencyName): string {
  if (name === 'yt-dlp') {
    return 'yt-dlp is not installed. It is required to read YouTube metadata and media.';
  }
  if (name === 'ffprobe') {
    return 'ffprobe is not installed. It ships with ffmpeg and is required to inspect media.';
  }
  return 'ffmpeg is not installed. It is required to cut, merge and convert video.';
}

async function ensureDetected(force: boolean): Promise<void> {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return;

  const settings = getSettings();
  const configured: Record<DependencyName, string | null> = {
    'yt-dlp': settings.ytDlpPath,
    ffmpeg: settings.ffmpegPath,
    ffprobe: settings.ffprobePath,
  };

  const names: DependencyName[] = ['yt-dlp', 'ffmpeg', 'ffprobe'];
  const detections = await Promise.all(
    names.map((name) => detect(name, configured[name])),
  );

  const tools = new Map<DependencyName, ResolvedTool>();
  for (const detection of detections) {
    if (detection.tool) tools.set(detection.info.name, detection.tool);
  }

  cache = {
    at: Date.now(),
    tools,
    report: {
      // ffprobe is bundled with ffmpeg, so all three must be present to work.
      ok: detections.every((d) => d.info.found),
      dependencies: detections.map((d) => d.info),
      checkedAt: Date.now(),
    },
  };
}

async function detect(name: DependencyName, configuredPath: string | null): Promise<Detection> {
  const candidates: Array<{ command: string; args: string[]; source: DependencyInfo['source'] }> =
    [];

  const bundled = bundledTool(name);
  if (bundled) candidates.push({ command: bundled, args: [], source: 'bundled' });
  if (configuredPath) {
    candidates.push({ command: configuredPath, args: [], source: 'configured' });
  }
  candidates.push({ command: name, args: [], source: 'path' });
  for (const location of commonLocations(name)) {
    candidates.push({ command: location, args: [], source: 'common-location' });
  }
  if (name === 'yt-dlp') {
    for (const python of pythonCommands()) {
      candidates.push({ command: python, args: ['-m', 'yt_dlp'], source: 'python-module' });
    }
  }

  let lastError: string | null = null;
  for (const candidate of candidates) {
    // Skip absolute paths that plainly do not exist before paying for a spawn.
    if (path.isAbsolute(candidate.command) && !fs.existsSync(candidate.command)) continue;
    const version = await probeVersion(candidate.command, candidate.args, VERSION_FLAG[name]);
    if (version.ok) {
      const display =
        candidate.args.length > 0
          ? `${candidate.command} ${candidate.args.join(' ')}`
          : candidate.command;
      return {
        info: {
          name,
          found: true,
          path: display,
          version: version.value,
          source: candidate.source,
          error: null,
        },
        tool: { command: candidate.command, args: candidate.args, version: version.value, display },
      };
    }
    if (candidate.source === 'configured') {
      lastError = version.error ?? 'The configured path could not be run.';
    }
  }

  return {
    info: {
      name,
      found: false,
      path: null,
      version: null,
      source: null,
      error: lastError,
    },
    tool: null,
  };
}

/** The copy of a tool that shipped with Framely Bridge, when this process is one. */
export function bundledTool(name: DependencyName): string | null {
  const dir = (process.env.FRAMELY_BRIDGE_TOOLS ?? '').trim();
  if (!dir) return null;
  return path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
}

async function probeVersion(
  command: string,
  args: string[],
  versionFlag: string,
): Promise<{ ok: boolean; value: string | null; error: string | null }> {
  try {
    const result = await run(command, [...args, versionFlag], {
      timeoutMs: VERSION_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      return { ok: false, value: null, error: result.stderr.split('\n')[0] ?? null };
    }
    const firstLine = (result.stdout || result.stderr).split(/\r?\n/)[0]?.trim() ?? '';
    return { ok: true, value: parseVersion(firstLine), error: null };
  } catch (error) {
    return {
      ok: false,
      value: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** `ffmpeg version 6.1.1-essentials_build ...` -> `6.1.1-essentials_build`. */
function parseVersion(line: string): string {
  const match = /version\s+(\S+)/i.exec(line);
  if (match?.[1]) return match[1];
  return line.length > 0 ? line : 'unknown';
}

function pythonCommands(): string[] {
  return process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
}

/**
 * Directories that typically hold package-manager shims. yt-dlp looks these up
 * itself at run time - for ffmpeg when merging streams, and for a JavaScript
 * runtime such as Deno - so they are worth putting on its PATH even when the
 * app was launched from a shell that lacks them.
 */
function commonToolDirs(): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    return [
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      path.join(home, 'scoop', 'shims'),
      path.join('C:\\', 'ProgramData', 'chocolatey', 'bin'),
      path.join(home, '.deno', 'bin'),
      path.join(home, '.bun', 'bin'),
    ];
  }
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/snap/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.deno', 'bin'),
    path.join(home, '.bun', 'bin'),
  ];
}

/**
 * Builds a PATH value with `dirs` prepended to `existing`.
 *
 * Skips directories that do not exist or are already present, so the value
 * cannot grow without bound across repeated calls. Comparison is
 * case-insensitive on Windows, where PATH entries are.
 */
export function buildToolPath(
  dirs: readonly string[],
  existing: string,
  exists: (dir: string) => boolean = (dir) => fs.existsSync(dir),
): string {
  const separator = path.delimiter;
  const normalize = (value: string): string => {
    const trimmed = value.replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  };

  const present = new Set(
    existing
      .split(separator)
      .filter((entry) => entry.length > 0)
      .map(normalize),
  );

  const additions: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    const key = normalize(dir);
    if (present.has(key)) continue;
    if (!exists(dir)) continue;
    present.add(key);
    additions.push(dir);
  }

  if (additions.length === 0) return existing;
  return existing.length > 0 ? `${additions.join(separator)}${separator}${existing}` : additions.join(separator);
}

/**
 * Environment for spawning yt-dlp: the resolved ffmpeg location plus the usual
 * shim directories, so yt-dlp can find the helpers it shells out to.
 */
export async function toolSpawnEnv(): Promise<Record<string, string>> {
  await ensureDetected(false);

  const dirs: string[] = [];
  for (const name of ['ffmpeg', 'ffprobe'] as const) {
    const tool = cache?.tools.get(name);
    // Only an absolute path tells us a directory; a bare `ffmpeg` was found on
    // PATH already.
    if (tool && path.isAbsolute(tool.command)) dirs.push(path.dirname(tool.command));
  }
  dirs.push(...commonToolDirs());

  const existing = process.env.PATH ?? '';
  const next = buildToolPath(dirs, existing);
  return next === existing ? {} : { PATH: next };
}

function commonLocations(name: DependencyName): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const exe = `${name}.exe`;
    const localAppData = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
    const locations = [
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links', exe),
      path.join(localAppData, 'Programs', name, exe),
      path.join(home, 'scoop', 'shims', exe),
      path.join('C:\\', 'ProgramData', 'chocolatey', 'bin', exe),
      path.join('C:\\', 'Program Files', name, exe),
      path.join('C:\\', 'Program Files', 'ffmpeg', 'bin', exe),
      path.join('C:\\', 'ffmpeg', 'bin', exe),
      path.join(home, exe),
    ];
    // pip --user installs land in a per-Python-version Scripts directory.
    locations.push(...scanPythonScripts(path.join(appData, 'Python'), exe));
    return locations;
  }

  const dirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/snap/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, 'bin'),
  ];
  return dirs.map((dir) => path.join(dir, name));
}

function scanPythonScripts(pythonRoot: string, exe: string): string[] {
  try {
    return fs
      .readdirSync(pythonRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(pythonRoot, entry.name, 'Scripts', exe));
  } catch {
    return [];
  }
}
