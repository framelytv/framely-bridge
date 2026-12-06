/** Per-platform locations for configuration, history, downloads and temp files. */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const APP_DIR_NAME = 'yt-clipper';

/**
 * Directory holding settings.json and downloads.json.
 * `YTC_DATA_DIR` overrides it, which keeps tests (and portable installs) away
 * from the real user configuration.
 */
export function appDataDir(): string {
  const override = process.env.FRAMELY_DATA_DIR ?? process.env.YTC_DATA_DIR;
  if (override && override.trim().length > 0) return path.resolve(override);
  if (process.platform === 'win32') {
    const base = process.env.APPDATA ?? process.env.LOCALAPPDATA;
    if (base) return path.join(base, APP_DIR_NAME);
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_DIR_NAME);
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return path.join(xdg, APP_DIR_NAME);
  return path.join(os.homedir(), '.config', APP_DIR_NAME);
}

/** Where finished files land until the user picks something else. */
export function defaultOutputDir(): string {
  const downloads = path.join(os.homedir(), 'Downloads');
  const base = fs.existsSync(downloads) ? downloads : os.homedir();
  // Installs from before the rename keep exporting where they always did.
  const previous = path.join(base, 'YT Clipper');
  if (fs.existsSync(previous)) return previous;
  return path.join(base, 'Framely');
}

/** Isolated scratch space; one subdirectory per job. */
export function defaultTempDir(): string {
  return path.join(os.tmpdir(), APP_DIR_NAME);
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * True when `child` is inside `parent`. Used to keep temp cleanup from ever
 * escaping the temp root, whatever the configured value is.
 */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Where videos dropped or picked in the browser are kept. They are the
 * user's own files, so they live in the local (non-roaming) profile rather
 * than next to the settings, and are never cleaned up automatically.
 */
export function importsDir(): string {
  const override = process.env.YTC_DATA_DIR;
  if (override && override.trim().length > 0) return path.join(path.resolve(override), 'imports');
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA ?? process.env.APPDATA;
    if (base) return path.join(base, 'Framely', 'imports');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_DIR_NAME, 'imports');
  }
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) return path.join(xdg, APP_DIR_NAME, 'imports');
  return path.join(os.homedir(), '.local', 'share', APP_DIR_NAME, 'imports');
}
