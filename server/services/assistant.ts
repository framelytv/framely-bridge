/**
 * A bigger model for Framely AI, in Framely Bridge (shared/ai/assistant/bridge.ts): optional, local, only when asked.
 *
 * - **Adding it** is the person's own yes, having seen its size. Bridge then fetches the two files pinned in the contract
 *   - the model, and the program that runs it - picks up where it left off if the line drops, and keeps each only if its
 *   size and SHA-256 are the pinned ones. Of the program's archive only the files it needs are taken out: the rest,
 *   which includes one that opens a tunnel to the internet, never reaches the disk. Removing it removes its folder.
 * - **The program is a general AI server**, so nothing but this file can use it: it listens on 127.0.0.1 only, on a port
 *   chosen as it starts, answers only to a key made for that run and given to it in its environment (never on a command
 *   line, a page or a log), and answers no other website's page. It is started when a step needs it, let go after a few
 *   quiet minutes, and stopped with Bridge.
 * - **A step**: what Framely AI is told, the shape of its answer, the project in outline and the talk so far come in from
 *   Framely's own page, checked; what comes back is words and calls by name, which mean nothing here: the page checks
 *   them and the person applies them. One at a time, with a limit on time. Nothing of it is logged or written down.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  BRIDGE_ANSWER,
  BRIDGE_HOLDS,
  BRIDGE_MODEL,
  BRIDGE_MODEL_MEMORY,
  BRIDGE_MODEL_PROGRAM,
  BRIDGE_MODEL_SPACE,
  BRIDGE_READS,
  bridgeTurn,
  readAsk,
  readBrief,
  readThought,
  sayingSoFar,
  type BridgeAsk,
  type BridgeModelStatus,
  type BridgeThought,
  type PinnedFile,
} from '../../shared/ai/assistant/bridge.js';
import { runsAway } from '../../shared/ai/assistant/answer.js';
import { AppError } from '../lib/errors.js';
import { run } from '../lib/proc.js';
import { clear, fetchFile, gigabytes, makingSound, sizeOf, unzip, Wrong, type Adding } from './engines.js';

/** Things a development Bridge may be told and an installed one never is (a packaged Bridge runs as production). */
const forTests = (name: string): string => (process.env.FRAMELY_ENV === 'production' ? '' : (process.env[name] ?? '').trim());

/** Where it is kept: the Bridge's local (not roaming) data. FRAMELY_ASSISTANT_DIR overrides, for tests. */
export function assistantDir(): string {
  const explicit = (process.env.FRAMELY_ASSISTANT_DIR ?? '').trim();
  return explicit ? path.resolve(explicit) : path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Framely Bridge', 'assistant');
}

/** A program that stands in for the real one in tests (a JSON array). */
function standIn(): string[] | null {
  const raw = forTests('FRAMELY_ASSISTANT_STANDIN');
  if (!raw) return null;
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) && parsed.length > 0 && parsed.every((part) => typeof part === 'string') ? (parsed as string[]) : null;
}
/** The pins, or a test's own small ones. */
function pins(): { model: PinnedFile; program: PinnedFile | null } {
  const raw = forTests('FRAMELY_ASSISTANT_PINS');
  return raw ? (JSON.parse(raw) as { model: PinnedFile; program: PinnedFile | null }) : { model: BRIDGE_MODEL.file, program: BRIDGE_MODEL_PROGRAM.file };
}

export const assistantAvailable = (): boolean => (process.platform === 'win32' && process.arch === 'x64') || standIn() !== null;
const WHY_NOT = 'The bigger model runs on Windows computers (x64) for now. This computer is not one of those.';

const modelPath = (): string => path.join(assistantDir(), 'model', pins().model.file);
const programDir = (): string => path.join(assistantDir(), 'program');
const programPath = (): string => path.join(programDir(), 'llama-server.exe');
const addedPath = (): string => path.join(assistantDir(), 'added.json');
/** All that is taken out of the program's archive: the server and the libraries it loads. */
const PROGRAM_FILES = ['llama-server.exe', 'llama-server-impl.dll', 'llama-common.dll', 'llama.dll', 'mtmd.dll', 'ggml.dll', 'ggml-base.dll', 'ggml-vulkan.dll', 'ggml-cpu-*.dll', 'libomp.dll', 'LICENSE*'];

