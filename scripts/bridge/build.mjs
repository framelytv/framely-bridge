// Builds Framely Bridge for one target: the executable, its bundled tools,
// the licences and the install manifest - everything an installer packs.
//
//   node scripts/bridge/build.mjs [--target windows-x64] [--skip-tools] [--check]
//
// Steps, each honest about what it did:
//   1. bundle    server/bridge/main.ts and everything it imports into one
//                CommonJS file (esbuild).
//   2. sea       a Node.js single-executable application: the bundle is
//                injected into a copy of the Node binary this script runs on
//                (postject). The target must match the host; CI builds each
//                target on its own operating system and architecture.
//   2a. stamp    Windows only: the copy of node.exe gets the Bridge's own
//                version resource and icon (installers/windows/stamp), so
//                Explorer, Task Manager and SmartScreen show "Framely Bridge"
//                and its version, not Node's. Node's signature is removed
//                first: it no longer matches once the Bridge is injected.
//   2b. tray     Windows only: FramelyBridgeTray.exe, the notification-area
//                icon (installers/windows/tray), compiled by the C# compiler
//                that ships with Windows' .NET Framework 4.8. No SDK, no
//                download; a missing compiler stops the build.
//   3. tools     yt-dlp and FFmpeg from bridge/tools.json: downloaded to a
//                cache, verified by SHA-256 *before* extraction, placed in
//                tools/, their licences in licenses/. A checksum mismatch
//                stops the build. Only what the Bridge runs is packed -
//                ffprobe is not, which is half the FFmpeg download.
//   3a. sign     Windows, when FRAMELY_WIN_SIGN_CMD is set: the executable, the
//                tray and the tools are Authenticode-signed HERE, before they
//                are hashed (scripts/bridge/sign.mjs) - signing changes a
//                file's bytes, so a manifest taken first would not verify.
//   4. manifest  install-manifest.json: every file with its measured size and
//                SHA-256, every component with the version the tool itself
//                reports when run (or, cross-building, the pinned one).
//   5. check     (--check) runs the produced executable: --version, then
//                --verify, which must say "Installation verified".
//
// Output: dist/bridge/<target>/  (framely-bridge[.exe], FramelyBridgeTray.exe
// on Windows, tools/, licenses/, install-manifest.json). See BUILDING.md.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadContract } from './contract.mjs';
import { programsToSign, signWindowsPrograms } from './sign.mjs';
import { buildVstHost } from './vst-host.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Framely Bridge's version (bridge/version.json).
const pkg = { version: JSON.parse(fs.readFileSync(path.join(root, 'bridge', 'version.json'), 'utf8')).version };
// Where the Bridge's source is published (shared/bridge.ts), for the install manifest's record of it.
const CONTRACT = await loadContract();
const tools = JSON.parse(fs.readFileSync(path.join(root, 'bridge', 'tools.json'), 'utf8'));

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const HOST_TARGET = (() => {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : null;
  if (!arch) return null;
  if (process.platform === 'win32') return `windows-${arch}`;
  if (process.platform === 'darwin') return `macos-${arch}`;
  if (process.platform === 'linux') return `linux-${arch}-deb`;
  return null;
})();

const target = option('--target', HOST_TARGET);
if (!target) throw new Error('This host is not a Bridge target; pass --target.');
const os_ = target.startsWith('windows') ? 'windows' : target.startsWith('macos') ? 'macos' : 'linux';
const exeName = os_ === 'windows' ? 'framely-bridge.exe' : 'framely-bridge';
const out = path.join(root, 'dist', 'bridge', target);
const cache = path.join(root, 'dist', 'bridge', 'cache');
const work = path.join(root, 'dist', 'bridge', 'work', target);

const log = (step, message) => console.log(`[bridge:${step}] ${message}`);

function sha256(file) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function gitSha() {
  if (process.env.FRAMELY_BUILD) return process.env.FRAMELY_BUILD;
  try {
    return execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || 'dev';
  } catch {
    return 'dev';
  }
}

