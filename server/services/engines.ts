/**
 * Local sound engines in Framely Bridge (shared/engines.ts): optional, experimental, only when asked.
 *
 * - **Adding one** is the person's own yes: Bridge then fetches exactly the files pinned in shared/engines.ts, picks up
 *   where it left off if the line drops, and keeps a file only if its size and SHA-256 are the pinned ones. Everything
 *   goes in one folder of the engine's own, in the Bridge's local data; removing the engine removes that folder.
 * - **Files the person brings** (a model whose makers ask people to sign up) are pointed at in this computer's own
 *   folder window. They stay where they are, are checked against the same kind of pins, and are never fetched for them.
 * - **Making a sound**: the brief is checked (`readBrief`), and its words become single arguments of a fixed command -
 *   no shell, nothing else from the page. One at a time, an hour at most, cancellable; the WAV is handed over and removed.
 */

import { createHash, randomInt, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { engineBytes, engineRecord, ENGINES, MAX_ENGINE_SEED, readBrief, type EngineDownload, type EngineId, type EngineJob, type EngineRecord, type EnginesStatus, type EngineStatus } from '../../shared/engines.js';
import { AppError } from '../lib/errors.js';
import { run, spawnProcess } from '../lib/proc.js';
import { pickDirectory } from './fsutil.js';

/** Things a development Bridge may be told and an installed one never is (a packaged Bridge runs as production). */
const forTests = (name: string): string => (process.env.FRAMELY_ENV === 'production' ? '' : (process.env[name] ?? '').trim());

/** Where engines are kept: the Bridge's local (not roaming) data. FRAMELY_ENGINES_DIR overrides, for tests. */
export function enginesDir(): string {
  const explicit = (process.env.FRAMELY_ENGINES_DIR ?? '').trim();
  return explicit ? path.resolve(explicit) : path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Framely Bridge', 'engines');
}

/** A program that stands in for the real engines in tests (a JSON array). Whatever it makes says that it is a stand-in. */
function standIn(): string[] | null {
  const raw = forTests('FRAMELY_ENGINE_STANDIN');
  if (!raw) return null;
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) && parsed.length > 0 && parsed.every((part) => typeof part === 'string') ? (parsed as string[]) : null;
}
/** The pins, or a test's own small ones ({ "<engine>": { downloads, own } }). */
function recordOf(id: string): EngineRecord | null {
  const record = engineRecord(id);
  const raw = forTests('FRAMELY_ENGINE_PINS');
  return record && raw ? { ...record, ...((JSON.parse(raw) as Record<string, Partial<EngineRecord>>)[record.id] ?? {}) } : record;
}
function need(id: string): EngineRecord {
  const record = recordOf(id);
  if (!record) throw new AppError('There is no such engine.', { code: 'not-found', status: 404 });
  return record;
}

export const enginesAvailable = (): boolean => (process.platform === 'win32' && process.arch === 'x64') || standIn() !== null;
const WHY_NOT = 'Sound engines run on Windows computers (x64) for now. This computer is not one of those.';

const home = (record: EngineRecord): string => path.join(enginesDir(), record.id);
const programDir = (record: EngineRecord): string => path.join(home(record), 'program');
const modelFile = (record: EngineRecord, one: { file: string }): string => path.join(home(record), 'model', one.file);
const PROGRAMS: Record<EngineId, string> = { 'ace-step': 'audiocpp_cli.exe', 'stable-audio-open-small': 'sat-generate.exe' };

/** The program, wherever in its own archive it was. */
async function programOf(record: EngineRecord, dir = programDir(record), depth = 3): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (entry.isFile() && entry.name === PROGRAMS[record.id]) return path.join(dir, entry.name);
  if (depth > 0) for (const entry of entries) if (entry.isDirectory()) {
    const inside = await programOf(record, path.join(dir, entry.name), depth - 1);
    if (inside) return inside;
  }
  return null;
}

const isSize = async (file: string, bytes: number): Promise<boolean> => {
  const stat = await fs.stat(file).catch(() => null);
  return Boolean(stat?.isFile() && stat.size === bytes);
};

