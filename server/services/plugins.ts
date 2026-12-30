/**
 * VST 3 plugins in Framely Bridge (shared/plugins.ts): Windows, only when asked, and never inside Bridge itself.
 *
 * - **The program**: Framely's own `framely-vst-host` (native/vst-host), carried in `tools/vst/` and checked with the
 *   rest of the installation. One process for one piece of work. A development Bridge can name one with FRAMELY_VST_HOST
 *   (a program, or a JSON array: the program and any fixed arguments before Framely's own).
 * - **Which plugins**: files ending in .vst3 in the two folders Windows keeps them in, looked through when the person
 *   asks, each opened in its own process. The page never names a file: it has an id made from the plugin's class
 *   number, the same on every computer that has the plugin.
 * - **Leave**: a plugin is somebody's program, so none is used until the person has said yes to that one. The answer is
 *   kept here (known.json) and can be taken back.
 * - **When one goes wrong**: a crash or a silence ends its process and nothing else; the plugin is set aside, said so,
 *   and used again only when the person asks for it.
 * - **Sound**: a 32-bit stereo WAV in, one out, through files in Bridge's temporary workspace, removed afterwards.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  isPluginWav,
  isStateId,
  MAX_PLUGIN_SOUND_BYTES,
  MAX_PLUGIN_STATE_BYTES,
  MAX_PLUGIN_TAIL_SECONDS,
  PLUGIN_RATE,
  type PluginDescription,
  type PluginInfo,
  type PluginJob,
  type PluginJobOrder,
  type PluginParam,
  type PluginSetting,
  type PluginsStatus,
  type PluginWindow,
} from '../../shared/plugins.js';
import { AppError } from '../lib/errors.js';

/* ---------- Where things are ---------- */

/** What is known about this computer's plugins, in the Bridge's local data (FRAMELY_PLUGINS_DIR overrides, for tests). */
function pluginsDir(): string {
  const explicit = (process.env.FRAMELY_PLUGINS_DIR ?? '').trim();
  return explicit ? path.resolve(explicit) : path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Framely Bridge', 'plugins');
}

/** The folders VST 3 plugins are installed in on Windows. A development Bridge can be given others (FRAMELY_VST3_DIRS). */
function pluginFolders(): string[] {
  const given = process.env.FRAMELY_ENV === 'production' ? '' : (process.env.FRAMELY_VST3_DIRS ?? '').trim();
  if (given) return given.split(path.delimiter).filter(Boolean);
  return [
    path.join(process.env.CommonProgramFiles ?? 'C:\\Program Files\\Common Files', 'VST3'),
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Programs', 'Common', 'VST3')] : []),
  ];
}

/** The program and any fixed arguments before Framely's own, or null when this Bridge can't open plugins. */
export function vstHost(): string[] | null {
  const given = process.env.FRAMELY_ENV === 'production' ? '' : (process.env.FRAMELY_VST_HOST ?? '').trim();
  if (given) {
    const parsed = given.startsWith('[') ? (JSON.parse(given) as string[]) : [given];
    return existsSync(parsed[0]!) ? parsed : null;
  }
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  const tools = (process.env.FRAMELY_BRIDGE_TOOLS ?? '').trim();
  const program = tools ? path.join(tools, 'vst', 'framely-vst-host.exe') : '';
  return program && existsSync(program) ? [program] : null;
}

const whyNot = (): string => process.platform === 'win32' && process.arch === 'x64'
  ? 'This Framely Bridge does not open plugins. Update it to the latest version.'
  : 'Framely Bridge opens VST 3 plugins on Windows (x64) for now. This computer is not one of those.';

function host(): string[] {
  const program = vstHost();
  if (!program) throw new AppError(whyNot(), { code: 'not-available', status: 404 });
  return program;
}

/* ---------- What is known ---------- */

interface KnownClass { uid: string; name: string; vendor: string; version: string; kinds: string; instrument: boolean }
interface KnownFile { path: string; stamp: string; classes: KnownClass[] | null }
interface Known {
  lookedAt: number | null;
  files: KnownFile[];
  allowed: Record<string, number>;
  /** By plugin: why, and the file as it was then - a new version of a plugin is given another chance. */
  aside: Record<string, { why: string; stamp: string }>;
}

let known: Known | null = null;