/** Downloads a pinned file and checks it. `url` may be a list: each is tried in turn while one is missing (a copy first, then upstream); a file that is there but wrong is never passed over. */
async function download(url, expectedSha, expectedBytes) {
  fs.mkdirSync(cache, { recursive: true });
  const cached = path.join(cache, expectedSha);
  if (fs.existsSync(cached) && sha256(cached) === expectedSha) return cached;
  const urls = Array.isArray(url) ? url : [url];
  let response = null;
  for (const candidate of urls) {
    log('tools', `downloading ${candidate}`);
    response = await fetch(candidate, { redirect: 'follow' });
    if (response.ok) {
      url = candidate;
      break;
    }
    log('tools', `${candidate}: HTTP ${response.status}${candidate === urls.at(-1) ? '' : ', trying the next source'}`);
  }
  if (!response?.ok) throw new Error(`${urls.join(', ')}: none could be downloaded (last HTTP ${response?.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (expectedBytes && bytes.length !== expectedBytes) throw new Error(`${url}: ${bytes.length} bytes, expected ${expectedBytes}`);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedSha) throw new Error(`${url}: SHA-256 ${actual} does not match the pinned ${expectedSha}; refusing to use it`);
  fs.writeFileSync(cached, bytes);
  return cached;
}

/** Extracts an archive into a fresh folder with the tools the host has (bsdtar reads zip and tar.xz; unzip for zip on Linux). */
function extract(archive, kind, into) {
  fs.rmSync(into, { recursive: true, force: true });
  fs.mkdirSync(into, { recursive: true });
  // Windows: the system's bsdtar by full path - a GNU tar on PATH (Git) reads "C:" as a host name.
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const result = kind === 'zip' && process.platform === 'linux' ? spawnSync('unzip', ['-q', archive, '-d', into], { stdio: 'inherit' }) : spawnSync(tar, ['-xf', archive, '-C', into], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`could not extract ${archive}`);
}

/** Finds a member by its path with the archive's single top-level folder removed. */
function findMember(dir, member) {
  const entries = fs.readdirSync(dir);
  const roots = entries.length === 1 && fs.statSync(path.join(dir, entries[0])).isDirectory() ? [path.join(dir, entries[0])] : [dir];
  for (const base of roots) {
    const candidate = path.join(base, ...member.split('/'));
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`${member} not found in the archive`);
}

/** Windows: a console program started at login would open a window. The PE subsystem is set to GUI (2); Node then writes nothing to a console, and the Bridge logs to its file. */
function patchWindowsSubsystem(file) {
  const buffer = fs.readFileSync(file);
  const peOffset = buffer.readUInt32LE(0x3c);
  if (buffer.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('not a PE file');
  const optionalHeader = peOffset + 4 + 20;
  const magic = buffer.readUInt16LE(optionalHeader);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error('unknown PE optional header');
  const subsystemOffset = optionalHeader + 68;
  const current = buffer.readUInt16LE(subsystemOffset);
  if (current !== 3 && current !== 2) throw new Error(`unexpected subsystem ${current}`);
  buffer.writeUInt16LE(2, subsystemOffset);
  fs.writeFileSync(file, buffer);
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { stdio: 'inherit', ...options });
  if (result.status !== 0) throw new Error(`${command} ${commandArgs.join(' ')} failed (${result.status})`);
}

function runCapture(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${command} ${commandArgs.join(' ')} failed: ${result.stderr}`);
  return (result.stdout || result.stderr).trim();
}