/** The folder the person pointed at, if what was found there still is. */
async function ownFolder(record: EngineRecord): Promise<string | null> {
  if (!record.own) return null;
  const said = JSON.parse(await fs.readFile(path.join(home(record), 'own.json'), 'utf8').catch(() => 'null')) as { folder?: unknown } | null;
  if (typeof said?.folder !== 'string') return null;
  for (const one of record.own.files) if (!(await isSize(path.join(said.folder, one.file), one.bytes))) return null;
  return said.folder;
}

export async function sizeOf(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? await sizeOf(full) : ((await fs.stat(full).catch(() => null))?.size ?? 0);
  }
  return total;
}

/* ---------- How things stand ---------- */

export interface Adding { received: number; total: number; doing: 'fetching' | 'checking' | 'opening'; abort: AbortController; over: Promise<void> }
const adding = new Map<EngineId, Adding>();
const problems = new Map<EngineId, string>();

async function isAdded(record: EngineRecord): Promise<boolean> {
  if (!existsSync(path.join(home(record), 'added.json'))) return false;
  if (!standIn() && !(await programOf(record))) return false;
  for (const one of record.downloads) if (one.kind === 'model' && !(await isSize(modelFile(record, one), one.bytes))) return false;
  return true;
}

async function statusOf(record: EngineRecord): Promise<EngineStatus> {
  const now = adding.get(record.id);
  const added = !now && (await isAdded(record));
  const problem = problems.get(record.id) ?? null;
  // Told once: the page shows it, and the next look is a clean one.
  if (!now) problems.delete(record.id);
  return {
    id: record.id,
    makes: record.makes,
    name: record.name,
    state: now ? 'installing' : !added ? 'absent' : record.own && !(await ownFolder(record)) ? 'needs-files' : 'ready',
    experimental: true,
    standIn: standIn() !== null,
    downloadBytes: engineBytes(record),
    usedBytes: now ? now.received : await sizeOf(home(record)),
    folder: home(record),
    installing: now ? { receivedBytes: now.received, totalBytes: now.total, doing: now.doing } : null,
    problem: now ? null : problem,
  };
}

export async function enginesStatus(): Promise<EnginesStatus> {
  if (!enginesAvailable()) return { available: false, reason: WHY_NOT, engines: [] };
  return { available: true, reason: null, engines: await Promise.all(ENGINES.map((one) => statusOf(recordOf(one.id)!))) };
}

/* ---------- Adding and removing ---------- */

const TRIES = 6;
const QUIET_MS = 60_000;

/** One pinned file, picked up where it was left if some of it is here already. */
export async function fetchFile(one: Pick<EngineDownload, 'url' | 'bytes' | 'sha256'>, to: string, now: Adding, before: number): Promise<void> {
  const part = `${to}.part`;
  await fs.mkdir(path.dirname(to), { recursive: true });
  for (let attempt = 1; ; attempt += 1) {
    const quiet = new AbortController();
    let timer = setTimeout(() => quiet.abort(), QUIET_MS);
    try {
      let have = (await fs.stat(part).catch(() => null))?.size ?? 0;
      if (have > one.bytes) {
        await fs.rm(part, { force: true });
        have = 0;
      }
      if (have < one.bytes) {
        const response = await fetch(one.url, { redirect: 'follow', signal: AbortSignal.any([now.abort.signal, quiet.signal]), headers: have ? { Range: `bytes=${have}-` } : {} });
        if (!response.ok || !response.body) throw new Error(`the download answered ${response.status}`);
        if (response.status !== 206) have = 0;
        const out = createWriteStream(part, { flags: have ? 'a' : 'w' });
        const failed = new Promise<never>((_resolve, reject) => out.once('error', reject));
        failed.catch(() => undefined);
        try {
          const reader = response.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            clearTimeout(timer);
            timer = setTimeout(() => quiet.abort(), QUIET_MS);
            have += value.length;
            if (have > one.bytes) throw new Error('the download is larger than it should be');
            now.received = before + have;
            if (!out.write(value)) await Promise.race([new Promise<void>((resolve) => out.once('drain', () => resolve())), failed]);
          }
        } finally {
          await Promise.race([new Promise<void>((resolve) => out.end(() => resolve())), failed.catch(() => undefined)]);
        }
        if (have !== one.bytes) throw new Error('the download stopped part way');
      }
      clearTimeout(timer);
      now.doing = 'checking';
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(part, { signal: now.abort.signal })) hash.update(chunk as Buffer);
      if (hash.digest('hex') !== one.sha256) {
        await fs.rm(part, { force: true });
        throw new Wrong('what arrived is not the file Framely expects, so it was not kept');
      }
      await fs.rename(part, to);
      now.received = before + one.bytes;
      return;
    } catch (error) {
      if (now.abort.signal.aborted || error instanceof Wrong || attempt >= TRIES || (error as NodeJS.ErrnoException).code === 'ENOSPC') throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    } finally {
      clearTimeout(timer);
      now.doing = 'fetching';
    }
  }
}
export class Wrong extends Error {}