async function load(): Promise<Known> {
  if (known) return known;
  const empty: Known = { lookedAt: null, files: [], allowed: {}, aside: {} };
  try {
    const raw = JSON.parse(await fs.readFile(path.join(pluginsDir(), 'known.json'), 'utf8')) as Partial<Known>;
    known = { lookedAt: typeof raw.lookedAt === 'number' ? raw.lookedAt : null, files: Array.isArray(raw.files) ? raw.files : [], allowed: raw.allowed ?? {}, aside: raw.aside ?? {} };
  } catch {
    known = empty;
  }
  return known;
}

let saving: Promise<void> = Promise.resolve();
function save(): Promise<void> {
  saving = saving.then(async () => {
    if (!known) return;
    const file = path.join(pluginsDir(), 'known.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(`${file}.part`, JSON.stringify(known, null, 1));
    await fs.rename(`${file}.part`, file);
  }).catch(() => undefined);
  return saving;
}

const idOf = (uid: string): string => `vst3-${uid.toLowerCase()}`;

interface Found { id: string; file: KnownFile; one: KnownClass }

async function findPlugin(id: string): Promise<Found> {
  for (const file of (await load()).files) for (const one of file.classes ?? []) if (idOf(one.uid) === id && !one.instrument) return { id, file, one };
  throw new AppError('That plugin is not on this computer, or Framely hasn’t looked for it yet.', { code: 'plugin-missing', status: 404 });
}

/** A plugin that may be used now: here, allowed, not set aside. */
async function usable(id: string): Promise<Found> {
  const found = await findPlugin(id);
  const all = await load();
  const aside = all.aside[id];
  if (aside && aside.stamp === found.file.stamp) throw new AppError(`${found.one.name} is set aside: ${aside.why}`, { code: 'plugin-aside', status: 409 });
  if (!all.allowed[id]) throw new AppError(`Allow ${found.one.name} first.`, { code: 'plugin-not-allowed', status: 403 });
  // Moved or replaced since it was looked at: what was agreed to is no longer what is there.
  if ((await stampOf(found.file.path)) !== found.file.stamp) throw new AppError(`${found.one.name} has changed on this computer. Look for plugins again.`, { code: 'plugin-changed', status: 409 });
  return found;
}

export async function pluginsStatus(): Promise<PluginsStatus> {
  if (!vstHost()) return { available: false, reason: whyNot(), lookedAt: null, looking: null, plugins: [], instruments: 0, wouldNotOpen: 0 };
  const all = await load();
  const plugins = new Map<string, PluginInfo>();
  let instruments = 0;
  for (const file of all.files) for (const one of file.classes ?? []) {
    const id = idOf(one.uid);
    if (one.instrument) instruments += 1;
    else if (!plugins.has(id)) {
      const aside = all.aside[id];
      const isAside = Boolean(aside && aside.stamp === file.stamp);
      plugins.set(id, { id, name: one.name, vendor: one.vendor, version: one.version, kinds: one.kinds, standing: isAside ? 'aside' : all.allowed[id] ? 'allowed' : 'new', why: isAside ? aside!.why : null });
    }
  }
  return {
    available: true,
    reason: null,
    lookedAt: all.lookedAt,
    looking: looking ? { ...looking } : null,
    plugins: [...plugins.values()].sort((a, b) => a.name.localeCompare(b.name)),
    instruments,
    wouldNotOpen: all.files.filter((file) => file.classes === null).length,
  };
}

/** Yes or no to one plugin. A yes also gives one that was set aside another chance. */
export async function allowPlugin(id: string, allowed: boolean): Promise<PluginsStatus> {
  await findPlugin(id);
  const all = await load();
  if (allowed) {
    all.allowed[id] = Date.now();
    delete all.aside[id];
  } else delete all.allowed[id];
  await save();
  return pluginsStatus();
}

async function setAside(found: Found, why: string): Promise<void> {
  (await load()).aside[found.id] = { why, stamp: found.file.stamp };
  await save();
}

/* ---------- One process for one piece of work ---------- */

interface Run {
  /** Answers with the last line, read as JSON. */
  done: Promise<unknown>;
  say: (line: string) => void;
  kill: () => void;
}

const CRASHED = 9;
class PluginFault extends AppError {}

/**
 * Starts the host on one job. `quietMs`: how long it may go without a word before it is taken to be stuck; `limitMs`:
 * the longest it may take however much it says.
 */
function start(args: string[], options: { quietMs: number; limitMs: number; onLine?: (line: string) => void; cwd?: string }): Run {
  // Its own small environment: a plugin is told nothing about Bridge.
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!/^(FRAMELY_(?!TEST_EFFECT)|NODE_)/i.test(name)) env[name] = value;
  const [program, ...fixed] = host();
  const child: ChildProcess = spawn(program!, [...fixed, ...args], { shell: false, windowsHide: false, stdio: ['pipe', 'pipe', 'pipe'], env, ...(options.cwd ? { cwd: options.cwd } : {}) });
  child.stdin?.on('error', () => undefined);
  let last = '';
  let rest = '';
  let err = '';
  let gaveUp = false;
  let killed = false;
  const kill = (): void => {
    killed = true;
    child.kill('SIGKILL');
  };
  const done = new Promise<unknown>((resolve, reject) => {
    const giveUp = (): void => {
      gaveUp = true;
      child.kill('SIGKILL');
    };
    let quiet = setTimeout(giveUp, options.quietMs);
    const limit = setTimeout(giveUp, options.limitMs);
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      clearTimeout(quiet);
      quiet = setTimeout(giveUp, options.quietMs);
      rest += chunk;
      if (rest.length > 4_000_000) return giveUp();
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        const text = line.trim();
        if (!text) continue;
        last = text;
        options.onLine?.(text);
      }
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { err = (err + chunk).slice(-2000); });
    const over = (): void => { clearTimeout(quiet); clearTimeout(limit); };
    child.on('error', () => { over(); reject(new AppError('Framely Bridge could not start its plugin program.', { code: 'host-failed', status: 500 })); });
    child.on('close', (code) => {
      over();
      if (killed) return reject(new AppError('Stopped.', { code: 'cancelled', status: 409 }));
      if (gaveUp) return reject(new PluginFault('it stopped answering.', { code: 'plugin-stuck', status: 500 }));
      if (code === CRASHED || code === null || code < 0 || code > 255) return reject(new PluginFault('it crashed.', { code: 'plugin-crashed', status: 500 }));
      if (code !== 0) return reject(new AppError(err.trim().split('\n').pop() || 'The plugin could not do that.', { code: code === 6 ? 'no-window' : 'plugin-refused', status: 422 }));
      try {
        resolve(JSON.parse(last));
      } catch {
        reject(new PluginFault('it stopped part way.', { code: 'plugin-crashed', status: 500 }));
      }
    });
  });
  // Whoever started it hears of its end through `done`; nobody listening is not a fault of its own.
  done.catch(() => undefined);
  return { done, kill, say: (line) => { child.stdin?.write(`${line}\n`); } };
}

