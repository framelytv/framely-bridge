/**
 * Framely Bridge's workspace folders: folders the person
 * approved, on this computer, that the web app may read and - within narrow places - write, by a workspace id. For
 * browsers that cannot be given a folder themselves (Firefox, Safari).
 *
 * The model is the same as everything else on the Bridge: nothing general crosses the API.
 *
 *   approval   a folder becomes reachable only when the person chooses it in this computer's own folder dialog,
 *              opened by the Bridge (`pickWorkspace`). It is kept in workspaces.json, in the Bridge's data folder, as
 *              an opaque id (bw_ + 32 hex digits) and its real path. The page only ever sees the id and the folder's
 *              name - never a path.
 *   paths      every path a request names is relative to the folder and checked by the same rules as everywhere
 *              (shared/storage/paths.ts workspacePath: no "..", no absolute path, no drive, no scheme), then resolved
 *              and compared, as real paths, with the folder's: a symbolic link or junction that leads outside is
 *              refused, for reading and writing alike.
 *   writes     only where Framely keeps its own files: the manifest at the root (*.framelyws), .framely/, Exports/
 *              and Media/. The person's own files are never written or removed. A file in Exports/ or Media/ is
 *              never replaced (Framely picks a free name); the manifest and .framely/ are replaced whole, through a
 *              temporary file in the same folder, flushed and renamed into place. Removal: in .framely/ only.
 *   media      a video element cannot send the Bridge's header, so playing a file uses a short-lived token the page
 *              asked for (with the header): /media?t= checks it, and it opens only that workspace.
 *   revoking   "forget" from the page, or the Windows tray's Workspace folders menu (it edits workspaces.json; the
 *              Bridge reads the file again whenever it changes).
 */

import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { FOLDER_EXTENSION, workspacePath } from '../../shared/storage/paths.js';
import { AppError } from '../lib/errors.js';
import { pickDirectory } from './fsutil.js';

export interface ApprovedWorkspace {
  id: string;
  /** The folder's real path. Never sent to a page. */
  root: string;
  name: string;
  approvedAt: string;
}

export const WORKSPACE_ID = /^bw_[0-9a-f]{32}$/;
const TOKEN = /^[0-9a-f]{48}$/;
const TOKEN_MS = 12 * 60 * 60 * 1000;
/** The most one write may carry: a long 4K export fits; the free space is checked too. */
export const MAX_WRITE_BYTES = 256 * 1024 ** 3;
/** A listing is capped: a folder of tens of thousands of files is listed a folder at a time anyway. */
const MAX_LISTING = 20_000;

/**
 * The Bridge's own settings folder, where the approvals are kept beside its other settings (server/bridge/main.ts sets
 * FRAMELY_DATA_DIR to it; the Windows tray knows it as dataDir). FRAMELY_BRIDGE_DATA_DIR overrides, for tests.
 */
export function bridgeDataDir(): string {
  const explicit = (process.env.FRAMELY_BRIDGE_DATA_DIR ?? '').trim() || (process.env.FRAMELY_RUNTIME === 'bridge' ? (process.env.FRAMELY_DATA_DIR ?? '').trim() : '');
  if (explicit) return path.resolve(explicit);
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Framely Bridge');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Framely Bridge');
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'framely-bridge');
}

const registryFile = (): string => path.join(bridgeDataDir(), 'workspaces.json');

let cached: { mtime: number; list: ApprovedWorkspace[] } | null = null;

/** The approved folders, read again whenever the file changed (the tray may have removed one). */
export async function approvedWorkspaces(): Promise<ApprovedWorkspace[]> {
  let stat: { mtimeMs: number } | null = null;
  try {
    stat = await fs.stat(registryFile());
  } catch {
    cached = null;
    return [];
  }
  if (cached && cached.mtime === stat.mtimeMs) return cached.list;
  try {
    const raw = JSON.parse(await fs.readFile(registryFile(), 'utf8')) as { workspaces?: unknown };
    const list = (Array.isArray(raw.workspaces) ? raw.workspaces : []).filter((item): item is ApprovedWorkspace => {
      const value = item as Partial<ApprovedWorkspace>;
      return typeof value.id === 'string' && WORKSPACE_ID.test(value.id) && typeof value.root === 'string' && path.isAbsolute(value.root) && typeof value.name === 'string';
    });
    cached = { mtime: stat.mtimeMs, list };
    return list;
  } catch {
    return [];
  }
}