/** Opens a checked zip with Windows' own tar, by its full path: all of it, or only the files named. */
export async function unzip(zip: string, into: string, signal: AbortSignal, only: readonly string[] = []): Promise<void> {
  await fs.mkdir(into, { recursive: true });
  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const result = await run(tar, ['-xf', zip, '-C', into, ...only], { timeoutMs: 300_000, signal });
  if (result.code !== 0) throw new Error('its program could not be unpacked');
}

export const gigabytes = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

/** Starts adding an engine the person said yes to. Answers at once; how it goes is in `enginesStatus`. */
export async function installEngine(id: string): Promise<EnginesStatus> {
  if (!enginesAvailable()) throw new AppError(WHY_NOT, { code: 'not-available', status: 404 });
  const record = need(id);
  if (adding.size > 0) throw new AppError('An engine is already being added.', { code: 'busy', status: 429 });
  problems.delete(record.id);
  const now: Adding = { received: 0, total: engineBytes(record), doing: 'fetching', abort: new AbortController(), over: Promise.resolve() };
  adding.set(record.id, now);
  now.over = (async () => {
    try {
      await fs.mkdir(home(record), { recursive: true });
      // Room for what is fetched, for the program unpacked, and a little for the computer itself.
      const { bavail, bsize } = await fs.statfs(home(record));
      const wanted = now.total * 1.1 + 500e6;
      if (!standIn() && bavail * bsize + (await sizeOf(home(record))) < wanted) throw new Error(`it needs ${gigabytes(wanted)} of free space on the drive Windows is on, and there is ${gigabytes(bavail * bsize)}`);
      let before = 0;
      for (const one of record.downloads) {
        const to = one.kind === 'model' ? modelFile(record, one) : path.join(home(record), one.file);
        const have = one.kind === 'model' ? await isSize(to, one.bytes) : false;
        if (!have) await fetchFile(one, to, now, before);
        before += one.bytes;
        now.received = before;
        if (one.kind === 'program') {
          now.doing = 'opening';
          if (/\.zip$/.test(one.file)) await unzip(to, programDir(record), now.abort.signal);
          await fs.rm(to, { force: true });
          now.doing = 'fetching';
        }
      }
      if (!standIn() && !(await programOf(record))) throw new Error('its program was not in what was fetched');
      now.abort.signal.throwIfAborted();
      await fs.writeFile(path.join(home(record), 'added.json'), JSON.stringify({ program: record.program.version, at: Date.now() }));
    } catch (error) {
      if (now.abort.signal.aborted) {
        // Stopped by the person: nothing of it is left behind.
        await clear(home(record));
      } else {
        const full = (error as NodeJS.ErrnoException).code === 'ENOSPC';
        problems.set(record.id, `${record.name} could not be added: ${full ? 'the disk is full' : error instanceof Error && error.message ? error.message : 'something went wrong'}.${error instanceof Wrong || full ? '' : ' Try again and it carries on from where it was.'}`);
      }
    } finally {
      adding.delete(record.id);
    }
  })();
  return enginesStatus();
}

export const clear = (dir: string): Promise<void> => fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }).catch(() => undefined);

export async function cancelEngineInstall(id: string): Promise<void> {
  const now = adding.get(need(id).id);
  now?.abort.abort();
  await now?.over;
}

