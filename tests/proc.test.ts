/**
 * Process helper behaviour. The large-stdout case is a regression test: yt-dlp's
 * metadata JSON for a single video easily exceeds 64 KB, and buffering only the
 * tail of it produced unparseable JSON.
 */

import { describe, expect, it } from 'vitest';
import { run, spawnProcess } from '../server/lib/proc.js';

const NODE = process.execPath;

describe('run', () => {
  it('captures stdout in full, well past the stderr cap', async () => {
    // The payload is built inside the child: a 500 KB argument would exceed
    // the operating system's command-line length limit.
    const script =
      "process.stdout.write(JSON.stringify({ blob: 'x'.repeat(500000), tail: 'END' }))";

    const result = await run(NODE, ['-e', script]);

    expect(result.code).toBe(0);
    expect(result.stdoutTruncated).toBe(false);
    expect(result.stdout.length).toBeGreaterThan(500_000);
    // The whole point: the captured output is still valid JSON, not a tail
    // fragment that happens to look like text.
    const parsed = JSON.parse(result.stdout) as { blob: string; tail: string };
    expect(parsed.blob.length).toBe(500_000);
    expect(parsed.tail).toBe('END');
  });

  it('flags stdout that exceeds the configured ceiling instead of silently cutting it', async () => {
    const handle = spawnProcess(NODE, ['-e', "process.stdout.write('y'.repeat(200000))"], {
      stdoutLimit: 1000,
    });
    const result = await handle.result;
    expect(result.stdoutTruncated).toBe(true);
  });

  it('keeps the tail of stderr, where failures are reported', async () => {
    const script = "console.error('a'.repeat(100000)); console.error('FINAL LINE');";
    const result = await run(NODE, ['-e', script]);
    expect(result.stderr).toContain('FINAL LINE');
  });

  it('reports a non-zero exit code rather than throwing', async () => {
    const result = await run(NODE, ['-e', 'process.exit(3)']);
    expect(result.code).toBe(3);
  });

  it('rejects when the executable does not exist', async () => {
    await expect(run('definitely-not-a-real-binary-xyz', ['--version'])).rejects.toThrow(
      /could not start/i,
    );
  });

  it('passes arguments without a shell, so metacharacters stay literal', async () => {
    const result = await run(NODE, ['-e', 'process.stdout.write(process.argv[1])', 'a && b | c']);
    expect(result.stdout).toBe('a && b | c');
  });

  it('times out and kills a hung process', async () => {
    const result = await run(NODE, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 400 });
    expect(result.timedOut).toBe(true);
  }, 20_000);

  it('kills the process when its abort signal fires', async () => {
    const controller = new AbortController();
    const handle = spawnProcess(NODE, ['-e', 'setTimeout(() => {}, 60000)'], {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    const result = await handle.result;
    expect(result.code).not.toBe(0);
  }, 20_000);
});

describe('line streaming', () => {
  it('delivers stdout a line at a time, splitting on newline and carriage return', async () => {
    const script = "process.stdout.write('one\\ntwo\\rthree\\r\\nfour')";
    const lines: string[] = [];
    const handle = spawnProcess(NODE, ['-e', script], {
      onStdoutLine: (line) => lines.push(line),
    });
    await handle.result;
    expect(lines).toEqual(['one', 'two', 'three', 'four']);
  });
});
