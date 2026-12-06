// Packages a built Bridge (scripts/bridge/build.mjs) into the installer
// for its target, signs it when the credentials are present, and writes
// the target's entry for the release manifest.
//
//   node scripts/bridge/package.mjs [--target windows-x64] [--tag bridge-v1.0.0]
//
//   windows-*   Inno Setup (iscc)                → FramelyBridge-<v>-<target>.exe
//   macos-*     installers/macos/build-pkg.sh   → FramelyBridge-<v>-<target>.pkg
//   linux-*     installers/linux/build-deb.sh   → framely-bridge_<v>_<arch>.deb
//
// Before packaging, WHAT-IS-INSTALLED.txt is written from the install
// manifest so the operating system's own installer shows the same
// component list, versions and sizes the web app shows. After packaging,
// the installer's SHA-256 and size are measured and written to
// dist/bridge/release/<target>.json - the entry release-manifest.mjs
// merges. `status` is "preview" unless the target is named in
// FRAMELY_BRIDGE_STABLE_TARGETS (comma-separated) - the list of installers
// Framely has verified on real hardware; `signed` says whether a signature
// was actually applied. Neither is ever assumed.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadContract } from './contract.mjs';
import { changedSinceManifest } from './sign.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Framely Bridge's version (bridge/version.json).
const pkg = { version: JSON.parse(fs.readFileSync(path.join(root, 'bridge', 'version.json'), 'utf8')).version };
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const target = option('--target', process.platform === 'win32' ? `windows-${process.arch}` : process.platform === 'darwin' ? `macos-${process.arch}` : `linux-${process.arch}-deb`);
const tag = option('--tag', `bridge-v${pkg.version}`);
const os_ = target.startsWith('windows') ? 'windows' : target.startsWith('macos') ? 'macos' : 'linux';
const staged = path.join(root, 'dist', 'bridge', target);
const manifestFile = path.join(staged, 'install-manifest.json');
if (!fs.existsSync(manifestFile)) throw new Error(`${manifestFile} is missing: run scripts/bridge/build.mjs --target ${target} first`);
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
if (manifest.version !== pkg.version) throw new Error(`the built Bridge is ${manifest.version}, bridge/version.json says ${pkg.version}`);
// The installer packs the files exactly as the manifest describes them, or the install would not verify.
const changed = changedSinceManifest(manifest, staged);
if (changed.length) throw new Error(`changed since install-manifest.json was written (run build.mjs again): ${changed.join(', ')}`);
const outDir = path.join(root, 'dist', 'bridge', 'installers');
const releaseDir = path.join(root, 'dist', 'bridge', 'release');
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(releaseDir, { recursive: true });

// The product's pinned public origin and release location, from the contract (shared/bridge.ts); never typed here.
const { BRIDGE_TRUSTED_ORIGINS, BRIDGE_RELEASE_DOWNLOAD_PREFIX, BRIDGE_RELEASE_REPO } = await loadContract();
const publicOrigin = BRIDGE_TRUSTED_ORIGINS[0] ?? null;
const projectUrl = `https://github.com/${BRIDGE_RELEASE_REPO}`;
const STABLE = new Set((process.env.FRAMELY_BRIDGE_STABLE_TARGETS ?? '').split(',').map((t) => t.trim()).filter(Boolean));
const log = (message) => console.log(`[bridge:package] ${message}`);
const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { stdio: 'inherit', ...options });
  if (result.status !== 0) throw new Error(`${command} ${commandArgs.join(' ')} failed (${result.status})`);
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Whether the produced installer is really signed, and by whom - asked of
 * the file itself rather than inferred from "a signing secret was set".
 * The person is told "Verified publisher: X" on the strength of this, so a
 * signing step that silently failed must not be able to claim it.
 */