/** What went wrong with one plugin, in words for the person; a crash or a silence also sets it aside. */
async function explain(error: unknown, found: Found): Promise<AppError> {
  if (error instanceof PluginFault) {
    const why = error.code === 'plugin-stuck' ? 'It stopped answering the last time it was used.' : 'It crashed the last time it was used.';
    await setAside(found, why);
    return new AppError(`${found.one.name} was set aside: ${error.message} Your sound is as it was without it.`, { code: error.code, status: 500 });
  }
  return error instanceof AppError ? error : new AppError(`${found.one.name} could not do that.`, { code: 'plugin-refused', status: 422 });
}

/* ---------- Looking for plugins ---------- */

let looking: { done: number; total: number } | null = null;
const MAX_FILES = 2000;

async function stampOf(file: string): Promise<string | null> {
  // A bundle is a folder: what counts is the program inside it.
  const inside = path.join(file, 'Contents', 'x86_64-win', path.basename(file));
  for (const one of [inside, file]) {
    const stat = await fs.stat(one).catch(() => null);
    if (stat?.isFile()) return `${stat.size}-${Math.round(stat.mtimeMs)}`;
  }
  return null;
}

async function filesIn(folder: string, depth: number, into: string[]): Promise<void> {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (into.length >= MAX_FILES) return;
    // Links are not followed: what is looked through is what is in these folders.
    if (entry.isSymbolicLink()) continue;
    const full = path.join(folder, entry.name);
    if (/\.vst3$/i.test(entry.name)) into.push(full);
    else if (entry.isDirectory() && depth > 0) await filesIn(full, depth - 1, into);
  }
}