async function bundle() {
  const esbuild = await import('esbuild');
  fs.mkdirSync(work, { recursive: true });
  const outfile = path.join(work, 'main.cjs');
  const result = await esbuild.build({
    entryPoints: [path.join(root, 'server', 'bridge', 'main.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile,
    sourcemap: false,
    minify: false,
    // Licence comments are not kept in the bundle: each package's whole licence goes in licenses/NPM-PACKAGES.txt.
    legalComments: 'none',
    metafile: true,
    // ESM code paths that ask "where am I" get the executable's own location.
    define: { 'import.meta.url': '__framelyMetaUrl' },
    banner: { js: "const __framelyMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
    logLevel: 'warning',
  });
  if (result.errors.length > 0) throw new Error('bundle failed');
  log('bundle', `${outfile} (${Math.round(fs.statSync(outfile).size / 1024)} KB)`);
  writeNpmNotices(result.metafile);
  return outfile;
}

/** The npm packages compiled into the executable, from the bundle's own record of its inputs. */
let npmPackages = [];

/** Packages that ship no licence of their own: its text, as their source has it. */
const UNPACKED = { werift: 'legal/texts/werift-MIT.txt' };

/**
 * licenses/NPM-PACKAGES.txt: every npm package the bundle took code from - its name, version, licence and the whole
 * licence text it ships - so the executable carries its dependencies' notices.
 */
function writeNpmNotices(metafile) {
  const dirs = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const at = input.replace(/\\/g, '/').lastIndexOf('node_modules/');
    if (at < 0) continue;
    const rest = input.replace(/\\/g, '/').slice(at + 'node_modules/'.length).split('/');
    const name = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
    // Inputs are relative to the directory esbuild ran in (this process's).
    dirs.add(path.resolve(input.replace(/\\/g, '/').slice(0, at), 'node_modules', ...name.split('/')));
  }
  const entries = [];
  for (const dir of [...dirs].sort()) {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const files = fs.readdirSync(dir);
    const licenceFile = files.find((name) => /^(licen[cs]e|copying)(\.|$)/i.test(name));
    const licence = typeof manifest.license === 'string' ? manifest.license : manifest.license?.type ?? 'see its licence text';
    let text = licenceFile ? fs.readFileSync(path.join(dir, licenceFile), 'utf8').trim() : null;
    if (!text && UNPACKED[manifest.name]) text = fs.readFileSync(path.join(root, UNPACKED[manifest.name]), 'utf8').trim();
    if (!text) {
      // A few packages keep their licence in the README's "License" section instead of a file of its own.
      const readme = files.find((name) => /^readme(\.|$)/i.test(name));
      const section = readme ? /^#+\s*licen[cs]e\b[^\n]*\n([\s\S]*?)(?=^#+\s|(?![\s\S]))/im.exec(fs.readFileSync(path.join(dir, readme), 'utf8'))?.[1]?.trim() : null;
      if (!section) throw new Error(`${manifest.name} ${manifest.version} ships no licence text: its notice cannot be included`);
      text = `(from its README)\n\n${section}`;
    }
    // What it took from others, where it says so in a file of its own.
    for (const name of files.filter((one) => /^third.?party.*\.(txt|md)$/i.test(one))) text += `\n\n--- ${name}\n\n${fs.readFileSync(path.join(dir, name), 'utf8').trim()}`;
    entries.push({ name: manifest.name, version: manifest.version, licence, text });
  }
  npmPackages = entries;
  const licensesDir = path.join(out, 'licenses');
  fs.mkdirSync(licensesDir, { recursive: true });
  fs.writeFileSync(
    path.join(licensesDir, 'NPM-PACKAGES.txt'),
    [
      `The npm packages compiled into the Framely Bridge executable (${entries.length}), each with its licence.`,
      '',
      ...entries.flatMap((entry) => [`=== ${entry.name} ${entry.version} - ${entry.licence}`, '', entry.text, '', '']),
    ].join('\n'),
  );
  log('notices', `${entries.length} npm packages, licences in licenses/NPM-PACKAGES.txt`);
}

function buildExecutable(mainFile) {
  if (target !== HOST_TARGET) throw new Error(`A ${target} executable can only be built on a ${target} host (this is ${HOST_TARGET}); the Node binary is copied from the host.`);
  fs.mkdirSync(out, { recursive: true });
  const blob = path.join(work, 'sea-prep.blob');
  const seaConfig = path.join(work, 'sea-config.json');
  fs.writeFileSync(seaConfig, JSON.stringify({ main: mainFile, output: blob, disableExperimentalSEAWarning: true }, null, 2));
  run(process.execPath, ['--experimental-sea-config', seaConfig]);
  const exe = path.join(out, exeName);
  fs.copyFileSync(process.execPath, exe);
  fs.chmodSync(exe, 0o755);
  if (os_ === 'windows') stampWindowsExecutable(exe);
  if (os_ === 'macos') run('codesign', ['--remove-signature', exe]);
  // Wherever npm put it (resolved like any import), not a path typed here.
  const postject = createRequire(import.meta.url).resolve('postject/dist/cli.js');
  const inject = [postject, exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', ...(os_ === 'macos' ? ['--macho-segment-name', 'NODE_SEA'] : [])];
  run(process.execPath, inject);
  if (os_ === 'windows') patchWindowsSubsystem(exe);
  if (os_ === 'macos') run('codesign', ['--sign', process.env.FRAMELY_MAC_SIGN_IDENTITY ?? '-', '--force', '--options', 'runtime', '--timestamp', exe]);
  log('sea', `${exe} (${Math.round(fs.statSync(exe).size / (1024 * 1024))} MB, Node ${process.versions.node})`);
  return exe;
}

/** Windows' own C# compiler (.NET Framework 4.8 is part of Windows 10 and 11): the tray needs nothing installed. */
function findCsc() {
  const windir = process.env.SystemRoot ?? 'C:\\Windows';
  for (const framework of ['Framework64', 'Framework']) {
    const candidate = path.join(windir, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('csc.exe (.NET Framework 4.8) was not found; the Windows tray cannot be built.');
}

const TRAY_SOURCE = path.join(root, 'installers', 'windows', 'tray', 'FramelyBridgeTray.cs');
const TRAY_MANIFEST = path.join(root, 'installers', 'windows', 'tray', 'FramelyBridgeTray.manifest');
const trayCompile = () => ['/nologo', '/codepage:65001', '/target:winexe', '/platform:anycpu', '/optimize+', `/win32manifest:${TRAY_MANIFEST}`, '/r:System.Web.Extensions.dll', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll'];
let iconFile = null;

/** The Bridge's icon, drawn by the tray's own code (a first build of the tray writes it: --write-icon). Once per build. */
function drawIcon() {
  if (iconFile) return iconFile;
  fs.mkdirSync(work, { recursive: true });
  const draft = path.join(work, 'tray-draft.exe');
  const ico = path.join(work, 'framely-bridge.ico');
  run(findCsc(), [...trayCompile(), `/out:${draft}`, TRAY_SOURCE]);
  run(draft, ['--write-icon', ico]);
  iconFile = ico;
  return ico;
}

/** A.B.C.0 - the four-part form Windows shows as "File version". */
const fileVersion = () => `${pkg.version}.0`;

/**
 * node.exe carries Node's Authenticode signature. Injecting the Bridge breaks it either way, and a stale certificate
 * table at the end of the file gets in the way of the resource update, so it is removed: the data-directory entry is
 * cleared and the file ends where the certificate began. A release is signed afresh before the manifest (sign.mjs).
 */
function stripSignature(file) {
  const buffer = fs.readFileSync(file);
  const peOffset = buffer.readUInt32LE(0x3c);
  if (buffer.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('not a PE file');
  const optionalHeader = peOffset + 4 + 20;
  const magic = buffer.readUInt16LE(optionalHeader);
  const entry = optionalHeader + (magic === 0x20b ? 112 : 96) + 4 * 8; // IMAGE_DIRECTORY_ENTRY_SECURITY
  const offset = buffer.readUInt32LE(entry);
  const size = buffer.readUInt32LE(entry + 4);
  if (offset === 0 || size === 0) return;
  if (offset + size < buffer.length - 8) throw new Error('the signature is not at the end of the file; not removing it');
  buffer.writeUInt32LE(0, entry);
  buffer.writeUInt32LE(0, entry + 4);
  fs.writeFileSync(file, buffer.subarray(0, offset));
}

/** Windows: framely-bridge.exe says it is Framely Bridge, with the Bridge's version and icon (installers/windows/stamp). */
function stampWindowsExecutable(exe) {
  stripSignature(exe);
  const tool = path.join(work, 'StampResources.exe');
  run(findCsc(), ['/nologo', '/codepage:65001', '/target:exe', '/platform:anycpu', '/optimize+', `/out:${tool}`, path.join(root, 'installers', 'windows', 'stamp', 'StampResources.cs')]);
  run(tool, [
    exe,
    drawIcon(),
    pkg.version,
    'CompanyName=Framely',
    'FileDescription=Framely Bridge',
    'ProductName=Framely Bridge',
    'InternalName=framely-bridge',
    'OriginalFilename=framely-bridge.exe',
    'LegalCopyright=Framely',
    `Comments=Built on Node.js ${process.versions.node} (MIT)`,
  ]);
  log('stamp', `${exe}: Framely Bridge ${fileVersion()}`);
}

/** The notification-area icon, with the Bridge's version in its version resource (the assembly attributes below). */
function buildTray() {
  const ico = drawIcon();
  const versionSource = path.join(work, 'TrayVersion.cs');
  fs.writeFileSync(
    versionSource,
    [
      '// Written by scripts/bridge/build.mjs from bridge/version.json.',
      `[assembly: System.Reflection.AssemblyVersion("${fileVersion()}")]`,
      `[assembly: System.Reflection.AssemblyFileVersion("${fileVersion()}")]`,
      `[assembly: System.Reflection.AssemblyInformationalVersion("${pkg.version}")]`,
      '[assembly: System.Reflection.AssemblyCopyright("Framely")]',
      '',
    ].join('\n'),
  );
  const tray = path.join(out, 'FramelyBridgeTray.exe');
  run(findCsc(), [...trayCompile(), `/win32icon:${ico}`, `/out:${tray}`, TRAY_SOURCE, versionSource]);
  log('tray', `${tray} (${Math.round(fs.statSync(tray).size / 1024)} KB, ${fileVersion()})`);
  return tray;
}

async function fetchText(url) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

/** The FFmpeg version the macOS build script builds (installers/macos/build-ffmpeg.sh), never tools.json's. */
function macFfmpegVersion() {
  const script = fs.readFileSync(path.join(root, 'installers', 'macos', 'build-ffmpeg.sh'), 'utf8');
  const version = /^FFMPEG_VERSION="([^"]+)"/m.exec(script)?.[1];
  if (!version) throw new Error('installers/macos/build-ffmpeg.sh names no FFMPEG_VERSION');
  return version;
}

async function stageTools() {
  const toolsDir = path.join(out, 'tools');
  const licensesDir = path.join(out, 'licenses');
  fs.rmSync(toolsDir, { recursive: true, force: true });
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.mkdirSync(licensesDir, { recursive: true });
  const staged = { 'yt-dlp': [], ffmpeg: [], whisper: [], vst: [] };

  const ytDlp = tools['yt-dlp'].artifacts[target];
  if (!ytDlp) throw new Error(`no yt-dlp artifact pinned for ${target}`);
  const ytDlpFile = await download(ytDlp.url, ytDlp.sha256, ytDlp.bytes);
  const ytDlpDest = path.join(toolsDir, ytDlp.file);
  fs.copyFileSync(ytDlpFile, ytDlpDest);
  fs.chmodSync(ytDlpDest, 0o755);
  staged['yt-dlp'].push(ytDlpDest);
  fs.writeFileSync(path.join(licensesDir, 'yt-dlp-LICENSE.txt'), await fetchText(`https://raw.githubusercontent.com/yt-dlp/yt-dlp/${tools['yt-dlp'].version}/LICENSE`));
  // What else is inside yt-dlp's standalone build, Python and its libraries, each with its licence.
  fs.writeFileSync(path.join(licensesDir, 'yt-dlp-THIRD-PARTY.txt'), await fetchText(tools['yt-dlp'].thirdPartyLicences));

  const ffmpeg = tools.ffmpeg.artifacts[target];
  if (!ffmpeg) throw new Error(`no FFmpeg artifact pinned for ${target}`);
  if (ffmpeg.build) {
    // macOS: built from source by the release workflow (installers/macos/build-ffmpeg.sh) into dist/bridge/ffmpeg-<target>/.
    const built = path.join(root, 'dist', 'bridge', `ffmpeg-${target}`);
    for (const name of ['ffmpeg']) {
      const from = path.join(built, name);
      if (!fs.existsSync(from)) throw new Error(`${from} is missing: run ${ffmpeg.build} first`);
      const to = path.join(toolsDir, name);
      fs.copyFileSync(from, to);
      fs.chmodSync(to, 0o755);
      staged.ffmpeg.push(to);
    }
    fs.copyFileSync(path.join(built, 'LICENSE.txt'), path.join(licensesDir, 'FFmpeg-LICENSE.txt'));
  } else {
    // Framely's copy first (BtbN prunes old builds), then BtbN itself.
    const mirror = tools.ffmpeg.mirror;
    const copy = mirror ? `https://github.com/${mirror.repo}/releases/download/${mirror.tag}/${path.posix.basename(new URL(ffmpeg.url).pathname)}` : null;
    const archive = await download(copy ? [copy, ffmpeg.url] : ffmpeg.url, ffmpeg.sha256, ffmpeg.bytes);
    const extracted = path.join(work, 'ffmpeg');
    extract(archive, ffmpeg.archive, extracted);
    for (const [member, dest] of Object.entries(ffmpeg.members)) {
      const from = findMember(extracted, member);
      const to = path.join(out, ...dest.split('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      if (dest.startsWith('tools/')) {
        fs.chmodSync(to, 0o755);
        staged.ffmpeg.push(to);
      }
    }
    // LGPLv3 is a set of permissions on top of GPLv3, and refers to it: the build's licence goes with its text.
    fs.writeFileSync(path.join(licensesDir, 'FFmpeg-GPLv3.txt'), await fetchText(tools.ffmpeg.gplText));
  }
  await stageWhisper(toolsDir, licensesDir, staged);
  if (target === 'windows-x64') await stageVstHost(toolsDir, licensesDir, staged);
  fs.writeFileSync(path.join(licensesDir, 'NODE-LICENSE.txt'), await fetchText(`https://raw.githubusercontent.com/nodejs/node/v${process.versions.node}/LICENSE`));
  fs.writeFileSync(
    path.join(licensesDir, 'THIRD-PARTY.txt'),
    [
      `Framely Bridge ${pkg.version} - Apache-2.0 - https://github.com/${CONTRACT.BRIDGE_RELEASE_REPO} (its source, with LICENSE and NOTICE)`,
      '',
      'Framely Bridge includes the following third-party software: official builds, unchanged except for Framely’s code signature where the installer is signed (on macOS, FFmpeg and whisper.cpp are built by Framely from the official source, as noted below).',
      '',
      `yt-dlp ${tools['yt-dlp'].version} - ${tools['yt-dlp'].licence} - ${tools['yt-dlp'].source}`,
      `  ${tools['yt-dlp'].notice}`,
      '',
      ...(ffmpeg.build
        ? [`FFmpeg ${macFfmpegVersion()} (ffmpeg) - LGPL-2.1-or-later - https://ffmpeg.org/releases/ffmpeg-${macFfmpegVersion()}.tar.xz`, `  Built by Framely from the official source tarball with an LGPL configuration (--disable-gpl --disable-nonfree --disable-version3): installers/macos/build-ffmpeg.sh in Framely Bridge's source. Its source is that tarball.`]
        : [`FFmpeg ${tools.ffmpeg.version} (ffmpeg) - ${tools.ffmpeg.licence} - ${tools.ffmpeg.source}`, `  ${tools.ffmpeg.notice}`, `  The libraries this build links statically, and where each comes from, are in BtbN's build scripts, mirrored with the source in ${tools.ffmpeg.mirror ? `https://github.com/${tools.ffmpeg.mirror.repo}/releases/tag/${tools.ffmpeg.mirror.tag}` : 'the release above'}.`]),
      '',
      `whisper.cpp ${tools.whisper.version} (whisper-cli) - ${tools.whisper.licence} - ${tools.whisper.source}`,
      `  ${tools.whisper.notice}`,
      '',
      ...(staged.vst.length ? [`VST 3 SDK ${tools.vst3sdk.version} (compiled into framely-vst-host, Framely's own program that opens VST 3 plugins) - ${tools.vst3sdk.licence} - https://github.com/steinbergmedia/vst3sdk`, '  Copyright (c) Steinberg Media Technologies GmbH. VST is a registered trademark of Steinberg Media Technologies GmbH. Its licence text: VST3-SDK-LICENSE.txt.', ''] : []),
      'Sound engines (experimental; downloaded only when the person adds one, never included): audio.cpp - Apache-2.0 - https://github.com/0xShug0/audio.cpp; ACE-Step 1.5 - MIT - https://github.com/ace-step/ACE-Step-1.5; sa3.cpp - MIT - https://github.com/betweentwomidnights/sa3.cpp. Stable Audio Open Small is under the Stability AI Community License, accepted by the person with Stability AI and fetched by them.',
      '',
      'A bigger model for Framely AI (downloaded only when the person adds it, never included): Qwen3 8B - Apache-2.0 - https://huggingface.co/Qwen/Qwen3-8B-GGUF; run by llama.cpp and ggml b13865 - MIT, Copyright (c) The ggml authors - https://github.com/ggml-org/llama.cpp (the official build, with the LLVM OpenMP library - Apache-2.0 with LLVM Exceptions).',
      '',
      `Speech models (downloaded only when the person adds speech-to-text, never included): OpenAI Whisper - MIT - https://github.com/openai/whisper`,
      '',
      `Node.js ${process.versions.node} - MIT - https://nodejs.org (compiled into the Bridge executable, with Framely's code in it, its icon and version resource replaced, and its signature removed or replaced by Framely's)`,
      '',
      `npm packages compiled into the Bridge executable (${npmPackages.length}): ${npmPackages.map((entry) => `${entry.name} ${entry.version} (${entry.licence})`).join(', ')}. Their licence texts: NPM-PACKAGES.txt.`,
      '',
      'Licence texts: yt-dlp-LICENSE.txt, yt-dlp-THIRD-PARTY.txt, FFmpeg-LICENSE.txt, FFmpeg-GPLv3.txt (not on macOS), whisper.cpp-LICENSE.txt, NODE-LICENSE.txt, NPM-PACKAGES.txt in this folder.',
      '',
      `Written offer: for at least three years from the date this version of Framely Bridge was distributed, Framely will give anyone who asks the complete corresponding source code of the software in it that is under the GNU GPL or LGPL (FFmpeg, and the GPL parts of yt-dlp's build), and the scripts used to build it, for no more than the cost of providing it. Ask at ${CONTRACT.SOURCE_REQUEST_ADDRESS}. The same source is published beside each release, at the addresses above.`,
      '',
    ].join('\n'),
  );
  log('tools', `yt-dlp ${tools['yt-dlp'].version}, FFmpeg ${tools.ffmpeg.version}, whisper.cpp ${tools.whisper.version}, licences in licenses/`);
  return staged;
}

/**
 * Framely's own VST 3 host, compiled here from native/vst-host into tools/vst/. It is part of the Bridge's own component
 * in the install manifest, not one of its own: a Bridge that is already installed reads the release's list of components
 * and would not know a new one. A build machine without a C++ compiler can leave it out with --skip-vst (never a release).
 */
async function stageVstHost(toolsDir, licensesDir, staged) {
  if (flag('--skip-vst')) {
    log('tools', 'left out: the VST 3 host (--skip-vst)');
    return;
  }
  const built = await buildVstHost({ out: path.join(work, 'vst-host'), work: path.join(work, 'vst3'), arch: 'x64', log: (line) => log('vst', line) });
  const to = path.join(toolsDir, 'vst', path.basename(built.host));
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(built.host, to);
  fs.copyFileSync(built.licence, path.join(licensesDir, 'VST3-SDK-LICENSE.txt'));
  staged.vst.push(to);
  log('tools', `VST 3 host (SDK ${tools.vst3sdk.version}): ${Math.round(fs.statSync(to).size / 1024)} kB in tools/vst/`);
}

/**
 * whisper.cpp's whisper-cli and the libraries beside it, into tools/whisper/: the official archive's single folder
 * copied whole (its CPU backends are loaded at run time from beside the program), or - macOS - the release workflow's
 * own build from the same commit (installers/macos/build-whisper.sh, into dist/bridge/whisper-<target>/).
 */
async function stageWhisper(toolsDir, licensesDir, staged) {
  const whisper = tools.whisper.artifacts[target];
  if (!whisper) throw new Error(`no whisper.cpp artifact pinned for ${target}`);
  const into = path.join(toolsDir, 'whisper');
  fs.mkdirSync(into, { recursive: true });
  let from;
  if (whisper.build) {
    from = path.join(root, 'dist', 'bridge', `whisper-${target}`);
    if (!fs.existsSync(path.join(from, 'whisper-cli'))) throw new Error(`${from}/whisper-cli is missing: run ${whisper.build} first`);
  } else {
    const archive = await download(whisper.url, whisper.sha256, whisper.bytes);
    const extracted = path.join(work, 'whisper');
    extract(archive, whisper.archive, extracted);
    const entries = fs.readdirSync(extracted);
    from = entries.length === 1 && fs.statSync(path.join(extracted, entries[0])).isDirectory() ? path.join(extracted, entries[0]) : extracted;
  }
  const program = whisper.program ?? 'whisper-cli';
  if (!fs.existsSync(path.join(from, program))) throw new Error(`${program} not found in the whisper.cpp build`);
  for (const name of fs.readdirSync(from)) {
    const file = path.join(from, name);
    if (!fs.statSync(file).isFile()) continue;
    // The program and its libraries; the other example programs and SDL are not needed.
    const keep = name === program || /\.(dll|so(\.\d+)*|dylib)$/i.test(name) || /^lib.*\.so/.test(name);
    if (!keep || /^SDL2/i.test(name)) continue;
    const to = path.join(into, name);
    fs.copyFileSync(file, to);
    fs.chmodSync(to, 0o755);
    staged.whisper.push(to);
  }
  const licence = path.join(from, 'LICENSE');
  if (fs.existsSync(licence)) fs.copyFileSync(licence, path.join(licensesDir, 'whisper.cpp-LICENSE.txt'));
  else fs.writeFileSync(path.join(licensesDir, 'whisper.cpp-LICENSE.txt'), await fetchText(`https://raw.githubusercontent.com/ggml-org/whisper.cpp/${tools.whisper.commit}/LICENSE`));
  log('tools', `whisper.cpp ${tools.whisper.version}: ${staged.whisper.length} files in tools/whisper/`);
}

/** The version a tool reports when actually run - on a matching host; the pinned one otherwise. */
function toolVersion(name, file, flagName, pinned) {
  if (target !== HOST_TARGET) return pinned;
  try {
    const line = runCapture(file, [flagName]).split(/\r?\n/)[0] ?? '';
    const match = /version\s+(\S+)/i.exec(line);
    return name === 'ffmpeg' ? (match?.[1] ?? line) : line;
  } catch (error) {
    throw new Error(`${file} does not run on this host: ${error.message}`);
  }
}

function fileEntry(file) {
  return { path: path.relative(out, file).split(path.sep).join('/'), sha256: sha256(file), bytes: fs.statSync(file).size };
}

function writeManifest(exe, tray, staged) {
  const licensesDir = path.join(out, 'licenses');
  const licenceFiles = fs.existsSync(licensesDir) ? fs.readdirSync(licensesDir).map((name) => path.join(licensesDir, name)) : [];
  const components = [
    { id: 'bridge', version: pkg.version, files: [fileEntry(exe), ...(tray ? [fileEntry(tray)] : []), ...licenceFiles.filter((f) => /(^|[\\/])(THIRD-PARTY|VST3-SDK-LICENSE)\.txt$/.test(f)).map(fileEntry), ...(staged?.vst ?? []).map(fileEntry)], source: `https://github.com/${CONTRACT.BRIDGE_RELEASE_REPO}/tree/${gitSha()}` },
    { id: 'node', version: process.versions.node, files: licenceFiles.filter((f) => f.endsWith('NODE-LICENSE.txt')).map(fileEntry), source: `https://github.com/nodejs/node/releases/tag/v${process.versions.node}`, licence: 'MIT' },
  ];
  if (staged) {
    const ytDlpFile = staged['yt-dlp'][0];
    const ffmpegFile = staged.ffmpeg.find((f) => /ffmpeg(\.exe)?$/.test(f));
    components.push({
      id: 'yt-dlp',
      version: toolVersion('yt-dlp', ytDlpFile, '--version', tools['yt-dlp'].version),
      files: [...staged['yt-dlp'].map(fileEntry), ...licenceFiles.filter((f) => f.includes('yt-dlp')).map(fileEntry)],
      source: tools['yt-dlp'].source,
      licence: tools['yt-dlp'].licence,
    });
    components.push({
      id: 'ffmpeg',
      version: toolVersion('ffmpeg', ffmpegFile, '-version', tools.ffmpeg.version),
      files: [...staged.ffmpeg.map(fileEntry), ...licenceFiles.filter((f) => f.includes('FFmpeg')).map(fileEntry)],
      source: tools.ffmpeg.source,
      licence: tools.ffmpeg.licence,
    });
    if (staged.whisper.length) {
      components.push({
        id: 'whisper',
        version: tools.whisper.version,
        files: [...staged.whisper.map(fileEntry), ...licenceFiles.filter((f) => f.includes('whisper')).map(fileEntry)],
        source: tools.whisper.source,
        licence: tools.whisper.licence,
      });
    }
  }
  const manifest = { schema: 1, name: 'Framely Bridge', version: pkg.version, target, build: gitSha(), builtAt: new Date().toISOString(), node: process.versions.node, components };
  fs.writeFileSync(path.join(out, 'install-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const total = components.flatMap((c) => c.files).reduce((sum, f) => sum + f.bytes, 0);
  log('manifest', `${components.map((c) => `${c.id} ${c.version}`).join(', ')}; ${Math.round(total / (1024 * 1024))} MB installed`);
  return manifest;
}

function check(exe) {
  const version = runCapture(exe, ['--version']);
  log('check', version);
  const verify = spawnSync(exe, ['--verify'], { encoding: 'utf8', env: { ...process.env, FRAMELY_BRIDGE_HOME: out } });
  process.stdout.write(verify.stdout);
  if (verify.status !== 0) throw new Error('the built Bridge does not verify its own installation');
}

const main = await bundle();
const exe = buildExecutable(main);
const tray = os_ === 'windows' ? buildTray() : null;
const staged = flag('--skip-tools') ? null : await stageTools();
// Signed before hashing: the manifest must describe the files as they will be installed.
if (os_ === 'windows' && process.env.FRAMELY_WIN_SIGN_CMD) signWindowsPrograms(programsToSign(exe, tray, staged), process.env.FRAMELY_WIN_SIGN_CMD, log);
writeManifest(exe, tray, staged);
if (flag('--check')) check(exe);
log('done', out);