/** Takes an engine and all that came with it away. Files the person brought are theirs, and stay. */
export async function removeEngine(id: string): Promise<EnginesStatus> {
  const record = need(id);
  await cancelEngineInstall(id);
  for (const job of jobs.values()) if (job.view.engine === record.id && job.view.status === 'making') cancelEngineJob(job.view.id);
  await fs.rm(home(record), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => { throw new AppError(`Some of ${record.name} is still in use. Try again in a moment.`, { code: 'busy', status: 409 }); });
  return enginesStatus();
}

/** Asks the person, in this computer's own window, for the folder with the files they fetched. Null: they closed it. */
export async function bringEngineFiles(id: string): Promise<EnginesStatus | null> {
  const record = need(id);
  if (!record.own) throw new AppError(`${record.name} needs no files from you.`, { code: 'invalid-request', status: 400 });
  if (!(await isAdded(record))) throw new AppError(`Add ${record.name} first.`, { code: 'not-ready', status: 409 });
  const chosen = forTests('FRAMELY_ENGINE_TEST_FOLDER') || (await pickDirectory(null, `Choose the folder with the ${record.name} files`));
  if (!chosen) return null;
  for (const one of record.own.files) {
    const file = path.join(chosen, one.file);
    if (!existsSync(file)) throw new AppError(`${one.file} is not in that folder. All ${record.own.files.length} files need to be together.`, { code: 'file-missing', status: 422 });
    if (!(await isSize(file, one.bytes))) throw new AppError(`${one.file} is not whole. Download it again.`, { code: 'file-wrong', status: 422 });
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    if (hash.digest('hex') !== one.sha256) throw new AppError(`${one.file} is not the file this engine expects.`, { code: 'file-wrong', status: 422 });
  }
  await fs.writeFile(path.join(home(record), 'own.json'), JSON.stringify({ folder: chosen, at: Date.now() }));
  return enginesStatus();
}

/* ---------- Making a sound ---------- */

interface Job { view: EngineJob; began: number; ended: number | null; dir: string; abort: AbortController }
const jobs = new Map<string, Job>();
const JOB_TTL_MS = 30 * 60_000;
const JOB_LIMIT_MS = 60 * 60_000;
const MAX_RESULT_BYTES = 400e6;

let workspace = '';
export function useEngineWorkspace(root: string): void { workspace = root; }

const viewOf = (job: Job): EngineJob => ({ ...job.view, runningFor: Math.round(((job.ended ?? Date.now()) - job.began) / 1000) });
function jobOf(id: string): Job {
  const job = jobs.get(id);
  if (!job) throw new AppError('That sound is not known here (any more).', { code: 'not-found', status: 404 });
  return job;
}

/** The whole of what an engine is run with. The person's words are one argument each; they can't be taken for an option. */
export function engineArgs(id: EngineId, files: { models: string; own: string | null; names: string[] }, brief: { text: string; seconds: number; seed: number; lyrics: string }, out: string): string[] {
  const words = brief.text.replace(/^-+\s*/, '');
  if (id === 'ace-step') {
    return ['--task', 'gen', '--family', 'ace_step', '--model', files.models, '--backend', 'vulkan', '--session-option', 'ace_step.mem_saver=true', '--task-route', 'text2music', '--text', words, '--lyrics', brief.lyrics.replace(/^-+\s*/, '') || '[Instrumental]', '--duration-seconds', String(brief.seconds), '--seed', String(brief.seed), '--out', out];
  }
  const own = (part: string): string => path.join(files.own ?? '', files.names.find((name) => name.includes(part)) ?? '');
  return ['--model', 'arc', '--dit', own('-dit-'), '--ae', own('-oobleck-'), '--t5', own('t5-'), '--prompt', words, '--seconds', String(brief.seconds), '--seed', String(brief.seed), '--out', out];
}

