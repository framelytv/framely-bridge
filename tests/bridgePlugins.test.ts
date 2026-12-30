/**
 * VST 3 plugins in Framely Bridge, with a stand-in for its plugin program: found only when asked, instruments and files
 * that won't open left out; never used before the person allows that one; a sound put through and handed back, its
 * settings carried; a window's changes kept as they are made; one that crashes set aside, said so, and tried again only
 * when asked; one replaced since it was allowed not used; and nothing for any other website, nor any path said or taken.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BRIDGE_REQUEST_HEADER, BRIDGE_ROUTES } from '../shared/bridge.js';
import { isPluginWav, readSetting, type PluginDescription, type PluginJob, type PluginsStatus, type PluginWindow } from '../shared/plugins.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'https://framely.tv';
const id = (letter: string): string => `vst3-${letter.repeat(32)}`;

let dir: string;
let server: http.Server;
let port = 0;

function wav(samples: number[]): Buffer {
  const out = Buffer.alloc(44 + samples.length * 8);
  out.write('RIFF', 0); out.writeUInt32LE(36 + samples.length * 8, 4); out.write('WAVEfmt ', 8); out.writeUInt32LE(16, 16);
  out.writeUInt16LE(3, 20); out.writeUInt16LE(2, 22); out.writeUInt32LE(48_000, 24); out.writeUInt32LE(48_000 * 8, 28); out.writeUInt16LE(8, 32); out.writeUInt16LE(32, 34);
  out.write('data', 36); out.writeUInt32LE(samples.length * 8, 40);
  samples.forEach((value, i) => { out.writeFloatLE(value, 44 + i * 8); out.writeFloatLE(-value, 48 + i * 8); });
  return out;
}

async function ask(method: 'GET' | 'POST', route: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown>; bytes: Buffer }> {
  const raw = Buffer.isBuffer(body) ? body : body === undefined ? undefined : JSON.stringify(body);
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, ...(raw === undefined ? {} : { body: raw as BodyInit }), headers: { Origin: ORIGIN, [BRIDGE_REQUEST_HEADER]: '1', 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(20_000) });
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
const status = async (): Promise<PluginsStatus> => (await ask('GET', BRIDGE_ROUTES.plugins)).json as unknown as PluginsStatus;
const code = (answer: { json: Record<string, unknown> }): string => (answer.json.error as { code: string }).code;
async function through(plugin: string, sound: Buffer, setting: Record<string, unknown> = {}): Promise<PluginJob> {
  const ordered = await ask('POST', BRIDGE_ROUTES.pluginJobs, { plugin, at: 0, bpm: 120, tailSeconds: 1, ...setting });
  expect(ordered.status).toBe(202);
  const job = ordered.json.job as PluginJob;
  expect((await ask('POST', BRIDGE_ROUTES.pluginJob(job.id, 'sound'), sound, { 'Content-Type': 'audio/wav' })).status).toBe(202);
  return until(async () => (await ask('GET', BRIDGE_ROUTES.pluginJob(job.id))).json.job as PluginJob, (now) => now.status !== 'waiting' && now.status !== 'working');
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-plugins-'));
  const vst = path.join(dir, 'vst3');
  fs.mkdirSync(path.join(vst, 'Maker', 'Gain.vst3', 'Contents', 'x86_64-win'), { recursive: true });
  fs.writeFileSync(path.join(vst, 'Maker', 'Gain.vst3', 'Contents', 'x86_64-win', 'Gain.vst3'), 'gain');
  for (const kind of ['synth', 'crash', 'big', 'broken']) fs.writeFileSync(path.join(vst, `${kind}.vst3`), kind);
  fs.writeFileSync(path.join(vst, 'readme.txt'), 'not a plugin');
  Object.assign(process.env, { FRAMELY_ENV: 'test', FRAMELY_BRIDGE_ORIGINS: ORIGIN, FRAMELY_VST_HOST: JSON.stringify([process.execPath, path.join(here, 'fixtures', 'fake-vst-host.mjs')]), FRAMELY_VST3_DIRS: vst, FRAMELY_PLUGINS_DIR: path.join(dir, 'data'), FAKE_VST_NOTES: dir });
  const { createBridgeApp } = await import('../server/bridge/app.js');
  server = http.createServer(createBridgeApp());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  (await import('../server/services/plugins.js'))._resetPlugins();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('what a page may say about a plugin', () => {
  it('takes settings by number from 0 to 1, and a kept state by its hash; nothing else', () => {
    expect(readSetting({ params: { 1: 0.5 } })).toEqual({ state: null, params: { 1: 0.5 } });
    for (const bad of [null, { state: '../../x' }, { params: { a: 1 } }, { params: { 1: 2 } }, { params: { 1: '0' } }, { params: { 99999999999: 0 } }, { params: [] }, { params: { 1: Number.NaN } }]) expect(readSetting(bad)).toBeNull();
    expect(readSetting({ params: Object.fromEntries(Array.from({ length: 600 }, (_, i) => [i, 0])) })).toBeNull();
  });
  it('knows the one kind of WAV it sends', () => {
    expect(isPluginWav(wav([0]))).toBe(true);
    const mono = wav([0]);
    mono.writeUInt16LE(1, 22);
    expect(isPluginWav(mono)).toBe(false);
  });
});

describe('plugins in Bridge', () => {
  it('says it can, and has found nothing until it is asked to look', async () => {
    const capabilities = (await ask('GET', BRIDGE_ROUTES.capabilities)).json as { features: string[] };
    expect(capabilities.features).toContain('plugins');
    expect(await status()).toMatchObject({ available: true, lookedAt: null, plugins: [] });
  });

  it('is only for the product’s own page', async () => {
    expect((await ask('GET', BRIDGE_ROUTES.plugins, undefined, { Origin: 'https://example.com' })).status).toBe(403);
    expect((await ask('POST', BRIDGE_ROUTES.pluginsLook, {}, { Origin: 'https://example.com' })).status).toBe(403);
  });

  it('looks through the folders: effects by name, instruments and broken files counted, never a path', async () => {
    await ask('POST', BRIDGE_ROUTES.pluginsLook, {});
    const found = await until(status, (now) => now.lookedAt !== null && !now.looking);
    expect(found.plugins.map((one) => [one.id, one.name, one.kinds, one.standing])).toEqual([[id('e'), 'Test big', 'Dynamics', 'new'], [id('c'), 'Test crash', 'Dynamics', 'new'], [id('a'), 'Test gain', 'Dynamics', 'new']]);
    expect([found.instruments, found.wouldNotOpen]).toEqual([1, 1]);
    expect(JSON.stringify(found)).not.toMatch(/[\\/]|\.vst3/);
  });

  it('uses none before the person has allowed it, and never one it does not have', async () => {
    expect(code(await ask('POST', BRIDGE_ROUTES.plugin(id('a'), 'describe'), {}))).toBe('plugin-not-allowed');
    expect(code(await ask('POST', BRIDGE_ROUTES.pluginJobs, { plugin: id('a') }))).toBe('plugin-not-allowed');
    expect(code(await ask('POST', BRIDGE_ROUTES.plugin(id('b'), 'allow'), { allowed: true }))).toBe('plugin-missing');
    expect(code(await ask('POST', BRIDGE_ROUTES.plugin('C:\\x.vst3', 'allow'), { allowed: true }))).toBe('invalid-request');
    await ask('POST', BRIDGE_ROUTES.plugin(id('a'), 'allow'), { allowed: true });
    expect((await status()).plugins.find((one) => one.id === id('a'))!.standing).toBe('allowed');
  });

  it('says what it can be set to, in its own words', async () => {
    const { plugin } = (await ask('POST', BRIDGE_ROUTES.plugin(id('a'), 'describe'), { params: { 1: 0.75 } })).json as unknown as { plugin: PluginDescription };
    expect(plugin).toMatchObject({ name: 'Test gain', window: true, params: [{ id: 1, name: 'Level', value: 0.75, text: '1.50 x' }] });
  });

  it('puts a sound through it and hands it back, with fixed arguments and nothing of Bridge’s told to it', async () => {
    const job = await through(id('a'), wav([0.5, 0.25, -0.5]), { params: { 1: 0.25 }, at: 4800, bpm: 90 });
    expect(job).toMatchObject({ status: 'complete', progress: 1, result: { frames: 3, mended: 0 } });
    const back = await ask('GET', BRIDGE_ROUTES.pluginJob(job.id, 'result'));
    expect([0, 1, 2].map((i) => back.bytes.readFloatLE(44 + i * 8))).toEqual([0.25, 0.125, -0.25]);
    // Asked for again after a lost answer: still there, until the page lets go of it.
    expect((await ask('GET', BRIDGE_ROUTES.pluginJob(job.id, 'result'))).bytes.length).toBe(back.bytes.length);
    await ask('POST', BRIDGE_ROUTES.pluginJob(job.id, 'cancel'), {});
    expect((await ask('GET', BRIDGE_ROUTES.pluginJob(job.id))).status).toBe(404);
    const notes = JSON.parse(fs.readFileSync(path.join(dir, 'last-args.json'), 'utf8')) as { rest: string[]; cwd: string; told: string[] };
    expect(notes.rest.filter((part) => part.startsWith('--'))).toEqual(['--in', '--out', '--params', '--at', '--bpm', '--tail']);
    expect(notes.rest).toEqual(expect.arrayContaining(['4800', '90', '48000']));
    expect(notes.told).toEqual([]);
    expect(fs.existsSync(notes.cwd)).toBe(false);
  });

  it('takes nothing but its own kind of WAV, and numbers in reason', async () => {
    const { job } = (await ask('POST', BRIDGE_ROUTES.pluginJobs, { plugin: id('a') })).json as { job: PluginJob };
    expect((await ask('POST', BRIDGE_ROUTES.pluginJob(job.id, 'sound'), Buffer.alloc(200), { 'Content-Type': 'audio/wav' })).status).toBe(415);
    expect((await ask('POST', BRIDGE_ROUTES.pluginJob(job.id, 'sound'), wav([1]), { 'Content-Type': 'audio/mpeg' })).status).toBe(415);
    // Refused is not lost: the right sound may still follow.
    expect((await ask('POST', BRIDGE_ROUTES.pluginJob(job.id, 'sound'), wav([1]), { 'Content-Type': 'audio/wav' })).status).toBe(202);
    for (const bad of [{ bpm: 0 }, { at: -1 }, { tailSeconds: 999 }, { state: 'x' }, { params: { 1: 5 } }]) expect((await ask('POST', BRIDGE_ROUTES.pluginJobs, { plugin: id('a'), ...bad })).status).toBe(400);
  });

  it('opens its window, keeps what is changed there as it is changed, and closes it when asked', async () => {
    const { window } = (await ask('POST', BRIDGE_ROUTES.plugin(id('a'), 'window'), {})).json as { window: PluginWindow };
    const look = async (): Promise<PluginWindow> => (await ask('GET', BRIDGE_ROUTES.pluginWindow(window.id))).json.window as PluginWindow;
    const changed = await until(look, (now) => now.changes > 0);
    expect(changed.status).toBe('open');
    await ask('POST', BRIDGE_ROUTES.pluginWindow(window.id, 'close'), {});
    const closed = await until(look, (now) => now.status !== 'open');
    expect(closed).toMatchObject({ status: 'closed', state: changed.state, error: null });
    // The page keeps those bytes in its session, and may give them to another Bridge another day.
    const kept = await ask('GET', BRIDGE_ROUTES.pluginState(closed.state!));
    const { state } = (await ask('POST', BRIDGE_ROUTES.pluginStates, kept.bytes, { 'Content-Type': 'application/octet-stream' })).json as { state: string };
    expect(state).toBe(closed.state);
    const job = await through(id('a'), wav([1]), { state });
    expect((await ask('GET', BRIDGE_ROUTES.pluginJob(job.id, 'result'))).bytes.readFloatLE(44)).toBe(0.5);
    expect((await ask('POST', BRIDGE_ROUTES.pluginStates, Buffer.from('anything else at all'), { 'Content-Type': 'application/octet-stream' })).status).toBe(400);
  });

  it('says so when a plugin keeps more than a session can hold', async () => {
    await ask('POST', BRIDGE_ROUTES.plugin(id('e'), 'allow'), { allowed: true });
    const { window } = (await ask('POST', BRIDGE_ROUTES.plugin(id('e'), 'window'), {})).json as { window: PluginWindow };
    const now = await until(async () => (await ask('GET', BRIDGE_ROUTES.pluginWindow(window.id))).json.window as PluginWindow, (one) => one.error !== null);
    expect(now.error!.code).toBe('state-too-large');
    await ask('POST', BRIDGE_ROUTES.pluginWindow(window.id, 'close'), {});
  });

  it('sets one aside when it crashes, carries on itself, and tries it again only when asked', async () => {
    await ask('POST', BRIDGE_ROUTES.plugin(id('c'), 'allow'), { allowed: true });
    const job = await through(id('c'), wav([1]));
    expect(job).toMatchObject({ status: 'failed', error: { code: 'plugin-crashed' } });
    expect((await status()).plugins.find((one) => one.id === id('c'))).toMatchObject({ standing: 'aside', why: 'It crashed the last time it was used.' });
    expect(code(await ask('POST', BRIDGE_ROUTES.pluginJobs, { plugin: id('c') }))).toBe('plugin-aside');
    await ask('POST', BRIDGE_ROUTES.plugin(id('c'), 'allow'), { allowed: true });
    expect((await status()).plugins.find((one) => one.id === id('c'))!.standing).toBe('allowed');
  });

  it('does not use one that was replaced since it was looked at', async () => {
    fs.writeFileSync(path.join(dir, 'vst3', 'crash.vst3'), 'crash\nanother version');
    expect(code(await ask('POST', BRIDGE_ROUTES.pluginJobs, { plugin: id('c') }))).toBe('plugin-changed');
  });
});