/* ---------- How it stands ---------- */

let adding: Adding | null = null;
let problem: string | null = null;

interface Added { card: boolean }

async function added(): Promise<Added | null> {
  const said = JSON.parse(await fs.readFile(addedPath(), 'utf8').catch(() => 'null')) as { model?: unknown; program?: unknown; card?: unknown } | null;
  const { model } = pins();
  if (!said || said.model !== model.sha256 || (!standIn() && (said.program !== BRIDGE_MODEL_PROGRAM.version || !existsSync(programPath())))) return null;
  const stat = await fs.stat(modelPath()).catch(() => null);
  return stat?.size === model.bytes ? { card: said.card === true } : null;
}

async function freeSpace(): Promise<number> {
  // The folder may not be there yet: the nearest one above it is on the same drive.
  let dir = assistantDir();
  while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const { bavail, bsize } = await fs.statfs(dir);
  return bavail * bsize;
}

const memory = (): number => Number(forTests('FRAMELY_ASSISTANT_MEMORY')) || os.totalmem();
const space = async (): Promise<number> => Number(forTests('FRAMELY_ASSISTANT_SPACE')) || (await freeSpace());

/** What this computer is short of for it, kindly; or null when there is room. */
async function short(free: number, used: number): Promise<string | null> {
  if (memory() < BRIDGE_MODEL_MEMORY) return `It needs a computer with 12 GB of memory, and this one has ${Math.round(memory() / 2 ** 30)} GB. Framely AI’s smaller models work here.`;
  if (free + used < BRIDGE_MODEL_SPACE) return `It needs ${gigabytes(BRIDGE_MODEL_SPACE)} of free space on the drive Windows is on, and there is ${gigabytes(free)}. Make some room, then look again.`;
  return null;
}

export async function assistantStatus(): Promise<BridgeModelStatus> {
  const none: BridgeModelStatus = { available: false, reason: WHY_NOT, state: 'absent', free: 0, used: 0, folder: '', adding: null, problem: null, card: null, standIn: false };
  if (!assistantAvailable()) return none;
  const here = adding ? null : await added();
  const [free, used] = [await space(), adding ? adding.received : await sizeOf(assistantDir())];
  const was = problem;
  // Told once: the page shows it, and the next look is a clean one.
  if (!adding) problem = null;
  return {
    available: true,
    reason: here || adding ? null : await short(free, used),
    state: adding ? 'adding' : here ? 'ready' : 'absent',
    free,
    used,
    folder: assistantDir(),
    adding: adding ? { received: adding.received, total: adding.total, doing: adding.doing } : null,
    problem: adding ? null : was,
    card: here?.card ?? null,
    standIn: standIn() !== null,
  };
}

/* ---------- Adding and removing ---------- */

/** Whether the program finds a graphics card here. It also proves the program starts at all. */
async function findsCard(signal: AbortSignal): Promise<boolean> {
  const result = await run(programPath(), ['--list-devices'], { timeoutMs: 60_000, signal });
  // 0xC0000135: Windows couldn't find a library it needs.
  if (result.code === 3_221_225_781) throw new Error('this computer is missing Microsoft’s Visual C++ runtime, which it needs (it is free, from Microsoft)');
  if (result.code !== 0) throw new Error('its program would not start on this computer');
  return /^\s*Vulkan\d+:/m.test(result.stdout);
}