/** Looks through the plugin folders, opening each file in a process of its own. Answers at once; see `pluginsStatus`. */
export async function lookForPlugins(): Promise<PluginsStatus> {
  host();
  if (looking) return pluginsStatus();
  looking = { done: 0, total: 0 };
  void (async () => {
    const all = await load();
    try {
      const files: string[] = [];
      for (const folder of pluginFolders()) await filesIn(folder, 6, files);
      if (looking) looking.total = files.length;
      const before = new Map(all.files.map((file) => [file.path, file]));
      const next: KnownFile[] = [];
      const queue = [...files];
      const work = async (): Promise<void> => {
        for (let file = queue.shift(); file; file = queue.shift()) {
          const stamp = await stampOf(file);
          const old = before.get(file);
          if (stamp && old?.stamp === stamp && old.classes) next.push(old);
          else if (stamp) next.push({ path: file, stamp, classes: await classesOf(file) });
          if (looking) looking.done += 1;
        }
      };
      await Promise.all([work(), work()]);
      all.files = next.sort((a, b) => a.path.localeCompare(b.path));
      all.lookedAt = Date.now();
      await save();
    } finally {
      looking = null;
    }
  })().catch(() => undefined);
  return pluginsStatus();
}

const text = (value: unknown, most: number): string => (typeof value === 'string' ? value.slice(0, most) : '');
const number = (value: unknown, least: number, most: number, usual: number): number => (typeof value === 'number' && Number.isFinite(value) ? Math.min(most, Math.max(least, value)) : usual);

async function classesOf(file: string): Promise<KnownClass[] | null> {
  try {
    const answer = await start(['list', file], { quietMs: 30_000, limitMs: 30_000 }).done;
    if (!Array.isArray(answer)) return null;
    return (answer as Array<Record<string, unknown>>).slice(0, 200)
      .filter((one) => typeof one.uid === 'string' && /^[0-9A-F]{32}$/i.test(one.uid))
      .map((one) => ({ uid: String(one.uid).toUpperCase(), name: text(one.name, 120) || 'Unnamed plugin', vendor: text(one.vendor, 120), version: text(one.version, 40), kinds: text(one.kinds, 120).split('|').filter((kind) => kind && kind !== 'Fx').join(' · '), instrument: one.instrument === true }));
  } catch {
    // It would not open, or fell over while opening. Counted as such; nothing of it is ever used.
    return null;
  }
}

/* ---------- What plugins keep ---------- */

/** Kept states: by their SHA-256, in the workspace, for as long as this Bridge runs. The page has its own copy. */
let workspace = '';
export function usePluginWorkspace(root: string): void { workspace = root; }
const statesDir = (): string => path.join(workspace, 'plugin-states');
const statePath = (id: string): string => path.join(statesDir(), id);
const MAX_KEPT_STATES = 400;

async function keepState(bytes: Buffer): Promise<string> {
  if (bytes.length > MAX_PLUGIN_STATE_BYTES) throw new AppError('This plugin keeps more inside itself than a session can hold (2 MB at most), so what you change in its window can’t be kept.', { code: 'state-too-large', status: 413 });
  const id = createHash('sha256').update(bytes).digest('hex');
  await fs.mkdir(statesDir(), { recursive: true });
  await fs.writeFile(statePath(id), bytes);
  const kept = await fs.readdir(statesDir());
  if (kept.length > MAX_KEPT_STATES) {
    const aged = await Promise.all(kept.map(async (name) => ({ name, at: (await fs.stat(path.join(statesDir(), name)).catch(() => null))?.mtimeMs ?? 0 })));
    for (const old of aged.sort((a, b) => a.at - b.at).slice(0, kept.length - MAX_KEPT_STATES)) await fs.rm(path.join(statesDir(), old.name), { force: true });
  }
  return id;
}

/** Takes a state a page kept in its session. Only Framely's own wrapper is taken; what is inside is the plugin's affair. */
export async function takeState(input: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_PLUGIN_STATE_BYTES) throw new AppError('That is more than a plugin may keep in a session.', { code: 'state-too-large', status: 413 });
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length < 13 || bytes.toString('latin1', 0, 4) !== 'FRVS' || bytes[4] !== 1) throw new AppError('Those are not a plugin’s settings.', { code: 'invalid-request', status: 400 });
  return keepState(bytes);
}

export async function readState(id: string): Promise<Buffer> {
  if (!isStateId(id)) throw new AppError('No such settings.', { code: 'not-found', status: 404 });
  return fs.readFile(statePath(id)).catch(() => { throw new AppError('Those settings are not here (any more).', { code: 'state-missing', status: 404 }); });
}

