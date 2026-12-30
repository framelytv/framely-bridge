/**
 * Local sound engines in Framely Bridge, with a stand-in program and small files in place of the real ones (neither
 * model is fetched or run here): off until added; added only when asked, kept only if size and SHA-256 match, picked up
 * where it was left; files the person brings checked and left where they are; a brief turned into single arguments;
 * one sound at a time, stopped when asked; removed whole; only ever for the product's own page.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BRIDGE_REQUEST_HEADER, BRIDGE_ROUTES } from '../shared/bridge.js';
import { engineBytes, ENGINES, readBrief, type EngineJob, type EnginesStatus } from '../shared/engines.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'https://framely.tv';
const model = Buffer.alloc(300_000, 'model');
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

let dir: string;
let server: http.Server;
let files: http.Server;
let port = 0;
const ranges: Array<string | undefined> = [];
let cutAt = 0;
let hold = false;

async function ask(method: 'GET' | 'POST', route: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown>; bytes: Buffer }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { Origin: ORIGIN, [BRIDGE_REQUEST_HEADER]: '1', 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(20_000) });
  const bytes = Buffer.from(await response.arrayBuffer());
  let json = {};
  try { json = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>; } catch { /* a sound */ }
  return { status: response.status, json, bytes };
}
async function until<T>(look: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 400; i += 1) {
    const value = await look();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('It never came.');
}
const status = async (id: string) => ((await ask('GET', BRIDGE_ROUTES.engines)).json as unknown as EnginesStatus).engines.find((one) => one.id === id)!;
const add = async (id: string) => {
  await ask('POST', BRIDGE_ROUTES.engineInstall(id), {});
  return until(() => status(id), (now) => now.state !== 'installing');
};

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-engines-'));
  files = http.createServer((req, res) => {
    ranges.push(req.headers.range);
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
    const whole = req.url === '/wrong' ? Buffer.alloc(model.length, 'other') : model;
    res.writeHead(from ? 206 : 200, { 'Content-Length': whole.length - from });
    if (hold) return void res.write(whole.subarray(0, 1000));
    if (cutAt) {
      const until = cutAt;
      cutAt = 0;
      res.write(whole.subarray(from, until), () => setTimeout(() => res.destroy(), 50));
    } else res.end(whole.subarray(from));
  });
  await new Promise<void>((resolve) => files.listen(0, '127.0.0.1', resolve));
  const at = `http://127.0.0.1:${(files.address() as { port: number }).port}`;
  const own = path.join(dir, 'own');
  fs.mkdirSync(own);
  const names = ['x-dit-1.gguf', 'x-oobleck-1.gguf', 't5-1.gguf'];
  for (const name of names) fs.writeFileSync(path.join(own, name), name);
  Object.assign(process.env, {
    FRAMELY_ENV: 'test',
    FRAMELY_BRIDGE_ORIGINS: ORIGIN,
    FRAMELY_ENGINES_DIR: path.join(dir, 'engines'),
    FRAMELY_ENGINE_STANDIN: JSON.stringify([process.execPath, path.join(here, 'fixtures', 'fake-engine.mjs')]),
    FRAMELY_ENGINE_TEST_FOLDER: own,
    FAKE_ENGINE_NOTES: dir,
    FRAMELY_ENGINE_PINS: JSON.stringify({
      'ace-step': { downloads: [{ file: 'model.gguf', kind: 'model', url: `${at}/model`, bytes: model.length, sha256: sha(model) }] },
      'stable-audio-open-small': { downloads: [{ file: 'small.gguf', kind: 'model', url: `${at}/wrong`, bytes: model.length, sha256: sha(model) }], own: { page: 'https://example.com', files: names.map((name) => ({ file: name, bytes: name.length, sha256: sha(Buffer.from(name)) })) } },
    }),
  });
  const { createBridgeApp } = await import('../server/bridge/app.js');
  server = http.createServer(createBridgeApp());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  (await import('../server/services/engines.js')).endEngines();
  for (const one of [server, files]) {
    one.closeAllConnections();
    await new Promise((resolve) => one.close(resolve));
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('what an engine is, and may be asked', () => {
  it('pins every file to one version, by https, size and SHA-256', () => {
    for (const engine of ENGINES) {
      expect(engine.downloads.length).toBeGreaterThan(0);
      for (const one of engine.downloads) {
        expect(one.url).toMatch(/^https:\/\/(github\.com\/[^/]+\/[^/]+\/releases\/download\/v|huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\/)/);
        expect(one.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(one.file).toMatch(/^[\w.-]+$/);
      }
      expect(engineBytes(engine)).toBeGreaterThan(1e6);
    }
    // Stable Audio's own model is never fetched for anybody.
    expect(ENGINES.find((one) => one.id === 'stable-audio-open-small')!.downloads.every((one) => one.kind === 'program')).toBe(true);
  });

  it('reads a brief: words, seconds, a seed; nothing else', () => {
    expect(readBrief({ engine: 'ace-step', text: ' slow\npiano ', seconds: 30.4 })).toEqual({ ok: true, brief: { engine: 'ace-step', text: 'slow piano', seconds: 30, seed: null, lyrics: '' } });
    for (const bad of [null, {}, { engine: 'other', text: 'a', seconds: 30 }, { engine: 'ace-step', text: '', seconds: 30 }, { engine: 'ace-step', text: 'a', seconds: 3000 }, { engine: 'ace-step', text: 'a', seconds: 30, seed: 1.5 }, { engine: 'ace-step', text: 'a', seconds: 30, out: 'C:\\x' }, { engine: 'ace-step', text: 'a'.repeat(700), seconds: 30 }, { engine: 'stable-audio-open-small', text: 'a', seconds: 5, lyrics: 'la' }]) expect(readBrief(bad).ok).toBe(false);
  });
});

describe('engines in Bridge', () => {
  it('has them, off, and calls a stand-in a stand-in', async () => {
    expect(((await ask('GET', BRIDGE_ROUTES.capabilities)).json as { features: string[] }).features).toContain('engines');
    expect(await status('ace-step')).toMatchObject({ state: 'absent', experimental: true, standIn: true, usedBytes: 0 });
    expect((await ask('POST', BRIDGE_ROUTES.engineMake, { engine: 'ace-step', text: 'piano', seconds: 10 })).status).toBe(409);
  });

  it('is only for the product’s own page', async () => {
    expect((await ask('POST', BRIDGE_ROUTES.engineInstall('ace-step'), {}, { Origin: 'https://example.com' })).status).toBe(403);
  });

  it('adds one when asked, carrying on from where a dropped line left it', async () => {
    cutAt = 120_000;
    ranges.length = 0;
    expect(await add('ace-step')).toMatchObject({ state: 'ready', problem: null });
    expect(ranges[0]).toBeUndefined();
    expect(ranges[1]).toMatch(/^bytes=[1-9]\d*-$/);
    expect(sha(fs.readFileSync(path.join(dir, 'engines', 'ace-step', 'model', 'model.gguf')))).toBe(sha(model));
  });

  it('keeps nothing that is not the file it expects', async () => {
    const now = await add('stable-audio-open-small');
    expect(now.state).toBe('absent');
    expect(now.problem).toContain('not the file Framely expects');
    expect(fs.readdirSync(path.join(dir, 'engines', 'stable-audio-open-small', 'model'))).toEqual([]);
    expect((await status('stable-audio-open-small')).problem).toBeNull();
  });

  it('makes a sound from a brief, its words one argument and never an option', async () => {
    const { job } = (await ask('POST', BRIDGE_ROUTES.engineMake, { engine: 'ace-step', text: '--out C:\\x "piano" & calc', seconds: 10, seed: 7 })).json as { job: EngineJob };
    expect(job).toMatchObject({ status: 'making', seed: 7, seconds: 10, standIn: true });
    expect((await ask('POST', BRIDGE_ROUTES.engineMake, { engine: 'ace-step', text: 'another', seconds: 10 })).status).toBe(429);
    const done = await until(async () => (await ask('GET', BRIDGE_ROUTES.engineJob(job.id))).json.job as EngineJob, (now) => now.status !== 'making');
    expect(done).toMatchObject({ status: 'complete', error: null });
    const sound = await ask('GET', BRIDGE_ROUTES.engineJobResult(job.id));
    expect(sound.bytes.toString('latin1', 0, 4)).toBe('RIFF');
    expect(sound.bytes.length).toBe(44 + 10 * 48_000 * 4);
    const args = JSON.parse(fs.readFileSync(path.join(dir, 'last-args.json'), 'utf8')) as string[];
    expect(args[args.indexOf('--text') + 1]).toBe('out C:\\x "piano" & calc');
    expect(args.filter((part) => part === '--out')).toHaveLength(1);
    expect(args[args.indexOf('--lyrics') + 1]).toBe('[Instrumental]');
  });

  it('says what went wrong, and stops when asked', async () => {
    const start = async (text: string): Promise<EngineJob> => (await ask('POST', BRIDGE_ROUTES.engineMake, { engine: 'ace-step', text, seconds: 10 })).json.job as EngineJob;
    const look = async (id: string): Promise<EngineJob> => (await ask('GET', BRIDGE_ROUTES.engineJob(id))).json.job as EngineJob;
    const failing = await start('fail');
    expect((await until(() => look(failing.id), (now) => now.status !== 'making')).error).toBe('ACE-Step 1.5 could not make that. This computer ran out of memory for it. Try fewer seconds, or close other programs.');
    const slow = await start('slow');
    await ask('POST', BRIDGE_ROUTES.engineJobCancel(slow.id), {});
    expect((await look(slow.id)).status).toBe('cancelled');
    expect((await ask('GET', BRIDGE_ROUTES.engineJobResult(slow.id))).status).toBe(409);
  });

  it('checks files the person brings, and leaves them where they are when the engine goes', async () => {
    const pins = JSON.parse(process.env.FRAMELY_ENGINE_PINS!) as Record<string, { downloads: Array<{ url: string }> }>;
    pins['stable-audio-open-small']!.downloads[0]!.url = pins['ace-step']!.downloads[0]!.url;
    process.env.FRAMELY_ENGINE_PINS = JSON.stringify(pins);
    const id = 'stable-audio-open-small';
    expect((await add(id)).state).toBe('needs-files');
    const one = path.join(dir, 'own', 't5-1.gguf');
    fs.writeFileSync(one, 't5-2.gguf');
    expect(((await ask('POST', BRIDGE_ROUTES.engineFiles(id), {})).json.error as { code: string }).code).toBe('file-wrong');
    fs.writeFileSync(one, 't5-1.gguf');
    await ask('POST', BRIDGE_ROUTES.engineFiles(id), {});
    expect((await status(id)).state).toBe('ready');
    await ask('POST', BRIDGE_ROUTES.engineRemove(id), {});
    expect((await status(id)).state).toBe('absent');
    expect(fs.existsSync(path.join(dir, 'engines', id))).toBe(false);
    expect(fs.existsSync(one)).toBe(true);
  });

  it('leaves nothing behind when adding is stopped', async () => {
    await ask('POST', BRIDGE_ROUTES.engineRemove('ace-step'), {});
    hold = true;
    await ask('POST', BRIDGE_ROUTES.engineInstall('ace-step'), {});
    await until(() => status('ace-step'), (now) => (now.installing?.receivedBytes ?? 0) > 0);
    await ask('POST', BRIDGE_ROUTES.engineInstallCancel('ace-step'), {});
    hold = false;
    expect(await status('ace-step')).toMatchObject({ state: 'absent', problem: null });
    expect(fs.existsSync(path.join(dir, 'engines', 'ace-step'))).toBe(false);
  });
});