/** Starts adding it: the person has said yes. Answers at once; how it goes is in `assistantStatus`. */
export async function installAssistant(): Promise<BridgeModelStatus> {
  if (!assistantAvailable()) throw new AppError(WHY_NOT, { code: 'not-available', status: 404 });
  if (adding) throw new AppError('It is already being added.', { code: 'busy', status: 429 });
  if (await added()) return assistantStatus();
  const lacking = await short(await space(), await sizeOf(assistantDir()));
  if (lacking) throw new AppError(lacking, { code: 'no-room', status: 409 });
  if (adding) throw new AppError('It is already being added.', { code: 'busy', status: 429 });
  problem = null;
  const { model, program } = pins();
  const now: Adding = { received: 0, total: model.bytes + (program?.bytes ?? 0), doing: 'fetching', abort: new AbortController(), over: Promise.resolve() };
  adding = now;
  now.over = (async () => {
    try {
      await fs.mkdir(assistantDir(), { recursive: true });
      let card = false;
      // The program first: it is small, and if it won't start here nobody waits for 5 GB to find out.
      if (program) {
        const zip = path.join(assistantDir(), program.file);
        await fetchFile(program, zip, now, 0);
        now.doing = 'opening';
        await clear(programDir());
        await unzip(zip, programDir(), now.abort.signal, PROGRAM_FILES);
        await fs.rm(zip, { force: true });
        card = await findsCard(now.abort.signal);
        now.doing = 'fetching';
      }
      const have = await fs.stat(modelPath()).catch(() => null);
      if (have?.size !== model.bytes) await fetchFile(model, modelPath(), now, program?.bytes ?? 0);
      now.abort.signal.throwIfAborted();
      await fs.writeFile(addedPath(), JSON.stringify({ model: model.sha256, program: BRIDGE_MODEL_PROGRAM.version, card, at: Date.now() }));
    } catch (error) {
      if (now.abort.signal.aborted) await clear(assistantDir());
      else {
        const full = (error as NodeJS.ErrnoException).code === 'ENOSPC';
        problem = `${BRIDGE_MODEL.name} could not be added: ${full ? 'the disk is full' : error instanceof Error && error.message ? error.message : 'something went wrong'}.${error instanceof Wrong || full ? '' : ' Try again and it carries on from where it was.'}`;
      }
    } finally {
      adding = null;
    }
  })();
  return assistantStatus();
}

export async function cancelAssistantInstall(): Promise<void> {
  const now = adding;
  now?.abort.abort();
  await now?.over;
}

/** Takes it away: the model, the program, everything that came with them. */
export async function removeAssistant(): Promise<BridgeModelStatus> {
  await cancelAssistantInstall();
  await letGo();
  await fs.rm(assistantDir(), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {
    throw new AppError('Some of it is still in use. Try again in a moment.', { code: 'busy', status: 409 });
  });
  return assistantStatus();
}

/* ---------- The program, while it runs ---------- */

interface Running { child: ChildProcess; port: number; key: string; ready: Promise<void>; card: boolean; gone: boolean; said: string; read: boolean }
let running: Running | null = null;
let idle: NodeJS.Timeout | undefined;
/** Let go after this long with nothing asked. It holds several gigabytes, and other programs want them. */
const QUIET_MS = 5 * 60_000;
/** Reading it from a slow disk, the first time. */
const START_MS = 4 * 60_000;

/** A port nobody has, on this computer only. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** All it is run with. Nothing here comes from a page. */
export function assistantArgs(model: string, port: number, threads: number): string[] {
  return [
    '--model', model, '--alias', 'framely', '--host', '127.0.0.1', '--port', String(port),
    // One conversation at a time, and no copies of earlier ones kept in memory.
    '--ctx-size', String(BRIDGE_HOLDS), '--parallel', '1', '--cache-ram', '0', '--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0',
    '--threads', String(threads), '--reasoning', 'off',
    // No page of its own, nothing said about what it is doing, no other website answered, and nothing fetched.
    '--no-ui', '--no-slots', '--cors-origins', 'localhost', '--no-cors-credentials', '--offline', '--log-verbosity', '1',
  ];
}

/** Its surroundings: this computer's own, without any settings somebody keeps for their own copy of the same program. */
function surroundings(key: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:LLAMA_|GGML_|HF_|FRAMELY_)/i.test(name)));
  return { ...env, LLAMA_API_KEY: key };
}

