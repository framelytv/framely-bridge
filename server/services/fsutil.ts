/**
 * Filesystem helpers: output-directory validation, free-space checks, native
 * folder picking and revealing finished files in the OS file manager.
 *
 * Paths are always passed as separate process arguments, never interpolated
 * into a shell string.
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '../lib/errors.js';
import { run, spawnProcess } from '../lib/proc.js';

/** Creates the directory if needed and confirms it is writable. */
export async function ensureWritableDir(dir: string): Promise<string> {
  const resolved = path.resolve(dir);
  try {
    await fs.mkdir(resolved, { recursive: true });
  } catch (error) {
    throw new AppError(`The folder "${resolved}" could not be created.`, {
      code: 'invalid-output-dir',
      status: 400,
      details: error instanceof Error ? error.message : String(error),
    });
  }

  const probe = path.join(resolved, `.ytclipper-write-test-${process.pid}`);
  try {
    await fs.writeFile(probe, '');
    await fs.unlink(probe);
  } catch (error) {
    throw new AppError(`The folder "${resolved}" is not writable.`, {
      code: 'invalid-output-dir',
      status: 400,
      details: error instanceof Error ? error.message : String(error),
    });
  }
  return resolved;
}

/** Free bytes on the volume holding `dir`, or `null` when unavailable. */
export async function freeSpace(dir: string): Promise<number | null> {
  try {
    const stats = await fs.statfs(path.resolve(dir));
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

/**
 * Refuses to start a job when the destination is nearly full. `required` is a
 * rough estimate; the margin keeps the OS from being pushed to zero bytes.
 */
export async function assertSpaceAvailable(dir: string, required: number | null): Promise<void> {
  const free = await freeSpace(dir);
  if (free === null) return;
  const margin = 256 * 1024 * 1024;
  const needed = (required ?? 0) + margin;
  if (free < needed) {
    throw new AppError(
      `Not enough free space in "${dir}". About ${formatBytes(needed)} is needed and ${formatBytes(free)} is free.`,
      { code: 'disk-space', status: 507 },
    );
  }
}

export async function fileSize(filePath: string): Promise<number | null> {
  try {
    const stat = await fs.stat(filePath);
    return stat.size;
  } catch {
    return null;
  }
}

export function fileExistsSync(filePath: string): boolean {
  return fsSync.existsSync(filePath);
}

/**
 * Moves a file, falling back to copy+delete when the source and destination
 * are on different volumes (common: temp on C:, output on D:).
 */
export async function moveFile(from: string, to: string): Promise<void> {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') throw error;
    await fs.copyFile(from, to);
    await fs.unlink(from).catch(() => undefined);
  }
}

/** Deletes a directory tree, ignoring anything already gone. */
export async function removeDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/** Opens a file with the OS default application. */
export async function openPath(target: string): Promise<void> {
  await assertExists(target);
  if (process.platform === 'win32') {
    // `start` is a cmd builtin; the empty title argument keeps quoted paths working.
    await runDetached('cmd', ['/c', 'start', '', target]);
    return;
  }
  if (process.platform === 'darwin') {
    await runDetached('open', [target]);
    return;
  }
  await runDetached('xdg-open', [target]);
}

/** Opens the containing folder with the file selected where the OS supports it. */
export async function revealPath(target: string): Promise<void> {
  await assertExists(target);
  if (process.platform === 'win32') {
    await runDetached('explorer', [`/select,${target}`]);
    return;
  }
  if (process.platform === 'darwin') {
    await runDetached('open', ['-R', target]);
    return;
  }
  await runDetached('xdg-open', [path.dirname(target)]);
}

/**
 * Shows the OS folder picker. Returns `null` when the user cancels or no
 * picker is available, in which case the UI falls back to typing a path.
 */
export async function pickDirectory(startIn: string | null, prompt = 'Choose an output folder'): Promise<string | null> {
  const start = startIn && fsSync.existsSync(startIn) ? startIn : os.homedir();

  if (process.platform === 'win32') {
    // The start path travels via the environment, so nothing user-supplied is
    // ever concatenated into the PowerShell source.
    const script =
      'Add-Type -AssemblyName System.Windows.Forms | Out-Null;' +
      '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;' +
      '$dialog.Description = $env:YTC_PROMPT;' +
      '$dialog.SelectedPath = $env:YTC_START_DIR;' +
      '$dialog.ShowNewFolderButton = $true;' +
      'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }';
    const result = await run(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { timeoutMs: 300_000, env: { YTC_START_DIR: start, YTC_PROMPT: prompt } },
    );
    return firstLine(result.stdout);
  }

  if (process.platform === 'darwin') {
    const result = await run(
      'osascript',
      ['-e', 'on run argv', '-e', 'POSIX path of (choose folder with prompt (item 1 of argv))', '-e', 'end run', prompt],
      { timeoutMs: 300_000 },
    );
    return firstLine(result.stdout);
  }

  for (const [command, args] of [
    ['zenity', ['--file-selection', '--directory', '--filename', `${start}${path.sep}`]],
    ['kdialog', ['--getexistingdirectory', start]],
  ] as Array<[string, string[]]>) {
    try {
      const result = await run(command, args, { timeoutMs: 300_000 });
      if (result.code === 0) return firstLine(result.stdout);
    } catch {
      continue;
    }
  }
  return null;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '--';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

async function assertExists(target: string): Promise<void> {
  try {
    await fs.access(target);
  } catch {
    throw new AppError('That file is no longer on disk. It may have been moved or deleted.', {
      code: 'file-missing',
      status: 404,
    });
  }
}

/** Fire-and-forget launcher: the app must not wait for a file manager to close. */
async function runDetached(command: string, args: string[]): Promise<void> {
  const handle = spawnProcess(command, args, { timeoutMs: 15_000 });
  // `explorer` returns a non-zero exit code even on success, so the result is
  // awaited only to surface a genuine spawn failure.
  await handle.result.catch((error: unknown) => {
    throw new AppError('Could not hand this file to the operating system.', {
      code: 'open-failed',
      status: 500,
      details: error instanceof Error ? error.message : String(error),
    });
  });
}

function firstLine(text: string): string | null {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  return line && line.length > 0 ? line : null;
}
