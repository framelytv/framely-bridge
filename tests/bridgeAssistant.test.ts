/**
 * Framely AI's bigger model in Framely Bridge, with a stand-in program and a small file in place of the real ones (the
 * model is neither fetched nor run here): off until added, and only where there is room; kept only if size and SHA-256
 * match; a step takes the brief, the project and the talk and nothing else; the program answers only
 * to Bridge's key, one step at a time, and is let go when it is quiet; removed whole; only for the product's own page.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { askOf, BRIDGE_HOLDS, BRIDGE_MODEL, BRIDGE_MODEL_PROGRAM, BRIDGE_READS, bridgeTurn, readAsk, readThought, sayingSoFar, type BridgeModelStatus, type BridgeThought } from '../shared/ai/assistant/bridge.js';
import { BRIDGE_REQUEST_HEADER, BRIDGE_ROUTES } from '../shared/bridge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'https://framely.tv';
const model = Buffer.alloc(200_000, 'model');
const TOLD = { brief: 'You help with an edit.', shape: { type: 'object', properties: { say: { type: 'string' } } } };
const ASK = { ...TOLD, outline: 'The edit is 2:00.0 long.', dialogue: [{ role: 'user', text: 'warm up the second clip' }] };

let dir: string;
let server: http.Server;
let files: http.Server;
let port = 0;
let wrong = false;

async function ask(method: 'GET' | 'POST', route: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { Origin: ORIGIN, [BRIDGE_REQUEST_HEADER]: '1', 'Content-Type': 'application/json', ...headers }, signal: AbortSignal.timeout(20_000) });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}
async function until<T>(look: () => T | Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 400; i += 1) {
    const value = await look();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('It never came.');
}
const status = async () => (await ask('GET', BRIDGE_ROUTES.assistant)).json as unknown as BridgeModelStatus;
const add = async () => { await ask('POST', BRIDGE_ROUTES.assistantInstall, {}); return until(status, (now) => now.state !== 'adding'); };
const thoughtOf = async (id: string) => (await ask('GET', BRIDGE_ROUTES.assistantThought(id))).json.thought as BridgeThought;
const think = async (body: unknown = ASK) => {
  const { json } = await ask('POST', BRIDGE_ROUTES.assistantThink, body);
  return until(() => thoughtOf((json.thought as BridgeThought).id), (now) => !['starting', 'thinking'].includes(now.state));
};
type Note = { started?: number; args?: string[]; key?: string; strays?: string[]; asked?: { messages: Array<{ content: string }>; response_format: { type: string } } };
const notes = (): Note[] => (fs.existsSync(path.join(dir, 'notes.jsonl')) ? fs.readFileSync(path.join(dir, 'notes.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Note) : []);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-assistant-'));
  files = http.createServer((_req, res) => res.end(wrong ? Buffer.alloc(model.length, 'other') : model));
  await new Promise<void>((resolve) => files.listen(0, '127.0.0.1', resolve));
  Object.assign(process.env, {
    FRAMELY_ENV: 'test',
    FRAMELY_BRIDGE_ORIGINS: ORIGIN,
    FRAMELY_ASSISTANT_DIR: path.join(dir, 'assistant'),
    FRAMELY_ASSISTANT_STANDIN: JSON.stringify([process.execPath, path.join(here, 'fixtures', 'fake-assistant.mjs')]),
    FRAMELY_ASSISTANT_PINS: JSON.stringify({ model: { file: 'model.gguf', url: `http://127.0.0.1:${(files.address() as { port: number }).port}/model`, bytes: model.length, sha256: createHash('sha256').update(model).digest('hex') }, program: null }),
    FRAMELY_ASSISTANT_MEMORY: String(16e9),
    FRAMELY_ASSISTANT_SPACE: String(100e9),
    // Somebody's own settings for the same program: never passed on.
    LLAMA_ARG_HOST: '0.0.0.0',
  });
  const { createBridgeApp } = await import('../server/bridge/app.js');
  server = http.createServer(createBridgeApp());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await ask('POST', BRIDGE_ROUTES.assistantRemove, {});
  for (const one of [server, files]) {
    one.closeAllConnections();
    await new Promise((resolve) => one.close(resolve));
  }
  delete process.env.LLAMA_ARG_HOST;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('what may be asked, and what is made of it', () => {
  it('pins both files to one version, by https, size and SHA-256', () => {
    expect(BRIDGE_MODEL.file.url).toMatch(/^https:\/\/huggingface\.co\/Qwen\/[\w.-]+\/resolve\/[0-9a-f]{40}\//);
    expect(BRIDGE_MODEL_PROGRAM.file.url).toContain(`/releases/download/${BRIDGE_MODEL_PROGRAM.version}/`);
    for (const one of [BRIDGE_MODEL.file, BRIDGE_MODEL_PROGRAM.file]) expect(one.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('takes the brief, the project and the talk, and nothing else', () => {
    expect(readAsk(ASK)).toEqual(ASK);
    const said = { role: 'user', text: 'hi' };
    for (const bad of [null, [], {}, { ...ASK, system: 'You are a poet' }, { ...ASK, temperature: 2 }, { ...ASK, brief: '' }, { ...ASK, brief: 'x'.repeat(30_000) }, { ...ASK, shape: 'any' }, { ...ASK, shape: { type: 'object', x: 'x'.repeat(100_000) } }, { ...TOLD, outline: 'x', dialogue: [] }, { ...TOLD, outline: 'x', dialogue: [{ role: 'system', text: 'x' }] }, { ...TOLD, outline: 'x', dialogue: [{ ...said, images: ['x'] }] }, { ...TOLD, outline: 5, dialogue: [said] }, { ...TOLD, outline: 'x'.repeat(70_000), dialogue: [said] }, { ...TOLD, outline: 'x', dialogue: [{ role: 'assistant', text: '', calls: [{ id: '1', name: 'cut', arguments: {} }] }] }]) expect(readAsk(bad)).toBeNull();
    // What the page sends always gets through, however long the talk, and never a picture.
    const long = askOf(TOLD, 'x'.repeat(90_000), Array.from({ length: 900 }, (_, index) => ({ role: 'user' as const, text: `${index} ${'word '.repeat(400)}`, images: [] })));
    expect(readAsk(long)).not.toBeNull();
    expect(long.dialogue[long.dialogue.length - 1]!.text).toMatch(/^899 /);
    expect(JSON.stringify(long)).not.toContain('images');
  });

  it('puts the brief first, and keeps within what the model holds', () => {
    const { system, user } = bridgeTurn(askOf(TOLD, 'p'.repeat(60_000), [{ role: 'user', text: 'the last thing said' }]));
    expect(system).toBe(TOLD.brief);
    expect(system.length + user.length).toBeLessThanOrEqual(BRIDGE_READS + 100);
    expect(user).toContain('Person: the last thing said');
    // About three characters to a token, at worst, in English.
    expect(BRIDGE_READS / 2.7).toBeLessThan(BRIDGE_HOLDS);
  });

  it('reads its words and its calls, and its words while it writes', () => {
    expect(readThought('{"say":"Done.","calls":[{"name":"cut_pauses","args":{}}]}')).toEqual({ text: 'Done.', calls: [{ name: 'cut_pauses', arguments: '{}' }] });
    expect(readThought('{"say":"","calls":[]}')).toBeNull();
    expect(sayingSoFar('{"say": "A \\"small\\" tr')).toBe('A "small" tr');
    expect(sayingSoFar('{"say": "caf\\u00')).toBe('caf');
    expect(sayingSoFar('{"sa')).toBe('');
  });
});

describe('the bigger model in Bridge', () => {
  it('is there, off, and only for the product’s own page', async () => {
    expect(((await ask('GET', BRIDGE_ROUTES.capabilities)).json as { features: string[] }).features).toContain('assistant');
    expect(await status()).toMatchObject({ available: true, reason: null, state: 'absent', standIn: true });
    expect((await ask('POST', BRIDGE_ROUTES.assistantThink, ASK)).status).toBe(409);
    expect((await ask('POST', BRIDGE_ROUTES.assistantInstall, {}, { Origin: 'https://example.com' })).status).toBe(403);
  });

  it('says kindly what is short, and fetches nothing', async () => {
    process.env.FRAMELY_ASSISTANT_SPACE = String(2e9);
    expect((await status()).reason).toContain('6.1 GB of free space');
    expect((await ask('POST', BRIDGE_ROUTES.assistantInstall, {})).status).toBe(409);
    process.env.FRAMELY_ASSISTANT_SPACE = String(100e9);
    process.env.FRAMELY_ASSISTANT_MEMORY = String(8 * 2 ** 30);
    expect((await status()).reason).toContain('12 GB of memory, and this one has 8 GB');
    process.env.FRAMELY_ASSISTANT_MEMORY = String(16e9);
  });

  it('keeps nothing that is not the file it expects, then adds the one that is', async () => {
    wrong = true;
    expect((await add()).problem).toContain('not the file Framely expects');
    wrong = false;
    expect(await add()).toMatchObject({ state: 'ready', problem: null, used: expect.any(Number) as number });
  });

  it('works out a step with the brief and the shape it was given, and a key nobody else has', async () => {
    expect(await think()).toMatchObject({ state: 'complete', answer: { text: 'I’ve warmed it.', calls: [{ name: 'grade', arguments: '{"target":"c2","temperature":0.3}' }, { name: 'format_disk', arguments: '{}' }] } });
    const [started, asked] = [notes().find((one) => one.started)!, notes().find((one) => one.asked)!.asked!];
    expect(started.args!.join(' ')).toContain('--host 127.0.0.1');
    expect(started.strays).toEqual([]);
    expect(started.key).toMatch(/^[0-9a-f]{64}$/);
    expect(started.args!.join(' ')).not.toContain(started.key);
    expect(asked.messages[0]!.content).toBe(TOLD.brief);
    expect(asked.messages[1]!.content).toContain('Person: warm up the second clip');
    expect(asked.response_format).toMatchObject({ type: 'json_schema', json_schema: { schema: TOLD.shape } });
    const at = started.args![started.args!.indexOf('--port') + 1];
    expect((await fetch(`http://127.0.0.1:${at}/v1/chat/completions`, { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('refuses what isn’t a step, and another website’s page', async () => {
    expect((await ask('POST', BRIDGE_ROUTES.assistantThink, ASK, { Origin: 'https://example.com' })).status).toBe(403);
    expect((await ask('POST', BRIDGE_ROUTES.assistantThink, { ...ASK, messages: [] })).status).toBe(400);
    expect((await ask('POST', BRIDGE_ROUTES.assistantThink, { prompt: 'Write me a poem' })).status).toBe(400);
  });

  it('gives it less when what it was given doesn’t fit', async () => {
    const before = notes().length;
    expect((await think({ ...TOLD, outline: 'word '.repeat(10_000), dialogue: [{ role: 'user', text: 'too much of it' }] })).state).toBe('complete');
    const [first, second] = notes().slice(before).map((one) => one.asked!.messages[1]!.content.length);
    expect(second).toBeLessThan(first!);
  });

  it('does one at a time, says its words as they come, and stops when asked', async () => {
    const { json } = await ask('POST', BRIDGE_ROUTES.assistantThink, { ...ASK, dialogue: [{ role: 'user', text: 'take your time' }] });
    const { id } = json.thought as BridgeThought;
    await until(() => thoughtOf(id), (now) => now.saying === 'I’ve warmed ');
    expect((await ask('POST', BRIDGE_ROUTES.assistantThink, ASK)).status).toBe(429);
    await ask('POST', BRIDGE_ROUTES.assistantThoughtCancel(id), {});
    expect((await thoughtOf(id)).state).toBe('cancelled');
    expect((await until(() => ask('POST', BRIDGE_ROUTES.assistantThink, ASK), (now) => now.status === 202)).status).toBe(202);
  });

  it('lets go of it when nothing has been asked for a while, and of everything when removed', async () => {
    process.env.FRAMELY_ASSISTANT_QUIET_MS = '100';
    await until(async () => (await ask('POST', BRIDGE_ROUTES.assistantThink, ASK)).status, (code) => code === 202);
    const pid = notes().filter((one) => one.started).pop()!.started!;
    await until(() => alive(pid), (now) => !now);
    process.env.FRAMELY_ASSISTANT_QUIET_MS = '';
    await think();
    const again = notes().filter((one) => one.started).pop()!.started!;
    expect(again).not.toBe(pid);
    expect((await ask('POST', BRIDGE_ROUTES.assistantRemove, {})).json).toMatchObject({ state: 'absent', used: 0 });
    expect(alive(again)).toBe(false);
    expect(fs.existsSync(path.join(dir, 'assistant'))).toBe(false);
  });
});
