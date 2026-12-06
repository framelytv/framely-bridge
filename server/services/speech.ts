/**
 * Speech-to-text in Framely Bridge (shared/speech.ts): optional, local, only when asked.
 *
 * - **The program**: whisper.cpp's `whisper-cli`, carried by the installer in `tools/whisper/` and verified with the rest
 *   of the installation. A development Bridge can name one with FRAMELY_WHISPER_CLI (a JSON array: the program and any
 *   fixed arguments before Framely's own).
 * - **The model**: never part of the installer. Downloaded only when the person adds speech-to-text (`installModel`),
 *   from the address pinned in shared/speech.ts, written to a `.part` file while its SHA-256 is computed, and kept only
 *   if both the size and the hash match. It lives in the Bridge's local (not roaming) data folder, outside the temporary
 *   workspace the Bridge clears at every start, until the person removes it.
 * - **A transcription**: the browser's WAV (16 kHz mono, checked) is written to the workspace, `whisper-cli` runs on it
 *   with fixed arguments (the model, the file, the language - auto or one of a known list - and its own JSON output),
 *   and its words become captions (`captionsFromWords`). One at a time; cancellable; the files removed afterwards.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import {
  captionsFromWords,
  isSpeechLanguage,
  isSpeechWav,
  MAX_SPEECH_INPUT_BYTES,
  SPEECH_MODELS,
  whisperWords,
  type SpeechModelId,
  type SpeechStatus,
  type TranscriptionJob,
  type TranscriptionResult,
} from '../../shared/speech.js';
import { AppError } from '../lib/errors.js';
import { spawnProcess } from '../lib/proc.js';

/* ---------- Where things are ---------- */

/** The models' folder: the Bridge's local data (FRAMELY_SPEECH_DIR overrides, for tests). */
export function speechDir(): string {
  const explicit = (process.env.FRAMELY_SPEECH_DIR ?? '').trim();
  if (explicit) return path.resolve(explicit);
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'Framely Bridge', 'speech');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Framely Bridge', 'speech');
  return path.join(process.env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), 'framely-bridge', 'speech');
}