async function saveRegistry(list: ApprovedWorkspace[]): Promise<void> {
  await fs.mkdir(bridgeDataDir(), { recursive: true });
  const target = registryFile();
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(temp, JSON.stringify({ version: 1, workspaces: list }, null, 2), 'utf8');
  await fs.rename(temp, target);
  cached = null;
}

/** What a page may know of a workspace: its id and its folder's name. */
export const publicWorkspace = (workspace: ApprovedWorkspace): { id: string; name: string } => ({ id: workspace.id, name: workspace.name });

/** Approves a folder the person chose (in this computer's dialog, or a test's own temporary folder). */
export async function approveFolder(chosen: string): Promise<ApprovedWorkspace> {
  const root = await fs.realpath(chosen);
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) throw new AppError('That is not a folder.', { code: 'invalid-request', status: 400 });
  const list = await approvedWorkspaces();
  const known = list.find((item) => samePath(item.root, root));
  if (known) return known;
  const workspace: ApprovedWorkspace = { id: `bw_${randomBytes(16).toString('hex')}`, root, name: path.basename(root) || root, approvedAt: new Date().toISOString() };
  await saveRegistry([...list, workspace]);
  return workspace;
}

/**
 * Opens this computer's folder dialog for the person to choose a workspace folder. With `create`, a folder chosen that
 * already has things in it gets a new folder of that name inside it (made safe), and that one is approved.
 */
export async function pickWorkspace(options: { create: string | null; dialog?: (start: string | null) => Promise<string | null> } = { create: null }): Promise<ApprovedWorkspace | null> {
  // Under test, a development Bridge answers the dialog with a folder prepared for it (never a packaged Bridge, which
  // runs as production).
  const testFolder = process.env.FRAMELY_ENV === 'development' ? (process.env.FRAMELY_BRIDGE_TEST_FOLDER ?? '').trim() : '';
  // A test can point the next answer elsewhere (a copy on another drive): `<test folder>.next` holds it, read once.
  const testAnswer = async (): Promise<string> => {
    const next = `${testFolder}.next`;
    const other = (await fs.readFile(next, 'utf8').catch(() => '')).trim();
    if (other) await fs.rm(next, { force: true });
    return other || testFolder;
  };
  const dialog = options.dialog ?? (testFolder ? testAnswer : (start: string | null) => pickDirectory(start, 'Choose a folder for your Framely workspace'));
  const chosen = await dialog(null);
  if (!chosen) return null;
  let target = chosen;
  if (options.create !== null) {
    const entries = await fs.readdir(chosen).catch(() => [] as string[]);
    if (entries.length > 0) {
      const { safeFileName } = await import('../../shared/storage/paths.js');
      target = path.join(chosen, safeFileName(options.create, 'Framely workspace'));
      await fs.mkdir(target, { recursive: true });
    }
  }
  return approveFolder(target);
}

/** Forgets an approved folder: the page can no longer reach it. The folder and its files are untouched. */
export async function forgetWorkspace(id: string): Promise<boolean> {
  const list = await approvedWorkspaces();
  if (!list.some((item) => item.id === id)) return false;
  await saveRegistry(list.filter((item) => item.id !== id));
  for (const [token, grant] of tokens) if (grant.workspaceId === id) tokens.delete(token);
  return true;
}

export async function workspaceById(id: unknown): Promise<ApprovedWorkspace> {
  if (typeof id !== 'string' || !WORKSPACE_ID.test(id)) throw new AppError('That is not a workspace this Bridge knows.', { code: 'unknown-workspace', status: 404 });
  const found = (await approvedWorkspaces()).find((item) => item.id === id);
  if (!found) throw new AppError('That workspace is not approved on this computer (any more). Choose its folder again.', { code: 'unknown-workspace', status: 404 });
  try {
    await fs.access(found.root);
  } catch {
    throw new AppError('The workspace folder is not where it was. If you moved it, choose it again.', { code: 'workspace-missing', status: 410 });
  }
  return found;
}

const samePath = (a: string, b: string): boolean => (process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b);

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative) && !relative.split(path.sep).includes('..'));
}

