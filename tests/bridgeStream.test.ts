/**
 * `/bridge/jobs/:id/stream`: the page reads a direct job's file while the
 * Bridge is still writing it. What matters is not that bytes arrive but that
 * the wrong bytes never arrive as a finished file:
 *
 *   - only a job whose plan streams has a stream at all;
 *   - only bytes already on disk are sent, in order, as the file grows;
 *   - the response is completed only when the finished file is the one that
 *     was read, at exactly the length sent - and only then is the
 *     workspace cleaned;
 *   - a file that shrinks, a different final file, a cancel or a failure all
 *     abort the response instead, and the kept file still answers /result.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BRIDGE_REQUEST_HEADER } from '../shared/bridge.js';
import { planImport } from '../shared/importPlan.js';
import { _testJob } from '../server/services/bridge.js';

let server: http.Server;
let base = '';
const saved: Record<string, string | undefined> = {};
const ENV: Record<string, string> = {
  FRAMELY_RUNTIME: 'bridge',
  FRAMELY_ENV: 'development',
  FRAMELY_DATA_DIR: '',
  FRAMELY_BRIDGE_ORIGINS: 'https://framely.example',
};

const DIRECT = planImport([{ formatId: 't', ext: 'mp4', vcodec: 'h264', acodec: 'aac', protocol: 'https', width: 640, height: 360, fps: 30, bytes: null }], true);
const REMUX = planImport([{ formatId: 'v', ext: 'mp4', vcodec: 'h264', acodec: 'none', protocol: 'https', width: null, height: null, fps: null, bytes: null }, { formatId: 'a', ext: 'm4a', vcodec: 'none', acodec: 'aac', protocol: 'https', width: null, height: null, fps: null, bytes: null }], true);

interface Streamed {
  status: number;
  body: Buffer;
  /** True when the response ended normally; false when the Bridge aborted it. */
  complete: boolean;
}

/** Reads the stream as the page would: from the product's origin, with its header. */
function openStream(id: string): { done: Promise<Streamed>; received: () => number } {
  let received = 0;
  const done = new Promise<Streamed>((resolve) => {
    const url = new URL(base);
    const req = http.request({ host: url.hostname, port: url.port, path: `/bridge/jobs/${id}/stream`, headers: { Host: '127.0.0.1', Origin: 'https://framely.example', [BRIDGE_REQUEST_HEADER]: '1' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        received += chunk.length;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), complete: res.complete }));
      res.on('aborted', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), complete: false }));
      res.on('error', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), complete: false }));
    });
    req.on('error', () => resolve({ status: 0, body: Buffer.alloc(0), complete: false }));
    req.end();
  });
  return { done, received: () => received };
}

const until = async (check: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

function workspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'framely-stream-test-'));
}

beforeAll(async () => {
  for (const [key, value] of Object.entries(ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  const { resetBaseConfig } = await import('../server/lib/baseConfig.js');
  resetBaseConfig();
  const { createBridgeApp } = await import('../server/bridge/app.js');
  server = http.createServer(createBridgeApp());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('who gets a stream', () => {
  it('an unknown job, or one whose plan does not stream, has none', async () => {
    expect((await openStream('no-such-job').done).status).toBe(404);
    const dir = workspace();
    const file = path.join(dir, 'source.mp4');
    fs.writeFileSync(file, 'x');
    const job = _testJob(file, REMUX);
    // A remux is written by FFmpeg, which rewrites its header at the end: never read early.
    expect((await openStream(job.id).done).status).toBe(404);
    expect((await openStream('..%2F..%2Fetc%2Fpasswd').done).status).toBe(404);
  });
});

describe('a direct job, read as it is written', () => {
  it('sends the bytes as they land, finishes with the file, then cleans the workspace', async () => {
    const dir = workspace();
    const file = path.join(dir, 'source.mp4');
    const part = (n: number) => Buffer.alloc(256 * 1024, n);
    fs.writeFileSync(file, part(1));
    const job = _testJob(file, DIRECT);
    const stream = openStream(job.id);
    // Bytes arrive before the download is over.
    await until(() => stream.received() >= 256 * 1024);
    fs.appendFileSync(file, part(2));
    await until(() => stream.received() >= 512 * 1024);
    fs.appendFileSync(file, part(3));
    await job.complete();
    const result = await stream.done;
    expect(result.status).toBe(200);
    expect(result.complete).toBe(true);
    expect(result.body.equals(Buffer.concat([part(1), part(2), part(3)]))).toBe(true);
    // Verified and collected: nothing left on disk.
    await until(() => !fs.existsSync(dir));
  });

  it('aborts if the file shrinks under it (a restarted download), and keeps the file for /result', async () => {
    const dir = workspace();
    const file = path.join(dir, 'source.mp4');
    fs.writeFileSync(file, Buffer.alloc(300 * 1024, 7));
    const job = _testJob(file, DIRECT);
    const stream = openStream(job.id);
    await until(() => stream.received() >= 300 * 1024);
    fs.writeFileSync(file, Buffer.alloc(10, 8));
    const result = await stream.done;
    expect(result.complete).toBe(false);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('aborts if the finished file is not the one it was reading', async () => {
    const dir = workspace();
    const file = path.join(dir, 'source.mp4');
    const other = path.join(dir, 'editable.mp4');
    fs.writeFileSync(file, Buffer.alloc(64 * 1024, 1));
    fs.writeFileSync(other, Buffer.alloc(64 * 1024, 2));
    const job = _testJob(file, DIRECT);
    const stream = openStream(job.id);
    await until(() => stream.received() >= 64 * 1024);
    await job.complete(other);
    const result = await stream.done;
    expect(result.complete).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('aborts on cancel rather than leaving the page waiting', async () => {
    const dir = workspace();
    const file = path.join(dir, 'source.mp4');
    fs.writeFileSync(file, Buffer.alloc(32 * 1024, 1));
    const job = _testJob(file, DIRECT);
    const stream = openStream(job.id);
    await until(() => stream.received() >= 32 * 1024);
    const began = Date.now();
    job.cancel();
    const result = await stream.done;
    expect(result.complete).toBe(false);
    expect(Date.now() - began).toBeLessThan(2000);
  });
});