function signatureOf(file) {
  try {
    if (os_ === 'windows' && process.platform === 'win32') {
      const script = `$s = Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}'; if ($s.Status -eq 'Valid') { $s.SignerCertificate.Subject } else { '' }`;
      const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
      const subject = (result.stdout ?? '').trim();
      const name = /CN=("([^"]+)"|([^,]+))/.exec(subject);
      return subject ? { signed: true, publisher: (name?.[2] ?? name?.[3] ?? subject).trim() } : { signed: false, publisher: null };
    }
    if (os_ === 'macos' && process.platform === 'darwin') {
      const result = spawnSync('pkgutil', ['--check-signature', file], { encoding: 'utf8' });
      if (result.status !== 0) return { signed: false, publisher: null };
      const name = /Developer ID Installer: (.+?)(?: \(|$)/m.exec(result.stdout ?? '');
      return { signed: true, publisher: name?.[1]?.trim() ?? null };
    }
  } catch {
    // An unreadable signature is an unsigned installer as far as the person is concerned.
  }
  return { signed: false, publisher: null };
}

/** The component list as the OS installer shows it, from the same manifest the Bridge verifies against. */
function writeWhatIsInstalled() {
  const purposes = {
    bridge:
      os_ === 'windows'
        ? 'Your local Framely companion, and its icon in the notification area (status, start/stop, logs, folders). Connects Framely in your browser to the media tools on this computer. Listens on 127.0.0.1 (this computer) only; accepts nothing but supported video links.'
        : 'Your local Framely companion. Connects Framely in your browser to the media tools on this computer. Listens on 127.0.0.1 (this computer) only; accepts nothing but supported video links.',
    node: 'The Node.js runtime, compiled into the Framely Bridge executable. Nothing separate is installed.',
    'yt-dlp': 'Third-party media extraction dependency. Reads and downloads supported online videos on this computer.',
    ffmpeg: 'Third-party media processing dependency (LGPL build). Merges video and audio locally, and converts a video only when Framely could not otherwise edit it.',
  };
  const lines = [
    `Framely Bridge ${manifest.version} (${manifest.target}, build ${manifest.build})`,
    '',
    'A small optional desktop companion for Framely. It lets your computer handle',
    'supported online video imports locally: the download and processing happen',
    "here, not on Framely's servers. You never need it to use Framely with your",
    'own files.',
    '',
    'WHAT WILL BE INSTALLED',
    '',
  ];
  for (const component of manifest.components) {
    const bytes = component.files.reduce((sum, file) => sum + file.bytes, 0);
    lines.push(`  ${component.id === 'bridge' ? 'Framely Bridge' : component.id === 'node' ? 'Node.js runtime' : component.id === 'yt-dlp' ? 'yt-dlp' : 'FFmpeg'}  ${component.version}${bytes > 0 ? `  (${mb(bytes)})` : ''}`);
    lines.push(`    ${purposes[component.id] ?? ''}`);
    if (component.licence) lines.push(`    Licence: ${component.licence}${component.source ? ` - ${component.source}` : ''}`);
    lines.push('');
  }
  lines.push('  Bridge configuration');
  lines.push("    A small folder in your user profile (settings, install record, log). Created at first start.");
  lines.push('');
  lines.push('  Temporary media workspace');
  lines.push("    A folder in your system's temporary directory, used while an import runs and emptied afterwards.");
  lines.push('');
  lines.push(os_ === 'windows' ? 'STARTUP: a shortcut in your Startup folder starts Framely Bridge and its notification-area icon when you sign in. It waits idle until Framely asks it to import a link. Quit it from the icon\'s menu at any time.' : os_ === 'macos' ? 'STARTUP: a launch agent (~/Library/LaunchAgents/com.framely.bridge.plist) starts Framely Bridge when you sign in. It waits idle until Framely asks it to import a link.' : 'STARTUP: an XDG autostart entry starts Framely Bridge with your desktop session. It waits idle until Framely asks it to import a link.');
  lines.push('');
  lines.push('WHAT IT DOES NOT DO: no remote access, no command execution for web pages, no access to your files beyond its own folders, no telemetry, no clipboard monitoring. Details: ' + (publicOrigin ? `${publicOrigin}/bridge/security` : 'the Security & privacy page inside Framely.'));
  lines.push('');
  lines.push('REMOVAL: ' + (os_ === 'windows' ? 'Settings > Apps > Framely Bridge > Uninstall.' : os_ === 'macos' ? 'run "Uninstall Framely Bridge.command" in /Applications/Framely Bridge.' : 'remove the framely-bridge package with your software manager or apt.'));
  lines.push('');
  lines.push('Only import content you have the right or permission to use, and follow the relevant platform\'s terms and applicable law.');
  lines.push('');
  const text = lines.join('\r\n');
  fs.writeFileSync(path.join(staged, 'WHAT-IS-INSTALLED.txt'), text);
}