/** A request's path, checked, as a real path inside the workspace - or a refusal. `existing`: it must exist. */
export async function resolveInside(workspace: ApprovedWorkspace, requested: unknown, options: { existing: boolean }): Promise<{ relative: string; full: string }> {
  const relative = requested === '' ? '' : workspacePath(requested);
  if (relative === null) throw new AppError('That place is outside the workspace folder, so the Bridge will not open it.', { code: 'path-refused', status: 400 });
  const full = relative ? path.join(workspace.root, ...relative.split('/')) : workspace.root;
  if (!inside(workspace.root, full)) throw new AppError('That place is outside the workspace folder.', { code: 'path-refused', status: 400 });
  // Real paths: a link that leads out of the folder is refused, whatever it is called.
  let real: string;
  try {
    real = await fs.realpath(full);
  } catch {
    if (options.existing) throw new AppError('That file is not in the workspace folder.', { code: 'not-found', status: 404 });
    // Not there yet (a write): its nearest existing folder must be inside.
    let parent = path.dirname(full);
    for (;;) {
      try {
        real = path.join(await fs.realpath(parent), path.relative(parent, full));
        break;
      } catch {
        const next = path.dirname(parent);
        if (next === parent) throw new AppError('That place is outside the workspace folder.', { code: 'path-refused', status: 400 });
        parent = next;
      }
    }
  }
  if (!inside(workspace.root, real)) throw new AppError('That place leads outside the workspace folder (through a link), so the Bridge will not open it.', { code: 'path-refused', status: 400 });
  return { relative, full: real };
}

/** Where a page may write: the manifest at the root, and Framely's own places. */
export function writable(relative: string): { allowed: boolean; replace: boolean } {
  if (!relative.includes('/') && relative.toLowerCase().endsWith(FOLDER_EXTENSION)) return { allowed: true, replace: true };
  if (relative.startsWith('.framely/')) return { allowed: true, replace: true };
  if (relative.startsWith('Exports/') || relative.startsWith('Media/')) return { allowed: true, replace: false };
  return { allowed: false, replace: false };
}

export interface ListedEntry {
  path: string;
  kind: 'file' | 'directory';
  size?: number;
  modified?: number;
}

/** The entries directly inside a folder of the workspace (never following a link out of it). */
export async function listFolder(workspace: ApprovedWorkspace, dir: unknown): Promise<ListedEntry[]> {
  const { relative, full } = await resolveInside(workspace, dir ?? '', { existing: true });
  const entries = await fs.readdir(full, { withFileTypes: true }).catch(() => {
    throw new AppError('That folder is not in the workspace.', { code: 'not-found', status: 404 });
  });
  const out: ListedEntry[] = [];
  for (const entry of entries.slice(0, MAX_LISTING)) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (!workspacePath(child)) continue;
    // A link is listed only if it stays inside (checked as a real path); otherwise it is left out.
    if (entry.isSymbolicLink()) {
      const target = await resolveInside(workspace, child, { existing: true }).catch(() => null);
      if (!target) continue;
    }
    const stat = await fs.stat(path.join(full, entry.name)).catch(() => null);
    if (!stat) continue;
    if (stat.isDirectory()) out.push({ path: child, kind: 'directory' });
    else if (stat.isFile()) out.push({ path: child, kind: 'file', size: stat.size, modified: Math.round(stat.mtimeMs) });
  }
  return out;
}

export async function statFile(workspace: ApprovedWorkspace, requested: unknown): Promise<{ size: number; modified: number } | null> {
  const target = await resolveInside(workspace, requested, { existing: true }).catch((error: unknown) => {
    if ((error as AppError).code === 'not-found') return null;
    throw error;
  });
  if (!target) return null;
  const stat = await fs.stat(target.full).catch(() => null);
  return stat?.isFile() ? { size: stat.size, modified: Math.round(stat.mtimeMs) } : null;
}

/** A file to send, with a byte range when one was asked for (a single "bytes=a-b"). */
export async function readFile(workspace: ApprovedWorkspace, requested: unknown, range: string | undefined): Promise<{ stream: Readable; size: number; start: number; end: number; partial: boolean; modified: number }> {
  const { full } = await resolveInside(workspace, requested, { existing: true });
  const stat = await fs.stat(full);
  if (!stat.isFile()) throw new AppError('That is not a file.', { code: 'not-found', status: 404 });
  let start = 0;
  let end = stat.size - 1;
  let partial = false;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match || (!match[1] && !match[2])) throw new AppError('That range is not one the Bridge serves.', { code: 'bad-range', status: 416 });
    if (match[1]) {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    } else {
      start = Math.max(0, stat.size - Number(match[2]));
    }
    if (start > end || start >= stat.size) throw new AppError('That range is outside the file.', { code: 'bad-range', status: 416 });
    partial = true;
  }
  const stream = stat.size === 0 ? createReadStream(full) : createReadStream(full, { start, end });
  return { stream, size: stat.size, start, end, partial, modified: Math.round(stat.mtimeMs) };
}