/** The host's arguments for a setting, its changed values written to a file of their own. */
async function settingArgs(setting: PluginSetting, dir: string): Promise<string[]> {
  const args: string[] = [];
  if (setting.state) {
    await readState(setting.state);
    args.push('--state', statePath(setting.state));
  }
  const changed = Object.entries(setting.params);
  if (changed.length) {
    const file = path.join(dir, 'params.txt');
    await fs.writeFile(file, changed.map(([id, value]) => `${id} ${value}`).join('\n'));
    args.push('--params', file);
  }
  return args;
}

async function folder(): Promise<string> {
  const dir = path.join(workspace, `plugin-${randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}
/** Windows lets go of a killed program's files a moment after it: asked again a few times. */
const clear = (dir: string): Promise<void> => fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => undefined);

/* ---------- What a plugin can be set to ---------- */

export async function describePlugin(id: string, setting: PluginSetting): Promise<PluginDescription> {
  const found = await usable(id);
  const dir = await folder();
  try {
    const raw = (await start(['describe', found.file.path, found.one.uid, ...(await settingArgs(setting, dir))], { quietMs: 60_000, limitMs: 60_000, cwd: dir }).done) as Record<string, unknown>;
    const params = (Array.isArray(raw.params) ? (raw.params as Array<Record<string, unknown>>) : []).map((one): PluginParam => ({
      id: number(one.id, 0, 0xffffffff, 0),
      name: text(one.name, 128) || `Setting ${String(one.id)}`,
      units: text(one.units, 32),
      steps: Math.round(number(one.steps, 0, 1e6, 0)),
      usual: number(one.usual, 0, 1, 0),
      value: number(one.value, 0, 1, 0),
      text: text(one.text, 128),
      bypass: one.bypass === true,
      texts: Array.isArray(one.texts) ? one.texts.map((word) => text(word, 64)) : [],
    }));
    return { id, name: found.one.name, window: raw.window === true, latency: Math.round(number(raw.latency, 0, 1e7, 0)), tail: Math.round(number(raw.tail, -1, 1e10, 0)), params };
  } catch (error) {
    throw await explain(error, found);
  } finally {
    await clear(dir);
  }
}

/* ---------- Putting a sound through one ---------- */

interface Job { view: PluginJob; order: PluginJobOrder; found: Found; dir: string; run: Run | null; touched: number; receiving: boolean }
const jobs = new Map<string, Job>();
const MAX_JOBS = 8;
/** Collected results, and orders whose sound never came, are cleared after this long. */
const JOB_TTL_MS = 10 * 60_000;
const AT_ONCE = 2;

const view = (job: Job): PluginJob => ({ ...job.view });

function jobOf(id: string): Job {
  const job = jobs.get(id);
  if (!job) throw new AppError('That piece of work is not known here (any more).', { code: 'not-found', status: 404 });
  return job;
}

export async function sweepPlugins(): Promise<void> {
  for (const [id, job] of jobs) if (!job.run && !job.receiving && Date.now() - job.touched > JOB_TTL_MS) {
    jobs.delete(id);
    await clear(job.dir);
  }
}

export async function orderPluginJob(order: PluginJobOrder): Promise<PluginJob> {
  await sweepPlugins();
  const found = await usable(order.plugin);
  if (order.state) await readState(order.state);
  if ([...jobs.values()].filter((job) => job.view.status === 'waiting' || job.view.status === 'working').length >= MAX_JOBS) throw new AppError('Framely Bridge is busy with other plugins. Try again in a moment.', { code: 'busy', status: 429 });
  const job: Job = { view: { id: randomUUID(), plugin: order.plugin, status: 'waiting', progress: 0, error: null, result: null }, order, found, dir: await folder(), run: null, touched: Date.now(), receiving: false };
  jobs.set(job.view.id, job);
  return view(job);
}

export const pluginJob = (id: string): PluginJob => view(jobOf(id));

/** The sound for a job, in full; the plugin then works on it in the background. */
export async function takePluginSound(id: string, input: Readable): Promise<PluginJob> {
  const job = jobOf(id);
  if (job.view.status !== 'waiting' || job.receiving) throw new AppError('That piece of work already has its sound.', { code: 'invalid-request', status: 409 });
  job.receiving = true;
  try {
    await receive(input, path.join(job.dir, 'in.wav'));
  } catch (error) {
    // A connection that dropped part way can be tried again: the order still stands.
    await fs.rm(path.join(job.dir, 'in.wav'), { force: true }).catch(() => undefined);
    throw error;
  } finally {
    job.receiving = false;
    job.touched = Date.now();
  }
  if (job.view.status === 'waiting') void work(job);
  return view(job);
}

function receive(input: Readable, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(file);
    let bytes = 0;
    let head: Buffer | null = Buffer.alloc(0);
    let over = false;
    let timer: NodeJS.Timeout;
    const fail = (error: AppError): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      input.resume();
      out.destroy();
      out.once('close', () => reject(error));
    };
    const moved = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new AppError('The sound stopped arriving part way.', { code: 'timeout', status: 504 })), 60_000);
    };
    moved();
    out.on('error', () => fail(new AppError('Framely Bridge could not write the sound (is the disk full?).', { code: 'write-failed', status: 500 })));
    out.on('drain', () => input.resume());
    input.on('data', (chunk: Buffer) => {
      if (over) return;
      moved();
      bytes += chunk.length;
      if (bytes > MAX_PLUGIN_SOUND_BYTES) return fail(new AppError('That is too long for a plugin in one go (twenty minutes at most).', { code: 'too-large', status: 413 }));
      if (head) {
        head = Buffer.concat([head, chunk]);
        if (head.length < 44) return;
        if (!isPluginWav(head)) return fail(new AppError('Send the sound as 32-bit stereo WAV at 48 kHz.', { code: 'unsupported-type', status: 415 }));
        chunk = head;
        head = null;
      }
      if (!out.write(chunk)) input.pause();
    });
    input.on('error', () => fail(new AppError('The sound did not arrive whole.', { code: 'upload-failed', status: 400 })));
    input.on('aborted', () => fail(new AppError('The sound did not arrive whole.', { code: 'upload-failed', status: 400 })));
    input.on('end', () => {
      if (over) return;
      if (head) return fail(new AppError('Send the sound as 32-bit stereo WAV at 48 kHz.', { code: 'unsupported-type', status: 415 }));
      over = true;
      clearTimeout(timer);
      out.end(() => resolve());
    });
  });
}

let working = 0;
const queue: Array<() => void> = [];

async function work(job: Job): Promise<void> {
  if (working >= AT_ONCE) await new Promise<void>((resolve) => queue.push(resolve));
  working += 1;
  try {
    if (job.view.status !== 'waiting') return;
    job.view.status = 'working';
    const { order, found, dir } = job;
    const args = ['render', found.file.path, found.one.uid, '--in', path.join(dir, 'in.wav'), '--out', path.join(dir, 'out.wav'), ...(await settingArgs(order, dir)), '--at', String(order.at), '--bpm', String(order.bpm), '--tail', String(Math.round(Math.min(MAX_PLUGIN_TAIL_SECONDS, order.tailSeconds) * PLUGIN_RATE))];
    job.run = start(args, {
      quietMs: 60_000,
      limitMs: 60 * 60_000,
      cwd: dir,
      onLine: (line) => {
        const progress = /^progress (\d\.\d+)$/.exec(line);
        if (progress) job.view.progress = Math.min(0.99, Number(progress[1]));
      },
    });
    const answer = (await job.run.done) as Record<string, unknown>;
    const { size } = await fs.stat(path.join(dir, 'out.wav'));
    job.view.result = { bytes: size, frames: number(answer.frames, 0, 1e12, 0), latency: number(answer.latency, 0, 1e9, 0), mended: number(answer.mended, 0, 1e12, 0) };
    job.view.progress = 1;
    job.view.status = 'complete';
  } catch (error) {
    if ((job.view.status as string) !== 'cancelled') {
      const told = await explain(error, job.found);
      job.view.error = { code: told.code, message: told.message };
      job.view.status = 'failed';
    }
  } finally {
    working -= 1;
    queue.shift()?.();
    job.run = null;
    job.touched = Date.now();
    if (job.view.status !== 'complete') await clear(job.dir);
    else await fs.rm(path.join(job.dir, 'in.wav'), { force: true }).catch(() => undefined);
    setTimeout(() => void sweepPlugins(), JOB_TTL_MS + 1000).unref();
  }
}

export function pluginJobResult(id: string): { path: string; bytes: number } {
  const job = jobOf(id);
  if (job.view.status !== 'complete' || !job.view.result) throw new AppError('That piece of work has not finished.', { code: 'not-ready', status: 409 });
  job.touched = Date.now();
  return { path: path.join(job.dir, 'out.wav'), bytes: job.view.result.bytes };
}

/** Stops a job, or lets go of one that is finished with. */
export async function endPluginJob(id: string): Promise<PluginJob> {
  const job = jobOf(id);
  if (job.view.status === 'waiting' || job.view.status === 'working') {
    job.view.status = 'cancelled';
    job.run?.kill();
  }
  if (!job.run) {
    jobs.delete(id);
    await clear(job.dir);
  }
  return view(job);
}

/* ---------- Its own window ---------- */

interface Open { view: PluginWindow; run: Run | null; at: number; asked: number }
const windows = new Map<string, Open>();
const MAX_WINDOWS = 4;
/** A page asks after its window all the time (a hidden one once a minute): this long without means the page is gone, and what is changed there would be lost. */
const UNWATCHED_MS = 5 * 60_000;

export async function openPluginWindow(id: string, setting: PluginSetting): Promise<PluginWindow> {
  const found = await usable(id);
  for (const [key, one] of windows) if (one.run === null && Date.now() - one.at > JOB_TTL_MS) windows.delete(key);
  if ([...windows.values()].filter((one) => one.run).length >= MAX_WINDOWS) throw new AppError('Close another plugin’s window first.', { code: 'busy', status: 429 });
  const dir = await folder();
  const keep = path.join(dir, 'keep.bin');
  const open: Open = { view: { id: randomUUID(), plugin: id, status: 'opening', changes: 0, state: setting.state, error: null }, run: null, at: Date.now(), asked: Date.now() };
  let reading: Promise<void> = Promise.resolve();
  const read = (): Promise<void> => {
    reading = reading.then(async () => {
      const state = await keepState(await fs.readFile(keep));
      if (state === open.view.state) return;
      open.view.state = state;
      open.view.changes += 1;
    }).catch((error: unknown) => {
      if (error instanceof AppError) open.view.error = { code: error.code, message: error.message };
    });
    return reading;
  };
  const args = ['window', found.file.path, found.one.uid, '--keep', keep, ...(await settingArgs(setting, dir)), '--title', `${found.one.name} - Framely`];
  // Open as long as the person likes (within a day), silent while nothing is touched.
  open.run = start(args, {
    quietMs: 24 * 3600_000,
    limitMs: 24 * 3600_000,
    cwd: dir,
    onLine: (line) => {
      if (line === 'open') open.view.status = 'open';
      else if (line === 'changed') void read();
    },
  });
  windows.set(open.view.id, open);
  const watched = setInterval(() => { if (Date.now() - open.asked > UNWATCHED_MS) closePluginWindow(open.view.id); }, 30_000);
  watched.unref();
  const slow = setTimeout(() => { if (open.view.status === 'opening') open.run?.kill(); }, 60_000);
  void open.run.done.then(async () => {
    await read();
    open.view.status = 'closed';
  }, async (error: unknown) => {
    const told = await explain(error, found);
    open.view.error = told.code === 'cancelled' ? { code: 'plugin-stuck', message: `${found.one.name}’s window did not answer, so it was closed.` } : { code: told.code, message: told.message };
    open.view.status = 'failed';
  }).finally(async () => {
    clearTimeout(slow);
    clearInterval(watched);
    open.run = null;
    open.at = Date.now();
    await clear(dir);
  });
  return { ...open.view };
}

const windowOf = (id: string): Open => {
  const open = windows.get(id);
  if (!open) throw new AppError('That window is not open here.', { code: 'not-found', status: 404 });
  return open;
};
export function pluginWindow(id: string): PluginWindow {
  const open = windowOf(id);
  open.asked = Date.now();
  return { ...open.view };
}

/** Asks the window to close as its own cross would; ends it if it doesn't. */
export function closePluginWindow(id: string): PluginWindow {
  const open = windowOf(id);
  const { run } = open;
  if (run) {
    run.say('close');
    setTimeout(() => { if (open.run === run) run.kill(); }, 10_000).unref();
  }
  return { ...open.view };
}

/** Bridge is stopping, or a test is over: nothing of a plugin's outlives it. */
export function endPlugins(): void {
  for (const job of jobs.values()) job.run?.kill();
  for (const open of windows.values()) open.run?.kill();
}

/** For tests. */
export function _resetPlugins(): void {
  endPlugins();
  jobs.clear();
  windows.clear();
  known = null;
  looking = null;
}