function packageWindows() {
  const filename = `FramelyBridge-${pkg.version}-${target}.exe`;
  // FRAMELY_WIN_SIGN_CMD is a signtool command line (BUILDING.md). Inno substitutes $f.
  // Inno signs only the installer and its uninstaller; the programs inside were
  // signed by build.mjs before the manifest hashed them.
  const iscc = process.env.ISCC ?? (process.platform === 'win32' ? ['C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe', 'C:\\Program Files\\Inno Setup 6\\ISCC.exe'].find((candidate) => fs.existsSync(candidate)) : null) ?? 'iscc';
  const arch = target === 'windows-arm64' ? 'arm64' : 'x64compatible';
  const defines = [`/DAppVersion=${pkg.version}`, `/DProjectUrl=${projectUrl}`, `/DSourceDir=${staged}`, `/DOutputDir=${outDir}`, `/DOutputName=${filename.replace(/\.exe$/, '')}`, `/DArch=${arch}`];
  if (process.env.FRAMELY_WIN_SIGN_CMD) defines.push(`/Ssigntool=${process.env.FRAMELY_WIN_SIGN_CMD}`, '/DSign=1');
  run(iscc, [...defines, path.join(root, 'installers', 'windows', 'framely-bridge.iss')]);
  return { filename };
}

function packageMac() {
  const filename = `FramelyBridge-${pkg.version}-${target}.pkg`;
  run('bash', [path.join(root, 'installers', 'macos', 'build-pkg.sh'), staged, pkg.version, target, path.join(outDir, filename)], { env: { ...process.env, FRAMELY_BRIDGE_PROJECT_URL: projectUrl } });
  return { filename };
}

function packageLinux() {
  const arch = target === 'linux-arm64-deb' ? 'arm64' : 'amd64';
  const filename = `framely-bridge_${pkg.version}_${arch}.deb`;
  run('bash', [path.join(root, 'installers', 'linux', 'build-deb.sh'), staged, pkg.version, target, path.join(outDir, filename)], { env: { ...process.env, FRAMELY_BRIDGE_PROJECT_URL: projectUrl } });
  return { filename };
}

writeWhatIsInstalled();
if (args.includes('--what-only')) {
  log(`wrote ${path.join(staged, 'WHAT-IS-INSTALLED.txt')}`);
  process.exit(0);
}
const { filename } = os_ === 'windows' ? packageWindows() : os_ === 'macos' ? packageMac() : packageLinux();
const file = path.join(outDir, filename);
if (!fs.existsSync(file)) throw new Error(`${file} was not produced`);
const { signed, publisher } = signatureOf(file);
if (process.env.FRAMELY_WIN_SIGN_CMD && !signed) throw new Error('a signing command was configured but the installer is not signed: refusing to publish a build that would claim otherwise');
const entry = {
  target,
  installer: `${BRIDGE_RELEASE_DOWNLOAD_PREFIX}${tag}/${filename}`,
  filename,
  sha256: sha256(file),
  bytes: fs.statSync(file).size,
  status: STABLE.has(target) ? 'stable' : 'preview',
  signed,
  ...(publisher ? { publisher } : {}),
  components: manifest.components.map((component) => ({ id: component.id, version: component.version, bytes: component.files.reduce((sum, f) => sum + f.bytes, 0) })),
};
fs.writeFileSync(path.join(releaseDir, `${target}.json`), `${JSON.stringify(entry, null, 2)}\n`);
fs.writeFileSync(`${file}.sha256`, `${entry.sha256}  ${filename}\n`);
log(`${filename} ${mb(entry.bytes)} sha256 ${entry.sha256} ${signed ? `signed by ${publisher ?? 'a certificate'}` : 'UNSIGNED'} ${entry.status}`);
