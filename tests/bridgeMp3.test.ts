/**
 * Framely Bridge's MP3 encoding: fixed FFmpeg arguments, a WAV and nothing else in, one of four
 * bitrates, the product's origin and header only - and a real MP3 out when this computer's FFmpeg can make one.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BRIDGE_REQUEST_HEADER, BRIDGE_ROUTES } from '../shared/bridge.js';
import { looksLikeWav, mp3Args, mp3Encoder } from '../server/services/mp3.js';

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

let server: http.Server;
let base = '';
let encoder: string | null = null;
const saved: Record<string, string | undefined> = {};
const ENV: Record<string, string> = {
  FRAMELY_RUNTIME: 'bridge',
  FRAMELY_ENV: 'development',
  FRAMELY_DATA_DIR: '',
  FRAMELY_BRIDGE_ORIGINS: 'https://framely.example',
};
const APP = 'https://framely.example';

function post(path: string, body: Uint8Array, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = http.request({ host: url.hostname, port: url.port, path, method: 'POST', headers: { Host: '127.0.0.1', 'Content-Length': String(body.length), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(Buffer.from(body));
  });
}

const fromApp = { Origin: APP, [BRIDGE_REQUEST_HEADER]: '1', 'Content-Type': 'audio/wav' };

/** Channels of samples (-1..1) as a 16-bit PCM WAV file. */
function wav16(channels: Float32Array[], rate: number): Uint8Array {
  const frames = channels[0]!.length;
  const size = frames * channels.length * 2;
  const out = new Uint8Array(44 + size);
  const view = new DataView(out.buffer);
  const text = (at: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) out[at + i] = value.charCodeAt(i);
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + size, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels.length, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels.length * 2, true);
  view.setUint16(32, channels.length * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, size, true);
  let at = 44;
  for (let i = 0; i < frames; i += 1) {
    for (const channel of channels) {
      view.setInt16(at, Math.max(-32768, Math.min(32767, Math.round(channel[i]! * 32767))), true);
      at += 2;
    }
  }
  return out;
}

/** One second of a 1 kHz tone, as a 16-bit stereo WAV. */
function toneWav(): Uint8Array {
  const rate = 48_000;
  const data = new Float32Array(rate);
  for (let i = 0; i < rate; i += 1) data[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / rate);
  return wav16([data, data], rate);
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
  encoder = await mp3Encoder();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('the MP3 encoding a Bridge offers', () => {
  it('runs FFmpeg with fixed arguments: WAV on stdin, MP3 on stdout, only the encoder and bitrate varying', () => {
    const args = mp3Args('libmp3lame', 192);
    expect(args).toEqual(['-hide_banner', '-loglevel', 'error', '-f', 'wav', '-i', 'pipe:0', '-map', '0:a:0', '-map_metadata', '-1', '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3', 'pipe:1']);
  });

  it('takes a WAV and nothing else', () => {
    expect(looksLikeWav(Buffer.from(toneWav().slice(0, 12)))).toBe(true);
    expect(looksLikeWav(Buffer.from('RIFF\0\0\0\0AVI '))).toBe(false);
    expect(looksLikeWav(Buffer.from('#!/bin/sh\necho'))).toBe(false);
    expect(looksLikeWav(Buffer.from('RIFF'))).toBe(false);
  });

  it('answers only the product: a foreign page or a request without the header gets nothing', async () => {
    const wav = toneWav();
    expect((await post(`${BRIDGE_ROUTES.encodeMp3}?bitrate=192`, wav, { ...fromApp, Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(`${BRIDGE_ROUTES.encodeMp3}?bitrate=192`, wav, { Origin: APP, 'Content-Type': 'audio/wav' })).status).toBe(403);
  });

  it('refuses what is not a WAV, and bitrates it does not make', async () => {
    expect((await post(`${BRIDGE_ROUTES.encodeMp3}?bitrate=192`, toneWav(), { ...fromApp, 'Content-Type': 'application/octet-stream' })).status).toBe(415);
    const odd = await post(`${BRIDGE_ROUTES.encodeMp3}?bitrate=1000`, toneWav(), fromApp);
    expect(odd.status).toBe(400);
    if (encoder) {
      const notWav = await post(`${BRIDGE_ROUTES.encodeMp3}?bitrate=192`, new TextEncoder().encode('this is not audio, it is text pretending'), fromApp);
      expect(notWav.status).toBe(400);
      expect(JSON.parse(notWav.body.toString()).error.message).toContain('not a WAV');
    }
  });

  it('says it can make MP3s exactly when its FFmpeg has an encoder', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      http.get(`${base}/bridge/capabilities`, { headers: { Origin: APP, [BRIDGE_REQUEST_HEADER]: '1', Host: '127.0.0.1' } }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve(body));
      }).on('error', reject);
    });
    const features = (JSON.parse(reply) as { features: string[] }).features;
    expect(features.includes('mp3')).toBe(encoder !== null);
  });

  it('makes a real MP3 from a WAV (where this computer has an MP3 encoder)', async (context) => {
    if (!encoder) context.skip();
    const reply = await post(`${BRIDGE_ROUTES.encodeMp3}?bitrate=128`, toneWav(), fromApp);
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe('audio/mpeg');
    expect(reply.headers['cache-control']).toBe('no-store');
    // An MP3 starts with an ID3 tag or a frame sync (eleven set bits); a second at 128 kbit/s is about 16 KB.
    const id3 = reply.body.subarray(0, 3).toString('latin1') === 'ID3';
    const sync = reply.body[0] === 0xff && (reply.body[1]! & 0xe0) === 0xe0;
    expect(id3 || sync).toBe(true);
    expect(reply.body.length).toBeGreaterThan(10_000);
    expect(reply.body.length).toBeLessThan(40_000);
    expect(Number(reply.headers['content-length'])).toBe(reply.body.length);
    // The MP3 was spooled to a temporary file (a long one is most of a gigabyte): gone once sent, or once refused.
    await post(`${BRIDGE_ROUTES.encodeMp3}?bitrate=128`, new TextEncoder().encode('this is not audio, it is text pretending'), fromApp);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('framely-mp3-'))).toEqual([]);
  });
});