async function start(): Promise<Running> {
  const here = await added();
  if (!here) throw new AppError(`Add ${BRIDGE_MODEL.name} in Framely’s settings first.`, { code: 'model-missing', status: 409 });
  if (makingSound()) throw new AppError('Framely Bridge is making a sound. Ask again when it has finished.', { code: 'busy', status: 429 });
  const port = await freePort();
  const key = randomBytes(32).toString('hex');
  const stand = standIn();
  const args = assistantArgs(modelPath(), port, Math.max(1, Math.min(8, Math.floor(os.cpus().length / 2))));
  // A child of Bridge's, never set free of it: Windows ends it with Bridge, however Bridge ends.
  const child = spawn(stand?.[0] ?? programPath(), [...(stand?.slice(1) ?? []), ...args], { cwd: stand ? undefined : programDir(), env: surroundings(key), shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const now: Running = { child, port, key, card: here.card, gone: false, said: '', read: false, ready: Promise.resolve() };
  // Kept only to say why it stopped (never logged, and it says nothing of what was asked).
  child.stderr?.on('data', (chunk: Buffer) => { now.said = `${now.said}${chunk.toString()}`.slice(-4000); });
  const over = (): void => {
    now.gone = true;
    if (running === now) running = null;
  };
  child.on('error', over);
  child.on('exit', over);
  now.ready = (async () => {
    const until = Date.now() + START_MS;
    while (Date.now() < until) {
      if (now.gone) throw new AppError(whyStopped(now), { code: 'not-started', status: 500 });
      const answer = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
      if (answer?.ok) return;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    child.kill();
    throw new AppError('The model took too long to get ready.', { code: 'timeout', status: 504 });
  })();
  now.ready.catch(() => undefined);
  return now;
}

const whyStopped = (now: Running): string => (/out of memory|OutOfDeviceMemory|failed to allocate|unable to allocate|bad_alloc/i.test(now.said)
  ? 'This computer hadn’t enough free memory for the model. Close some other programs, then ask again.'
  : 'The model stopped. Ask again, and if it keeps happening, remove it and add it again.');

let starting: Promise<Running> | null = null;
/** The program, running: started if it isn't. */
async function awake(): Promise<Running> {
  clearTimeout(idle);
  if (running) return running;
  starting ??= start().then((now) => {
    if (!now.gone) running = now;
    return now;
  }).finally(() => { starting = null; });
  return starting;
}

function rest(): void {
  clearTimeout(idle);
  idle = setTimeout(() => void letGo(), Number(forTests('FRAMELY_ASSISTANT_QUIET_MS')) || QUIET_MS);
  idle.unref();
}

/** Stops the program and waits for it to have gone, so that its memory and its files are free again. */
async function letGo(): Promise<void> {
  clearTimeout(idle);
  for (const job of jobs.values()) if (isOpen(job.view)) cancelThought(job.view.id);
  const now = running ?? (await starting?.catch(() => null)) ?? null;
  if (!now || now.gone) return;
  // Not to be given anything more, from this moment: a step asked for now starts a new one.
  if (running === now) running = null;
  const over = new Promise<void>((resolve) => now.child.once('exit', () => resolve()));
  now.child.kill();
  await Promise.race([over, new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
}

/** Got ready ahead of the first question, when the person turns to the text box. */
export async function readyAssistant(raw: unknown): Promise<void> {
  const told = readBrief(raw);
  if (!told) throw new AppError('That is not something Framely AI can be asked here.', { code: 'invalid-request', status: 400 });
  if (busy()) return;
  const now = await awake();
  await now.ready;
  // The brief is the same each time and comes first: read now, it is not waited for when the question comes.
  if (!busy() && !now.read) {
    now.read = true;
    await ask(now, [{ role: 'system', content: told.brief }, { role: 'user', content: 'Ready?' }], told.shape, 1, AbortSignal.timeout(STEP_MS)).then((response) => response.arrayBuffer()).catch(() => undefined);
  }
  if (!busy()) rest();
}

/* ---------- Thinking ---------- */

interface Job { view: BridgeThought; abort: AbortController; ended: number | null }
const jobs = new Map<string, Job>();
const KEPT_MS = 5 * 60_000;
/** The longest one step may take, on a processor with no graphics card to help it. */
const STEP_MS = 10 * 60_000;
/** On the processor it reads a few thousand words a minute at best: less is put in front of it. */
const SLOW_READS = 20_000;

const isOpen = (view: BridgeThought): boolean => view.state === 'starting' || view.state === 'thinking';
const busy = (): boolean => [...jobs.values()].some((job) => isOpen(job.view));
function jobOf(id: string): Job {
  const job = jobs.get(id);
  if (!job) throw new AppError('That request is not known here (any more).', { code: 'not-found', status: 404 });
  return job;
}

export async function think(raw: unknown): Promise<BridgeThought> {
  const asked = readAsk(raw);
  if (!asked) throw new AppError('That is not something Framely AI can be asked here.', { code: 'invalid-request', status: 400 });
  if (!(await added())) throw new AppError(`Add ${BRIDGE_MODEL.name} in Framely’s settings first.`, { code: 'model-missing', status: 409 });
  if (busy()) throw new AppError('Framely AI is already working on something in Framely Bridge. One at a time.', { code: 'busy', status: 429 });
  for (const [id, job] of jobs) if (job.ended && Date.now() - job.ended > KEPT_MS) jobs.delete(id);
  const job: Job = { view: { id: randomUUID(), state: 'starting', saying: '', answer: null, error: null }, abort: new AbortController(), ended: null };
  jobs.set(job.view.id, job);
  void work(job, asked);
  return { ...job.view };
}

async function work(job: Job, asked: BridgeAsk): Promise<void> {
  const { view, abort } = job;
  const limit = setTimeout(() => abort.abort(new Error('time')), STEP_MS);
  let now: Running | null = null;
  try {
    now = await awake();
    await now.ready;
    abort.signal.throwIfAborted();
    view.state = 'thinking';
    const reads = now.card ? BRIDGE_READS : SLOW_READS;
    // Some languages take many more tokens to the letter: if it doesn't fit, it is given less, once.
    const raw = (await answerFrom(now, job, asked, reads)) ?? (await answerFrom(now, job, asked, Math.round(reads / 2)));
    const answer = raw === null ? null : readThought(raw);
    if (!answer) throw new AppError('It couldn’t work that out. Try saying it another way.', { code: 'no-answer', status: 500 });
    view.answer = answer;
    view.saying = answer.text;
    view.state = 'complete';
  } catch (error) {
    if (view.state === 'cancelled') return;
    view.state = 'failed';
    view.error = abort.signal.aborted ? 'That took longer than ten minutes, so it was stopped. Try something shorter.' : error instanceof AppError ? error.message : now ? whyStopped(now) : 'The model would not start.';
  } finally {
    clearTimeout(limit);
    job.ended = Date.now();
    rest();
  }
}

/** One request to the program, with its key and the shape its answer is held to. */
function ask(now: Running, messages: Array<{ role: 'system' | 'user'; content: string }>, shape: Record<string, unknown>, most: number, signal: AbortSignal): Promise<Response> {
  return fetch(`http://127.0.0.1:${now.port}/v1/chat/completions`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${now.key}` },
    body: JSON.stringify({
      model: 'framely',
      messages,
      stream: true,
      temperature: 0.2,
      max_tokens: most,
      cache_prompt: true,
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: 'json_schema', json_schema: { name: 'step', strict: true, schema: shape } },
    }),
  });
}

/** One answer, as it is written. Null when what it was given doesn't fit what it holds. */
async function answerFrom(now: Running, job: Job, asked: BridgeAsk, reads: number): Promise<string | null> {
  const { system, user } = bridgeTurn(asked, reads);
  const response = await ask(now, [{ role: 'system', content: system }, { role: 'user', content: user }], asked.shape, BRIDGE_ANSWER, job.abort.signal);
  if (!response.ok || !response.body) {
    const said = await response.text().catch(() => '');
    if (response.status === 400 && /exceed|context/i.test(said)) return null;
    throw new AppError('The model couldn’t take that request.', { code: 'not-taken', status: 500 });
  }
  let raw = '';
  let line = '';
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    line += decoder.decode(value, { stream: true });
    const lines = line.split('\n');
    line = lines.pop() ?? '';
    for (const one of lines) {
      if (!one.startsWith('data: ') || one === 'data: [DONE]') continue;
      const part = JSON.parse(one.slice(6)) as { choices?: Array<{ delta?: { content?: string | null } }>; error?: unknown };
      if (part.error) throw new AppError('The model couldn’t finish that.', { code: 'not-finished', status: 500 });
      raw += part.choices?.[0]?.delta?.content ?? '';
    }
    job.view.saying = sayingSoFar(raw);
    if (runsAway(raw)) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return raw;
}

export const thought = (id: string): BridgeThought => ({ ...jobOf(id).view });

export function cancelThought(id: string): BridgeThought {
  const job = jobOf(id);
  if (isOpen(job.view)) {
    job.view.state = 'cancelled';
    job.abort.abort();
  }
  return { ...job.view };
}

/** Bridge is stopping: the model goes with it. */
export function endAssistant(): void {
  adding?.abort.abort();
  void letGo();
}
// However Bridge ends, if it has the chance to say so.
process.on('exit', () => { running?.child.kill(); });
