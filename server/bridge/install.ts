/**
 * What a packaged Framely Bridge knows about its own installation.
 *
 * The build writes `install-manifest.json` next to the executable: the
 * version, the target, and every component with the files it consists of
 * and their sha256 as measured at build time (scripts/bridge/build.mjs).
 * At start, and on `--verify`, the Bridge hashes those files again. The
 * result is reported in `capabilities.install.verified`, so the browser's
 * "Installation verified" line is a measurement, never a hope.
 *
 * This guards against a damaged or half-finished installation. It is not a
 * defence against someone who can already write to the program folder -
 * that person could rewrite the manifest too; the operating system's code
 * signature is the defence there.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BridgeComponentId, BridgeTarget } from '../../shared/bridge.js';

export interface InstallManifestFile {
  /** Relative to the install directory; forward slashes. */
  path: string;
  sha256: string;
  bytes: number;
}

export interface InstallManifestComponent {
  id: BridgeComponentId;
  version: string;
  files: InstallManifestFile[];
  /** Where the exact build came from (a release tag or a source archive). */
  source?: string;
  licence?: string;
}

export interface InstallManifest {
  schema: 1;
  name: 'Framely Bridge';
  version: string;
  target: BridgeTarget;
  build: string;
  builtAt: string;
  components: InstallManifestComponent[];
}

export interface VerifiedComponent {
  id: BridgeComponentId;
  version: string;
  ok: boolean;
  /** Files that did not match, by relative path. */
  failed: string[];
}

export interface InstallVerification {
  ok: boolean;
  components: VerifiedComponent[];
}

export const INSTALL_MANIFEST_NAME = 'install-manifest.json';

/** The folder the Bridge program lives in: next to the executable when packaged, the repository otherwise. */
/**
 * Which program this is, without saying where it lives: a hash of the
 * executable's canonical path (lower-cased on Windows). The tray and a
 * second copy of the Bridge compute the same value for their own
 * executable to tell *this* installation from another Bridge on the port.
 */
export function instanceId(executable: string = process.execPath): string {
  let canonical = executable;
  try {
    canonical = fs.realpathSync.native(executable);
  } catch {
    canonical = path.resolve(executable);
  }
  if (process.platform === 'win32') canonical = canonical.toLowerCase();
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

export function installDir(): string {
  const explicit = (process.env.FRAMELY_BRIDGE_HOME ?? '').trim();
  if (explicit) return path.resolve(explicit);
  return path.dirname(process.execPath);
}

export function readInstallManifest(dir: string = installDir()): InstallManifest | null {
  const file = path.join(dir, INSTALL_MANIFEST_NAME);
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as InstallManifest;
    if (parsed.schema !== 1 || parsed.name !== 'Framely Bridge' || !Array.isArray(parsed.components)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** Never lets a manifest path escape the install directory, whatever it says. */
function insideInstall(dir: string, relative: string): string | null {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) return null;
  const full = path.resolve(dir, relative);
  return full.startsWith(path.resolve(dir) + path.sep) ? full : null;
}

/** Hashes every file the manifest lists; the executable itself is skipped when it is the running one (it cannot verify itself). */
export async function verifyInstall(manifest: InstallManifest, dir: string = installDir()): Promise<InstallVerification> {
  const components: VerifiedComponent[] = [];
  const self = path.resolve(process.execPath);
  for (const component of manifest.components) {
    const failed: string[] = [];
    for (const file of component.files) {
      const full = insideInstall(dir, file.path);
      if (!full) {
        failed.push(file.path);
        continue;
      }
      if (path.resolve(full) === self) continue;
      try {
        const stat = await fs.promises.stat(full);
        if (stat.size !== file.bytes) {
          failed.push(file.path);
          continue;
        }
        if ((await sha256File(full)) !== file.sha256.toLowerCase()) failed.push(file.path);
      } catch {
        failed.push(file.path);
      }
    }
    components.push({ id: component.id, version: component.version, ok: failed.length === 0, failed });
  }
  return { ok: components.every((component) => component.ok), components };
}

/** Whether the Bridge is registered to start with the session, by the artefact each installer leaves - or null when unknown. */
export function autostartRegistered(): boolean | null {
  try {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
    if (process.platform === 'win32') {
      const startup = path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Framely Bridge.lnk');
      return fs.existsSync(startup);
    }
    if (process.platform === 'darwin') return fs.existsSync(path.join(home, 'Library', 'LaunchAgents', 'com.framely.bridge.plist'));
    return fs.existsSync('/etc/xdg/autostart/framely-bridge.desktop') || fs.existsSync(path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'autostart', 'framely-bridge.desktop'));
  } catch {
    return null;
  }
}

/** `windows` | `macos` | `linux` for the capability report. */
export function platformName(): string {
  return process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform;
}

let cached: Promise<{ manifest: InstallManifest | null; verification: InstallVerification | null }> | null = null;

/** The manifest and its verification, measured once per process (and again on demand). */
export function installState(force = false): Promise<{ manifest: InstallManifest | null; verification: InstallVerification | null }> {
  if (cached && !force) return cached;
  cached = (async () => {
    const manifest = readInstallManifest();
    if (!manifest) return { manifest: null, verification: null };
    return { manifest, verification: await verifyInstall(manifest) };
  })();
  return cached;
}
