/**
 * Speech-to-text in Framely Bridge: Whisper's words read from its own JSON (tokens joined, its markers left out) and
 * grouped into readable captions with every word's time; the WAV the Bridge takes, and nothing else. Then the Bridge
 * itself, with a stand-in Whisper and a local stand-in for the model's address: offered only when it carries Whisper;
 * a model added only when asked, kept only if its size and SHA-256 match, removable; a transcription refused until a
 * model is there, refused for anything but 16 kHz mono WAV, run as a job with Whisper's progress, its arguments fixed
 * (the language checked), cancelled, and only ever for the product's own origin.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BRIDGE_REQUEST_HEADER, BRIDGE_ROUTES } from '../shared/bridge.js';
import { captionsFromWords, isSpeechWav, speechWav, whisperWords } from '../shared/speech.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('Whisper’s words, as captions', () => {
  const json = {
    result: { language: 'en' },
    transcription: [
      { tokens: [{ text: '[_BEG_]', offsets: { from: 0, to: 0 } }, { text: ' We', offsets: { from: 100, to: 300 } }, { text: ' Frame', offsets: { from: 300, to: 600 } }, { text: 'ly.', offsets: { from: 600, to: 900 } }, { text: '[_TT_45]', offsets: { from: 900, to: 900 } }] },
      { tokens: [{ text: ' Next', offsets: { from: 2500, to: 2900 } }] },
    ],
  };

  it('joins tokens into words, leaves Whisper’s markers out, and keeps each word’s time', () => {
    expect(whisperWords(json)).toEqual({ language: 'en', words: [{ text: 'We', start: 0.1, end: 0.3 }, { text: 'Framely.', start: 0.3, end: 0.9 }, { text: 'Next', start: 2.5, end: 2.9 }] });
    expect(whisperWords(null)).toEqual({ language: null, words: [] });
    expect(whisperWords({ transcription: [{ tokens: [{ text: ' x', offsets: { from: -5, to: 'a' } }] }] }).words).toEqual([]);
  });

  it('groups words into captions: after a sentence, at a pause, before two lines or six seconds - text exactly its words', () => {
    const cues = captionsFromWords(whisperWords(json).words);
    expect(cues.map((cue) => [cue.text, cue.start, cue.end])).toEqual([['We Framely.', 0.1, 0.9], ['Next', 2.5, 2.9]]);
    const long = Array.from({ length: 40 }, (_, i) => ({ text: i === 12 ? 'word,' : 'word', start: i * 0.3, end: i * 0.3 + 0.25 }));
    const split = captionsFromWords(long);
    for (const cue of split) {
      expect(cue.text.length).toBeLessThanOrEqual(84);
      expect(cue.end - cue.start).toBeLessThanOrEqual(6.01);
      expect(cue.text).toBe(cue.words.map((word) => word.text).join(' '));
    }
    expect(split[0]!.text.endsWith('word,')).toBe(true);
    expect(split.flatMap((cue) => cue.words)).toHaveLength(40);
  });

  it('makes and recognises the WAV the Bridge takes (16 kHz, mono, 16-bit) and nothing else', () => {
    const wav = speechWav(new Float32Array(16_000).fill(0.25));
    expect(wav.length).toBe(44 + 32_000);
    expect(isSpeechWav(wav)).toBe(true);
    const stereo = wav.slice();
    new DataView(stereo.buffer).setUint16(22, 2, true);
    expect(isSpeechWav(stereo)).toBe(false);
    expect(isSpeechWav(new Uint8Array(10))).toBe(false);
  });
});

/* ---------- The Bridge ---------- */

interface Reply {
  status: number;
  body: Buffer;
}

let server: http.Server;
let modelServer: http.Server;
let base = '';
const saved: Record<string, string | undefined> = {};
const APP = 'https://framely.example';
const speechDir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-speech-test-'));
const MODEL = Buffer.from('a stand-in speech model for the tests '.repeat(200));
let tampered = false;