/** The program and any fixed leading arguments, or null when this Bridge has no Whisper. */
export function whisperCommand(): { command: string; args: string[] } | null {
  const override = (process.env.FRAMELY_WHISPER_CLI ?? '').trim();
  if (override) {
    try {
      const parsed = JSON.parse(override) as unknown;
      if (Array.isArray(parsed) && parsed.length && parsed.every((part) => typeof part === 'string')) return { command: parsed[0] as string, args: parsed.slice(1) as string[] };
    } catch {
      return null;
    }
    return null;
  }
  const tools = (process.env.FRAMELY_BRIDGE_TOOLS ?? '').trim();
  if (!tools) return null;
  const program = path.join(tools, 'whisper', process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli');
  return existsSync(program) ? { command: program, args: [] } : null;
}

/** The pinned models, as a test may replace them (FRAMELY_SPEECH_MODELS: JSON, honoured only under NODE_ENV=test). */
function models(): typeof SPEECH_MODELS {
  if (process.env.NODE_ENV === 'test' && process.env.FRAMELY_SPEECH_MODELS) return JSON.parse(process.env.FRAMELY_SPEECH_MODELS) as typeof SPEECH_MODELS;
  return SPEECH_MODELS;
}

const modelOf = (id: string) => models().find((model) => model.id === id) ?? null;
const modelPath = (file: string): string => path.join(speechDir(), file);

/* ---------- The models ---------- */

let installing: { model: SpeechModelId; receivedBytes: number; totalBytes: number; abort: AbortController } | null = null;
let installError: string | null = null;

export async function speechStatus(): Promise<SpeechStatus> {
  const program = whisperCommand();
  const states = await Promise.all(models().map(async (model) => {
    const stat = await fs.stat(modelPath(model.file)).catch(() => null);
    return { id: model.id, name: model.name, summary: model.summary, bytes: model.bytes, installed: Boolean(stat && stat.size === model.bytes) };
  }));
  const error = installError;
  installError = null;
  return {
    available: program !== null,
    reason: program ? null : 'This Framely Bridge does not include speech-to-text. Update it to the latest version.',
    models: states,
    installing: installing ? { model: installing.model, receivedBytes: installing.receivedBytes, totalBytes: installing.totalBytes } : null,
    installError: error,
  };
}

/**
 * Downloads one model, asked for by the person: streamed to a `.part` file with its SHA-256 computed on the way, kept
 * only when its size and hash are the pinned ones. Returns once started; progress is in `speechStatus`.
 */
export async function installModel(id: string): Promise<void> {
  const model = modelOf(id);
  if (!model) throw new AppError('There is no such speech model.', { code: 'invalid-request', status: 400 });
  if (!whisperCommand()) throw new AppError('This Framely Bridge does not include speech-to-text. Update it to the latest version.', { code: 'not-available', status: 404 });
  if (installing) throw new AppError('A speech model is already being added.', { code: 'busy', status: 429 });
  await fs.mkdir(speechDir(), { recursive: true });
  const abort = new AbortController();
  installing = { model: model.id, receivedBytes: 0, totalBytes: model.bytes, abort };
  installError = null;
  const part = modelPath(`${model.file}.part`);
  void (async () => {
    try {
      const response = await fetch(model.url, { redirect: 'follow', signal: abort.signal });
      if (!response.ok || !response.body) throw new Error(`The download answered ${response.status}.`);
      const hash = createHash('sha256');
      const out = createWriteStream(part, { flags: 'w' });
      let received = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (received > model.bytes) throw new Error('The download is larger than the model should be.');
        hash.update(value);
        if (installing) installing.receivedBytes = received;
        if (!out.write(value)) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
      }
      await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
      if (received !== model.bytes) throw new Error(`The download stopped at ${received} of ${model.bytes} bytes.`);
      const actual = hash.digest('hex');
      if (actual !== model.sha256) throw new Error('The downloaded model does not match its pinned SHA-256, so it was not kept.');
      await fs.rename(part, modelPath(model.file));
    } catch (error) {
      await fs.rm(part, { force: true }).catch(() => undefined);
      installError = abort.signal.aborted ? 'Adding the speech model was stopped.' : `The speech model could not be added: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      installing = null;
    }
  })();
}

export function cancelModelInstall(): void {
  installing?.abort.abort();
}

export async function removeModel(id: string): Promise<void> {
  const model = modelOf(id);
  if (!model) throw new AppError('There is no such speech model.', { code: 'invalid-request', status: 400 });
  if (installing?.model === model.id) cancelModelInstall();
  await fs.rm(modelPath(model.file), { force: true });
}

/* ---------- Transcriptions ---------- */

interface Job extends TranscriptionJob {
  model: SpeechModelId;
  result: TranscriptionResult | null;
  abort: AbortController;
  dir: string;
  finishedAt: number | null;
}

const jobs = new Map<string, Job>();
const JOB_TTL_MS = 30 * 60_000;
/** Given up when nothing arrives for this long while the WAV is being received. */
const IDLE_MS = 2 * 60_000;

const publicJob = (job: Job): TranscriptionJob => ({ id: job.id, status: job.status, progress: job.progress, error: job.error });

export function transcriptionJob(id: string): TranscriptionJob {
  const job = jobs.get(id);
  if (!job) throw new AppError('That transcription is not known here (it may have finished long ago).', { code: 'not-found', status: 404 });
  return publicJob(job);
}

export function transcriptionResult(id: string): TranscriptionResult {
  const job = jobs.get(id);
  if (!job) throw new AppError('That transcription is not known here.', { code: 'not-found', status: 404 });
  if (job.status !== 'complete' || !job.result) throw new AppError('That transcription has not finished.', { code: 'not-ready', status: 409 });
  return job.result;
}

export function cancelTranscription(id: string): TranscriptionJob {
  const job = jobs.get(id);
  if (!job) throw new AppError('That transcription is not known here.', { code: 'not-found', status: 404 });
  if (job.status === 'queued' || job.status === 'transcribing') {
    job.abort.abort();
    job.status = 'cancelled';
    job.finishedAt = Date.now();
  }
  return publicJob(job);
}

function sweep(): void {
  const now = Date.now();
  for (const [id, job] of jobs) if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
}

/** Whisper's arguments: nothing but the model, the file, the language (checked) and the thread count varies. */
export function whisperArgs(model: string, wav: string, outBase: string, language: string, threads: number): string[] {
  return ['-m', model, '-f', wav, '-l', language, '-t', String(threads), '-oj', '-ojf', '-of', outBase, '-pp', '-np'];
}

/**
 * Starts transcribing the WAV read from `input` (a request body): it is received in full first (so the request can be
 * answered), then Whisper runs in the background. Returns the job.
 */
export async function startTranscription(input: Readable, options: { model: string; language: string; declaredBytes: number; workspace: string }): Promise<TranscriptionJob> {
  sweep();
  const program = whisperCommand();
  if (!program) throw new AppError('This Framely Bridge does not include speech-to-text. Update it to the latest version.', { code: 'not-available', status: 404 });
  const model = modelOf(options.model);
  if (!model) throw new AppError('There is no such speech model.', { code: 'invalid-request', status: 400 });
  if (!isSpeechLanguage(options.language)) throw new AppError('That language is not one Framely offers for speech-to-text.', { code: 'invalid-request', status: 400 });
  const stat = await fs.stat(modelPath(model.file)).catch(() => null);
  if (!stat || stat.size !== model.bytes) throw new AppError(`Add the ${model.name} speech model in Framely first.`, { code: 'model-missing', status: 409 });
  if (options.declaredBytes > MAX_SPEECH_INPUT_BYTES) throw new AppError('That sound is too long to transcribe in one go here (six hours at most).', { code: 'too-large', status: 413 });
  if ([...jobs.values()].some((job) => job.status === 'queued' || job.status === 'transcribing')) throw new AppError('Framely Bridge is already transcribing. Try again when it has finished.', { code: 'busy', status: 429 });

  const id = randomUUID();
  const dir = path.join(options.workspace, `speech-${id}`);
  await fs.mkdir(dir, { recursive: true });
  const wav = path.join(dir, 'audio.wav');
  await receiveWav(input, wav).catch(async (error: unknown) => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  });
  const job: Job = { id, status: 'transcribing', progress: 0, error: null, model: model.id, result: null, abort: new AbortController(), dir, finishedAt: null };
  jobs.set(id, job);
  void runWhisper(job, program, modelPath(model.file), wav, options.language);
  return publicJob(job);
}

function receiveWav(input: Readable, file: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const out = createWriteStream(file, { flags: 'wx' });
    let bytes = 0;
    let head = Buffer.alloc(0);
    let checked = false;
    let failed = false;
    let timer = setTimeout(() => undefined, 0);
    const fail = (error: AppError): void => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      input.unpipe?.();
      input.resume();
      out.destroy();
      reject(error);
    };
    const moved = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new AppError('The sound stopped arriving part way.', { code: 'timeout', status: 504 })), IDLE_MS);
    };
    moved();
    out.on('error', () => fail(new AppError('Framely Bridge could not write the sound (is the disk full?).', { code: 'write-failed', status: 500 })));
    input.on('data', (chunk: Buffer) => {
      if (failed) return;
      bytes += chunk.length;
      moved();
      if (bytes > MAX_SPEECH_INPUT_BYTES) return fail(new AppError('That sound is too long to transcribe in one go here (six hours at most).', { code: 'too-large', status: 413 }));
      if (!checked) {
        head = Buffer.concat([head, chunk]);
        if (head.length < 44) return;
        checked = true;
        if (!isSpeechWav(head)) return fail(new AppError('Send the sound as 16 kHz mono 16-bit WAV.', { code: 'unsupported-type', status: 415 }));
        if (!out.write(head)) input.pause();
        return;
      }
      if (!out.write(chunk)) input.pause();
    });
    out.on('drain', () => input.resume());
    input.on('error', () => fail(new AppError('The sound did not arrive whole.', { code: 'upload-failed', status: 400 })));
    input.on('end', () => {
      if (failed) return;
      clearTimeout(timer);
      if (!checked) return fail(new AppError('Send the sound as 16 kHz mono 16-bit WAV.', { code: 'unsupported-type', status: 415 }));
      out.end(() => resolve());
    });
  });
}

async function runWhisper(job: Job, program: { command: string; args: string[] }, model: string, wav: string, language: string): Promise<void> {
  const outBase = path.join(job.dir, 'words');
  let outcome: () => void = () => undefined;
  const threads = Math.max(1, Math.min(8, os.cpus().length - 1));
  try {
    const handle = spawnProcess(program.command, [...program.args, ...whisperArgs(model, wav, outBase, language, threads)], {
      signal: job.abort.signal,
      // Linux builds keep their libraries beside the program.
      env: process.platform === 'linux' ? { LD_LIBRARY_PATH: path.dirname(program.command) } : undefined,
      onStderrLine: (line) => {
        const match = /progress\s*=\s*(\d+)%/.exec(line);
        if (match) job.progress = Math.min(0.99, Number(match[1]) / 100);
      },
    });
    await handle.result;
    if (job.status === 'cancelled') return;
    const json = JSON.parse(await fs.readFile(`${outBase}.json`, 'utf8')) as unknown;
    const { language: heard, words } = whisperWords(json);
    const result = { language: heard ?? (language === 'auto' ? null : language), model: job.model, cues: captionsFromWords(words) };
    outcome = () => {
      job.result = result;
      job.status = 'complete';
      job.progress = 1;
    };
  } catch (error) {
    const message = `Whisper could not transcribe this sound${error instanceof Error && error.message ? `: ${error.message.slice(0, 300)}` : '.'}`;
    outcome = () => {
      job.status = 'failed';
      job.error = message;
    };
  } finally {
    // The job is said to be over only once its files are gone: a page that sees it finished never finds them.
    await fs.rm(job.dir, { recursive: true, force: true }).catch(() => undefined);
    job.finishedAt = Date.now();
    if (job.status !== 'cancelled') outcome();
  }
}

/** For tests: forget every job. */
export function _resetSpeech(): void {
  for (const job of jobs.values()) job.abort.abort();
  jobs.clear();
  installing = null;
  installError = null;
}