/** Writes a file from the request body: in Framely's own places only, whole, through a temporary file. */
export async function writeFile(workspace: ApprovedWorkspace, requested: unknown, body: Readable, declared: number | null): Promise<{ size: number; modified: number }> {
  const relative = workspacePath(requested);
  if (!relative) throw new AppError('That place is outside the workspace folder.', { code: 'path-refused', status: 400 });
  const rule = writable(relative);
  if (!rule.allowed) throw new AppError('Framely writes only its manifest, its own .framely folder, Exports and Media in a workspace; your files are not changed.', { code: 'write-refused', status: 403 });
  if (declared !== null && declared > MAX_WRITE_BYTES) throw new AppError('That file is larger than the Bridge writes in one go.', { code: 'too-large', status: 413 });
  const { full } = await resolveInside(workspace, relative, { existing: false });
  const existing = await fs.lstat(full).catch(() => null);
  if (existing?.isSymbolicLink()) throw new AppError('That file is a link, which the Bridge will not write through.', { code: 'path-refused', status: 400 });
  if (existing && !rule.replace) throw new AppError('A file with that name is already there; Framely never replaces it.', { code: 'exists', status: 409 });
  if (existing?.isDirectory()) throw new AppError('A folder with that name is already there.', { code: 'exists', status: 409 });
  await fs.mkdir(path.dirname(full), { recursive: true });
  // The folder made is still inside (a link made meanwhile would not be).
  await resolveInside(workspace, relative, { existing: false });
  if (declared !== null) {
    const room = await fs.statfs(path.dirname(full)).then((info) => Number(info.bavail) * Number(info.bsize)).catch(() => null);
    if (room !== null && room < declared + 16 * 1024 * 1024) throw new AppError('There is not enough space on that disk for this file. Nothing was changed.', { code: 'disk-full', status: 507 });
  }
  const temp = path.join(path.dirname(full), `.${path.basename(full)}.${randomBytes(6).toString('hex')}.framely-part`);
  let written = 0;
  try {
    const out = createWriteStream(temp, { flags: 'wx' });
    body.on('data', (chunk: Buffer) => {
      written += chunk.length;
      if (written > MAX_WRITE_BYTES) body.destroy(new AppError('That file is larger than the Bridge writes in one go.', { code: 'too-large', status: 413 }));
    });
    await pipeline(body, out);
    if (declared !== null && written !== declared) throw new AppError('The file did not arrive whole. Nothing was changed.', { code: 'incomplete', status: 400 });
    const handle = await fs.open(temp, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!rule.replace && (await fs.lstat(full).catch(() => null))) throw new AppError('A file with that name appeared meanwhile; Framely never replaces it.', { code: 'exists', status: 409 });
    await fs.rename(temp, full);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new AppError('There is not enough space on that disk for this file. Nothing was changed.', { code: 'disk-full', status: 507 });
    throw new AppError('The Bridge could not write that file.', { code: 'write-failed', status: 500 });
  }
  const stat = await fs.stat(full);
  return { size: stat.size, modified: Math.round(stat.mtimeMs) };
}

/** Removes a file Framely made in its own folder (.framely/ only); one that is not there is not an error. */
export async function removeFile(workspace: ApprovedWorkspace, requested: unknown): Promise<void> {
  const relative = workspacePath(requested);
  if (!relative || !relative.startsWith('.framely/')) throw new AppError('Framely removes only its own files (in .framely) from a workspace.', { code: 'write-refused', status: 403 });
  const target = await resolveInside(workspace, relative, { existing: true }).catch(() => null);
  if (!target) return;
  const stat = await fs.lstat(target.full).catch(() => null);
  if (stat?.isFile()) await fs.rm(target.full, { force: true });
}

/* ---------- Media tokens ---------- */

const tokens = new Map<string, { workspaceId: string; expires: number }>();

/** A token that lets a video element play files of one workspace, for twelve hours. */
export function mediaToken(workspaceId: string): string {
  for (const [token, grant] of tokens) if (grant.expires < Date.now()) tokens.delete(token);
  const token = randomBytes(24).toString('hex');
  tokens.set(token, { workspaceId, expires: Date.now() + TOKEN_MS });
  return token;
}

export function tokenAllows(token: unknown, workspaceId: string): boolean {
  if (typeof token !== 'string' || !TOKEN.test(token)) return false;
  const grant = tokens.get(token);
  return Boolean(grant && grant.workspaceId === workspaceId && grant.expires > Date.now());
}

export const _forTests = {
  reset: (): void => {
    cached = null;
    tokens.clear();
  },
};
