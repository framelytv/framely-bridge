// Windows code signing for the Bridge's own programs, in the one order that keeps the install verifiable:
//
//   build (stamp the executable) → SIGN the programs → hash them into install-manifest.json → package
//
// Authenticode appends a certificate to each file, changing its size and SHA-256. Signed after the manifest was
// written (as Inno Setup's per-file sign flags did), every program would fail the Bridge's own --verify, and every
// signed install would call itself damaged. So build.mjs signs here, before writeManifest, and Inno Setup signs only
// what it makes itself: the installer and the uninstaller - files the manifest does not list.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** A signtool command line for one file: Inno Setup's convention, where `$f` stands for the quoted file name. */
export function signCommand(template, file) {
  if (!template.includes('$f')) throw new Error('FRAMELY_WIN_SIGN_CMD must say where the file goes, with $f (as Inno Setup does)');
  return template.split('$f').join(`"${file}"`);
}

/** The programs a Windows install carries, each to be signed: the Bridge, its tray icon and the bundled tools. */
export function programsToSign(exe, tray, staged) {
  const tools = staged ? [...staged['yt-dlp'], ...staged.ffmpeg, ...(staged.whisper ?? []), ...(staged.vst ?? [])] : [];
  return [exe, ...(tray ? [tray] : []), ...tools].filter((file) => /\.exe$/i.test(file));
}

/** Whether a file carries a valid Authenticode signature, asked of the file itself (as package.mjs does for the installer). */
function validlySigned(file) {
  const script = `(Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}').Status`;
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  return (result.stdout ?? '').trim() === 'Valid';
}

/** Signs each program with FRAMELY_WIN_SIGN_CMD, then checks it really is signed; a file that is not stops the build. */
export function signWindowsPrograms(files, template, log) {
  for (const file of files) {
    const result = spawnSync(signCommand(template, file), { shell: true, stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`signing ${path.basename(file)} failed (${result.status})`);
    if (!validlySigned(file)) throw new Error(`${path.basename(file)} is not validly signed after signing`);
    log('sign', path.basename(file));
  }
}

/** The manifest's files whose size or SHA-256 no longer match what is staged (anything changed after hashing). */
export function changedSinceManifest(manifest, dir) {
  const changed = [];
  for (const file of manifest.components.flatMap((component) => component.files)) {
    const full = path.join(dir, ...file.path.split('/'));
    if (!fs.existsSync(full)) {
      changed.push(`${file.path} (missing)`);
      continue;
    }
    const bytes = fs.readFileSync(full);
    if (bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) changed.push(file.path);
  }
  return changed;
}