function request(method: string, route: string, body: Uint8Array | null = null, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = http.request({ host: url.hostname, port: url.port, path: route, method, headers: { Host: '127.0.0.1', Origin: APP, [BRIDGE_REQUEST_HEADER]: '1', ...(body ? { 'Content-Length': String(body.length) } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body ? Buffer.from(body) : undefined);
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a reply read loosely, then checked field by field
const json = (reply: Reply): any => JSON.parse(reply.body.toString('utf8'));
const postJson = (route: string, value: unknown): Promise<Reply> => request('POST', route, new TextEncoder().encode(JSON.stringify(value)), { 'Content-Type': 'application/json' });

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > end) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  modelServer = http.createServer((_req, res) => {
    const body = tampered ? Buffer.concat([MODEL.subarray(0, MODEL.length - 1), Buffer.from('!')]) : MODEL;
    res.writeHead(200, { 'Content-Length': String(body.length) });
    res.end(body);
  });
  await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  const modelUrl = `http://127.0.0.1:${(modelServer.address() as { port: number }).port}/ggml-test.bin`;
  const env: Record<string, string> = {
    FRAMELY_RUNTIME: 'bridge',
    FRAMELY_ENV: 'development',
    FRAMELY_DATA_DIR: '',
    FRAMELY_BRIDGE_ORIGINS: APP,
    FRAMELY_SPEECH_DIR: speechDir,
    FRAMELY_WHISPER_CLI: JSON.stringify([process.execPath, path.join(here, 'fixtures', 'fake-whisper.mjs')]),
    FRAMELY_SPEECH_MODELS: JSON.stringify([{ id: 'base', name: 'Standard', summary: 'test', file: 'ggml-test.bin', url: modelUrl, sha256: createHash('sha256').update(MODEL).digest('hex'), bytes: MODEL.length }]),
  };
  for (const [key, value] of Object.entries(env)) {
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
  await new Promise<void>((resolve) => modelServer.close(() => resolve()));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(speechDir, { recursive: true, force: true });
});

describe('speech-to-text in the Bridge', () => {
  it('is offered when the Bridge carries Whisper: the feature, and the models, none added', async () => {
    const capabilities = json(await request('GET', BRIDGE_ROUTES.capabilities));
    expect(capabilities.features).toContain('speech');
    const status = json(await request('GET', BRIDGE_ROUTES.speech));
    expect(status).toMatchObject({ available: true, reason: null, installing: null });
    expect(status.models).toEqual([{ id: 'base', name: 'Standard', summary: 'test', bytes: MODEL.length, installed: false }]);
  });

  it('refuses a foreign page outright', async () => {
    expect((await request('GET', BRIDGE_ROUTES.speech, null, { Origin: 'https://evil.example' })).status).toBe(403);
  });

  it('will not transcribe before a model is added', async () => {
    const reply = await request('POST', `${BRIDGE_ROUTES.transcribe}?model=base&lang=en`, speechWav(new Float32Array(16_000)), { 'Content-Type': 'audio/wav' });
    expect(reply.status).toBe(409);
    expect(json(reply).error.code).toBe('model-missing');
  });

  it('adds a model only when asked, and keeps it only when it matches its pinned SHA-256', async () => {
    tampered = true;
    expect((await postJson(BRIDGE_ROUTES.speechInstall, { model: 'base' })).status).toBe(202);
    const failed = await until(async () => json(await request('GET', BRIDGE_ROUTES.speech)), (status) => status.installing === null && status.installError !== null);
    expect(failed.installError).toMatch(/does not match its pinned SHA-256/);
    expect(fs.readdirSync(speechDir).filter((name) => name.startsWith('ggml'))).toEqual([]);
    tampered = false;
    expect((await postJson(BRIDGE_ROUTES.speechInstall, { model: 'base' })).status).toBe(202);
    const done = await until(async () => json(await request('GET', BRIDGE_ROUTES.speech)), (status) => status.models[0].installed);
    expect(done.models[0].installed).toBe(true);
    expect((await postJson(BRIDGE_ROUTES.speechInstall, { model: 'nope' })).status).toBe(400);
  });

  it('transcribes 16 kHz mono WAV only, as a job with Whisper’s progress, its arguments fixed, into word-timed captions', async () => {
    const wrong = await request('POST', `${BRIDGE_ROUTES.transcribe}?model=base&lang=en`, new Uint8Array(200).fill(7), { 'Content-Type': 'audio/wav' });
    expect(wrong.status).toBe(415);
    expect((await request('POST', `${BRIDGE_ROUTES.transcribe}?model=base&lang=xx-evil`, speechWav(new Float32Array(16_000)), { 'Content-Type': 'audio/wav' })).status).toBe(400);
    const started = await request('POST', `${BRIDGE_ROUTES.transcribe}?model=base&lang=en`, speechWav(new Float32Array(32_000).fill(0.1)), { 'Content-Type': 'audio/wav' });
    expect(started.status).toBe(202);
    const job = json(started);
    expect(job).toMatchObject({ status: 'transcribing', error: null });
    const finished = await until(async () => json(await request('GET', BRIDGE_ROUTES.transcription(job.id))), (state) => state.status !== 'transcribing');
    expect(finished).toMatchObject({ status: 'complete', progress: 1, error: null });
    const result = json(await request('GET', BRIDGE_ROUTES.transcriptionResult(job.id)));
    expect(result.language).toBe('en');
    expect(result.cues.map((cue: { text: string }) => cue.text)).toEqual(['We started Framely.', 'Because editing took too long']);
    expect(result.cues[0].words).toEqual([{ text: 'We', start: 0.1, end: 0.3 }, { text: 'started', start: 0.3, end: 0.8 }, { text: 'Framely.', start: 0.9, end: 1.6 }]);
    // Whisper was run with the model, the file, the language and its own output - nothing from the request but the language.
    const args = JSON.parse(fs.readFileSync(path.join(speechDir, 'last-args.json'), 'utf8')) as string[];
    expect(args.slice(0, 2)).toEqual(['-m', path.join(speechDir, 'ggml-test.bin')]);
    expect(args).toEqual(expect.arrayContaining(['-l', 'en', '-oj', '-ojf', '-pp']));
    // Its files are gone afterwards.
    expect(fs.readdirSync(path.join(os.tmpdir(), 'framely-bridge')).filter((name) => name.startsWith('speech-'))).toEqual([]);
  });

  it('a failed Whisper is a failed job, said; an unknown job is not found; a model can be removed', async () => {
    process.env.FAKE_WHISPER_FAIL = '1';
    try {
      const job = json(await request('POST', `${BRIDGE_ROUTES.transcribe}?model=base&lang=auto`, speechWav(new Float32Array(16_000)), { 'Content-Type': 'audio/wav' }));
      const finished = await until(async () => json(await request('GET', BRIDGE_ROUTES.transcription(job.id))), (state) => state.status !== 'transcribing');
      expect(finished.status).toBe('failed');
      expect(finished.error).toMatch(/^Whisper could not transcribe this sound/);
      expect((await request('GET', BRIDGE_ROUTES.transcriptionResult(job.id))).status).toBe(409);
    } finally {
      delete process.env.FAKE_WHISPER_FAIL;
    }
    expect((await request('GET', BRIDGE_ROUTES.transcription('nope'))).status).toBe(404);
    const removed = json(await postJson(BRIDGE_ROUTES.speechRemove, { model: 'base' }));
    expect(removed.models[0].installed).toBe(false);
  });
});