export async function makeSound(raw: unknown): Promise<EngineJob> {
  if (!enginesAvailable()) throw new AppError(WHY_NOT, { code: 'not-available', status: 404 });
  const read = readBrief(raw);
  if (!read.ok) throw new AppError(read.reason, { code: 'invalid-request', status: 400 });
  const { brief } = read;
  const record = need(brief.engine);
  const status = await statusOf(record);
  if (status.state !== 'ready') throw new AppError(status.state === 'needs-files' ? `${record.name} is waiting for its files.` : `Add ${record.name} first.`, { code: 'not-ready', status: 409 });
  if ([...jobs.values()].some((job) => job.view.status === 'making')) throw new AppError('A sound is already being made. One at a time.', { code: 'busy', status: 429 });
  for (const [id, job] of jobs) if (job.ended && Date.now() - job.ended > JOB_TTL_MS) {
    jobs.delete(id);
    await clear(job.dir);
  }
  const seed = brief.seed ?? randomInt(MAX_ENGINE_SEED);
  const dir = path.join(workspace, `engine-${randomUUID()}`);
  const job: Job = { view: { id: randomUUID(), engine: record.id, status: 'making', runningFor: 0, seconds: brief.seconds, seed, error: null, standIn: standIn() !== null }, began: Date.now(), ended: null, dir, abort: new AbortController() };
  jobs.set(job.view.id, job);
  void (async () => {
    try {
      await fs.mkdir(dir, { recursive: true });
      const out = path.join(dir, 'sound.wav');
      const stand = standIn();
      const program = stand?.[0] ?? (await programOf(record));
      if (!program) throw new Error('Its program is missing. Remove it and add it again.');
      const args = engineArgs(record.id, { models: path.join(home(record), 'model'), own: await ownFolder(record), names: record.own?.files.map((one) => one.file) ?? [] }, { ...brief, seed }, out);
      // Run in the job's own folder: anything it leaves lying about goes with it.
      const result = await spawnProcess(program, [...(stand?.slice(1) ?? []), ...args], { cwd: dir, timeoutMs: JOB_LIMIT_MS, signal: job.abort.signal, stderrLimit: 8000, onStdoutLine: () => undefined }).result;
      if (job.view.status !== 'making') return;
      if (result.timedOut) throw new Error('It took longer than an hour, so it was stopped. Try fewer seconds.');
      if (result.code !== 0) throw new Error(/out of memory|OutOfDeviceMemory|failed to allocate/i.test(result.stderr) ? 'This computer ran out of memory for it. Try fewer seconds, or close other programs.' : /vulkan/i.test(result.stderr) ? 'It could not use this computer’s graphics card.' : 'It stopped without finishing.');
      const stat = await fs.stat(out).catch(() => null);
      const head = Buffer.alloc(12);
      const handle = await fs.open(out, 'r').catch(() => null);
      await handle?.read(head, 0, 12, 0);
      await handle?.close();
      if (!stat || stat.size < 1000 || stat.size > MAX_RESULT_BYTES || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') throw new Error('It finished, but made no sound that can be used.');
      job.view.status = 'complete';
    } catch (error) {
      if (job.view.status !== 'making') return;
      job.view.status = 'failed';
      job.view.error = `${record.name} could not make that. ${error instanceof Error && /^[A-Z]/.test(error.message) && !/^Could not start/.test(error.message) ? error.message : 'It would not start on this computer.'}`;
    } finally {
      job.ended = Date.now();
      if (job.view.status !== 'complete') await clear(dir);
    }
  })();
  return viewOf(job);
}

/** Whether a sound is being made now: one heavy thing at a time (services/assistant.ts asks). */
export const makingSound = (): boolean => [...jobs.values()].some((job) => job.view.status === 'making');

export const engineJob = (id: string): EngineJob => viewOf(jobOf(id));

export function engineJobResult(id: string): { path: string } {
  const job = jobOf(id);
  if (job.view.status !== 'complete') throw new AppError('That sound is not finished.', { code: 'not-ready', status: 409 });
  return { path: path.join(job.dir, 'sound.wav') };
}

export function cancelEngineJob(id: string): EngineJob {
  const job = jobOf(id);
  if (job.view.status === 'making') {
    job.view.status = 'cancelled';
    job.abort.abort();
  } else if (job.view.status === 'complete') void clear(job.dir).then(() => jobs.delete(id));
  return viewOf(job);
}

/** Bridge is stopping: what it was making stops with it. */
export function endEngines(): void {
  for (const now of adding.values()) now.abort.abort();
  for (const job of jobs.values()) if (job.view.status === 'making') job.abort.abort();
}
