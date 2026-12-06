/**
 * Child-process helpers.
 *
 * Every external tool is launched with an argument array and `shell: false`,
 * so nothing from a URL, title or filename is ever interpreted by a shell.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when stdout hit `stdoutLimit` and is therefore incomplete. */
  stdoutTruncated: boolean;
}

export interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Extra environment entries merged over `process.env`. */
  env?: Record<string, string>;
  /** Abort signal; aborting kills the process tree. */
  signal?: AbortSignal;
}

export interface StreamOptions extends RunOptions {
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Retain at most this many characters of stderr for error reporting. */
  stderrLimit?: number;
  /** Hard ceiling on buffered stdout, guarding against runaway output. */
  stdoutLimit?: number;
}

export interface ProcessHandle {
  readonly pid: number | undefined;
  readonly result: Promise<RunResult>;
  /** Terminates the process (and its children on Windows). */
  kill(): void;
}

const DEFAULT_STDERR_LIMIT = 64_000;
// yt-dlp's metadata JSON for a single video routinely runs past a megabyte
// (every subtitle track contributes several signed URLs), so stdout is kept
// whole up to a generous ceiling. Truncating it would corrupt the JSON.
const DEFAULT_STDOUT_LIMIT = 64 * 1024 * 1024;

export class ProcessError extends Error {
  constructor(
    message: string,
    readonly result: RunResult,
  ) {
    super(message);
    this.name = 'ProcessError';
  }
}

/** Runs a command to completion and buffers its output. */
export function run(
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return spawnProcess(command, args, options).result;
}

/**
 * Runs a command, delivering stdout/stderr a line at a time.
 * Both `\n` and `\r` terminate a line so carriage-return progress output
 * from yt-dlp and ffmpeg is reported live rather than buffered to the end.
 */
export function spawnProcess(
  command: string,
  args: readonly string[],
  options: StreamOptions = {},
): ProcessHandle {
  const stderrLimit = options.stderrLimit ?? DEFAULT_STDERR_LIMIT;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      shell: false,
      windowsHide: true,
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return {
      pid: undefined,
      result: Promise.reject(
        new ProcessError(`Could not start ${command}: ${message}`, {
          code: null,
          signal: null,
          stdout: '',
          stderr: message,
          timedOut: false,
          stdoutTruncated: false,
        }),
      ),
      kill: () => {},
    };
  }

  // Collected as chunks and joined once, so a large JSON payload does not cost
  // a fresh string allocation per data event.
  const stdoutChunks: string[] = [];
  let stdoutLength = 0;
  let stdoutTruncated = false;
  let stderr = '';
  let timedOut = false;
  let killed = false;

  const kill = () => {
    if (killed) return;
    killed = true;
    killProcessTree(child);
  };

  const timer =
    options.timeoutMs && options.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, options.timeoutMs)
      : null;

  const onAbort = () => kill();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  attachLineReader(child.stdout, (line) => {
    options.onStdoutLine?.(line);
  });
  attachLineReader(child.stderr, (line) => {
    options.onStderrLine?.(line);
  });

  const stdoutLimit = options.stdoutLimit ?? DEFAULT_STDOUT_LIMIT;
  child.stdout.on('data', (chunk: Buffer) => {
    // stdout is only buffered when nobody is streaming it, to keep memory flat
    // for long ffmpeg runs.
    if (options.onStdoutLine || stdoutTruncated) return;
    const text = chunk.toString();
    if (stdoutLength + text.length > stdoutLimit) {
      stdoutTruncated = true;
      return;
    }
    stdoutChunks.push(text);
    stdoutLength += text.length;
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = appendCapped(stderr, chunk.toString(), stderrLimit);
  });

  const result = new Promise<RunResult>((resolve, reject) => {
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      reject(
        new ProcessError(`Could not start ${command}: ${error.message}`, {
          code: null,
          signal: null,
          stdout: stdoutChunks.join(''),
          stderr: stderr || error.message,
          timedOut,
          stdoutTruncated,
        }),
      );
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        code,
        signal,
        stdout: stdoutChunks.join(''),
        stderr,
        timedOut,
        stdoutTruncated,
      });
    });
  });

  return { pid: child.pid, result, kill };
}

/** Runs a command and throws unless it exits 0. */
export async function runChecked(
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    throw new ProcessError(
      `${command} exited with code ${result.code ?? 'null'}`,
      result,
    );
  }
  return result;
}

function appendCapped(current: string, addition: string, limit: number): string {
  const next = current + addition;
  return next.length > limit ? next.slice(next.length - limit) : next;
}

function attachLineReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): void {
  let buffer = '';
  stream.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    // Progress output uses \r; regular logging uses \n. Split on either.
    const parts = buffer.split(/\r\n|\r|\n/);
    buffer = parts.pop() ?? '';
    for (const part of parts) {
      if (part.length > 0) onLine(part);
    }
  });
  stream.on('end', () => {
    if (buffer.length > 0) onLine(buffer);
    buffer = '';
  });
}

function killProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    // ffmpeg/yt-dlp spawn helpers; killing only the parent leaves them running.
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      }).on('error', () => child.kill('SIGKILL'));
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  child.kill('SIGTERM');
  setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, 3000).unref();
}
