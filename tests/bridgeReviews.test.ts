/**
 * Reviews kept available from this computer: what is taken on, when the copy may be read, and every way it stops. The
 * review's own address is a small server here, answering as the real one does.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { type Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Keeping from '../server/services/reviewKeeping.js';
import type { KeepAnswer, KeepSaid } from '../shared/keeping.js';

const COPY = Buffer.from(Array.from({ length: 200_000 }, (_, at) => at % 251));
/** Shorter than one piece of a print, so it is the print of its one piece. */
const SHA = createHash('sha256').update(createHash('sha256').update(COPY).digest()).digest('hex');
const KEY = 'k'.repeat(43);
const FRAMELY = 'http://localhost:5180';

let dir: string;
let home: http.Server;
let homeAt: string;
let bridge: http.Server;
let at: string;
let kept: typeof Keeping;
let answers: () => { status: number; body?: Partial<KeepAnswer> };
let asked: Array<KeepSaid & { key: string | undefined }>;
let number = 0;
/** Stands in for what joins somebody (reviewSending.ts): what it was told. */
let told: Array<{ id: string; joins: string[] }> = [];
let ended: string[] = [];
const sender: Keeping.Sender = { joins: (share, all) => { told.push({ id: share.id, joins: all.map((join) => join.id) }); }, end: (id) => { ended.push(id); }, going: () => 0 };

const yes = (more: Partial<KeepAnswer> = {}) => (): { status: number; body: KeepAnswer } => ({ status: 200, body: { state: 'on', until: new Date(Date.now() + 3_600_000).toISOString(), seconds: 100, people: ['Maya'], sha256: SHA, bytes: COPY.length, next: 30, joins: [], ...more } });
const order = (more: Record<string, unknown> = {}): Record<string, unknown> => ({ id: `k_${String((number += 1)).padStart(20, '0')}`, key: KEY, home: homeAt, title: 'Rough cut', mime: 'video/mp4', bytes: COPY.length, sha256: SHA, until: new Date(Date.now() + 3_600_000).toISOString(), people: ['Maya'], mostSent: COPY.length * 5, again: false, ...more });
const page = { Origin: FRAMELY, 'X-Framely-Bridge': '1', 'Content-Type': 'application/json' };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- an answer read as whatever it is, and held against what it should be
type Answer = any;
const call = async (method: string, where: string, body?: unknown, headers: Record<string, string> = page): Promise<{ status: number; json: Answer }> => {
  const response = await fetch(`${at}${where}`, { method, headers, body: body === undefined ? undefined : Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) });
  const json = await response.json().catch(() => null) as Answer;
  return { status: response.status, json };
};
const hand = (id: unknown, bytes: Buffer = COPY) => call('POST', `/bridge/reviews/${String(id)}/copy`, bytes, { ...page, 'Content-Type': 'application/octet-stream' });
const share = async (more: Record<string, unknown> = {}): Promise<string> => {
  const one = order(more);
  expect((await call('POST', '/bridge/reviews', one)).status).toBe(201);
  expect((await hand(one.id)).status).toBe(200);
  return String(one.id);
};
const state = async (id: string): Promise<string> => (await call('GET', `/bridge/reviews/${id}`)).json.review?.state ?? 'gone';
const bytesOf = async (stream: Readable): Promise<Buffer> => { const parts: Buffer[] = []; for await (const part of stream) parts.push(part as Buffer); return Buffer.concat(parts); };
const folder = (id: string): string => path.join(dir, 'review-copies', id);
const again = async (): Promise<void> => { kept.forgetKept(); kept.provideSender(sender); await kept.loadKept(); };

/** A port no browser, and so no fetch, refuses to speak to: a computer may hand out any free one, some of those among them. */
const listen = async (server: http.Server): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) {
    const port = 20_000 + Math.floor(Math.random() * 30_000);
    if (await new Promise<boolean>((resolve) => { server.once('error', () => resolve(false)); server.listen(port, '127.0.0.1', () => { server.removeAllListeners('error'); resolve(true); }); })) return;
  }
  throw new Error('No port was free.');
};

beforeAll(async () => {
  // Client and server share one thread here: a busy moment isn't a server that doesn't answer.
  net.setDefaultAutoSelectFamilyAttemptTimeout(5_000);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bridge-reviews-'));
  Object.assign(process.env, { FRAMELY_RUNTIME: 'bridge', FRAMELY_ENV: 'test', FRAMELY_BRIDGE_DATA_DIR: dir, FRAMELY_BRIDGE_ORIGINS: FRAMELY });
  home = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => { text += String(chunk); });
    req.on('end', () => {
      asked.push({ ...(JSON.parse(text) as KeepSaid), key: req.headers.authorization });
      const { status, body } = answers();
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body ?? {}));
    });
  });
  await listen(home);
  homeAt = `http://127.0.0.1:${(home.address() as AddressInfo).port}`;
  kept = await import('../server/services/reviewKeeping.js');
  const { createBridgeApp } = await import('../server/bridge/app.js');
  bridge = http.createServer(createBridgeApp());
  await listen(bridge);
  at = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
});
beforeEach(() => { answers = yes(); asked = []; told = []; ended = []; kept.forgetKept(); kept.provideSender(sender); });
afterEach(() => { vi.restoreAllMocks(); kept.forgetKept(); fs.rmSync(path.join(dir, 'review-copies'), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
afterAll(async () => { for (const one of [home, bridge]) await new Promise((resolve) => { one.close(resolve); }); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

describe('taking one on', () => {
  it('shares nothing while there is no part here that can send it', async () => {
    kept.forgetKept();
    expect((await call('POST', '/bridge/reviews', order())).status).toBe(404);
    const { bridgeCapabilities } = await import('../server/services/bridge.js');
    expect((await bridgeCapabilities()).features).not.toContain('keep-reviews');
    kept.provideSender(sender);
    expect((await bridgeCapabilities()).features).toContain('keep-reviews');
  });
  it('checks the copy byte for byte, asks the review, and only then offers it', async () => {
    const one = order();
    expect((await call('POST', '/bridge/reviews', one)).json.review).toMatchObject({ state: 'waiting', title: 'Rough cut' });
    await expect(kept.openCopy(String(one.id))).rejects.toMatchObject({ code: 'review-waiting' });
    expect(asked).toEqual([]);
    const { json } = await hand(one.id);
    expect(json.review).toMatchObject({ state: 'on', people: ['Maya'], bytes: COPY.length });
    expect(asked).toEqual([{ state: 'on', sent: 0, heard: 0, tell: [], over: [], ways: [], key: `Bearer ${String(one.id)}.${KEY}` }]);
    expect((await bytesOf(await kept.openCopy(String(one.id)))).equals(COPY)).toBe(true);
    expect((await bytesOf(await kept.openCopy(String(one.id), 10, 20))).equals(COPY.subarray(10, 20))).toBe(true);
  });
  it.each([['other bytes', Buffer.alloc(COPY.length, 1)], ['a shorter one', COPY.subarray(1)], ['a longer one', Buffer.concat([COPY, Buffer.from('x')])]])('refuses %s and leaves nothing of it here', async (_name, bytes) => {
    const one = order();
    await call('POST', '/bridge/reviews', one);
    expect((await hand(one.id, bytes)).status).toBe(409);
    expect(await state(String(one.id))).toBe('gone');
    expect(fs.existsSync(folder(String(one.id)))).toBe(false);
  });
  it('says there isn’t enough room before anything is sent', async () => {
    vi.spyOn(fs.promises, 'statfs').mockResolvedValue({ bavail: 1, bsize: 4096 } as never);
    const refused = await call('POST', '/bridge/reviews', order());
    expect(refused.status).toBe(507);
    expect(refused.json.error.message).toMatch(/Nothing was shared/);
  });
  it.each([
    ['a path for an id', { id: '../../settings' }], ['no key', { key: '' }], ['a last day gone by', { until: '2020-01-01T00:00:00Z' }], ['no end to what it sends', { mostSent: 0 }], ['a web page for a copy', { mime: 'text/html' }], ['too much', { bytes: 1e15 }],
    ['an address inside a network', { home: 'http://192.168.1.1' }], ['an address with more on it', { home: 'https://review.example/r/1' }], ['a file for an address', { home: 'file:///etc' }],
  ])('refuses %s', async (_name, more) => { expect((await call('POST', '/bridge/reviews', order(more))).status).toBe(400); });
  it('answers no other website, and tells nobody the key or where the copy is', async () => {
    const id = await share();
    expect((await call('GET', `/bridge/reviews/${id}`, undefined, { Origin: 'https://elsewhere.example', 'X-Framely-Bridge': '1' })).status).toBe(403);
    expect((await call('POST', `/bridge/reviews/${id}/stop`, {}, { Origin: 'https://elsewhere.example', 'Content-Type': 'text/plain' })).status).toBe(403);
    const status = await call('GET', '/bridge/status', undefined, {});
    expect(status.json.hosting.reviews).toHaveLength(1);
    expect(JSON.stringify(status.json) + JSON.stringify((await call('GET', `/bridge/reviews/${id}`)).json)).not.toMatch(new RegExp(`${KEY}|review-copies|${dir.replace(/\\/g, '.')}`));
  });
});

describe('when it stops', () => {
  it('ends in the middle when it is paused, and goes on only after a new yes', async () => {
    const id = await share();
    const stream = await kept.openCopy(id);
    const over = new Promise((resolve) => { stream.once('close', resolve); });
    expect((await call('POST', `/bridge/reviews/${id}/pause`)).json.review.state).toBe('paused');
    await over;
    await expect(kept.openCopy(id)).rejects.toMatchObject({ code: 'review-paused' });
    expect((await call('POST', `/bridge/reviews/${id}/resume`)).json.review.state).toBe('on');
    expect((await kept.openCopy(id)).destroy()).toBeTruthy();
  });
  it('deletes the copy when the review says it is over', async () => {
    const id = await share();
    const stream = await kept.openCopy(id);
    const closed = new Promise((resolve) => { stream.once('close', resolve); });
    answers = () => ({ status: 410 });
    await call('POST', `/bridge/reviews/${id}/resume`);
    await closed;
    expect(await state(id)).toBe('gone');
    expect(fs.existsSync(folder(id))).toBe(false);
  });
  it('is paused from the review’s side too', async () => {
    const id = await share();
    answers = yes({ state: 'paused' });
    await call('POST', `/bridge/reviews/${id}/resume`);
    expect(await state(id)).toBe('paused');
  });
  it('offers nothing once its yes has run out, asleep or offline, and keeps the copy until it can ask', async () => {
    const id = await share();
    answers = () => ({ status: 503 });
    const real = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(real + 101_000);
    await expect(kept.openCopy(id)).rejects.toMatchObject({ code: 'review-asking' });
    expect(fs.existsSync(path.join(folder(id), 'copy'))).toBe(true);
    // The clock put back doesn't bring an old yes to life.
    vi.spyOn(Date, 'now').mockReturnValue(real - 60_000);
    await expect(kept.openCopy(id)).rejects.toMatchObject({ code: 'review-asking' });
    vi.restoreAllMocks();
    answers = yes();
    (await kept.openCopy(id)).destroy();
  });
  it('takes no longer a yes than it allows itself', async () => {
    answers = yes({ seconds: 1e9 });
    const id = await share();
    answers = () => ({ status: 500 });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 151_000);
    await expect(kept.openCopy(id)).rejects.toMatchObject({ code: 'review-asking' });
  });
  it('refuses a copy that has been changed, and one the review no longer lists', async () => {
    const id = await share();
    fs.writeFileSync(path.join(folder(id), 'copy'), Buffer.alloc(COPY.length, 7));
    await expect(kept.openCopy(id)).rejects.toMatchObject({ code: 'review-changed' });
    const other = await share();
    answers = yes({ sha256: 'a'.repeat(64) });
    await call('POST', `/bridge/reviews/${other}/resume`);
    expect(await state(other)).toBe('changed');
  });
  it('sends no more than was allowed, and to no more than two at once', async () => {
    const id = await share({ mostSent: COPY.length * 2 + 10 });
    const [first, second] = [await kept.openCopy(id), await kept.openCopy(id)];
    await expect(kept.openCopy(id, 0, 5)).rejects.toMatchObject({ code: 'busy' });
    await Promise.all([bytesOf(first), bytesOf(second)]);
    (await kept.openCopy(id, 0, 10)).destroy();
    await expect(kept.openCopy(id, 0, 1)).rejects.toMatchObject({ code: 'review-spent' });
  });
  it('stopped here is deleted here, even when the review can’t be told', async () => {
    const id = await share();
    answers = () => ({ status: 500 });
    expect((await call('POST', `/bridge/reviews/${id}/stop`, undefined, {})).json).toEqual({ stopped: true });
    expect(fs.existsSync(folder(id))).toBe(false);
    expect(asked.at(-1)).toMatchObject({ state: 'ended' });
  });
});

describe('Review Hosting', () => {
  it('is off until something is kept or it is turned on, and off stops all of it without forgetting any', async () => {
    expect((await call('GET', '/bridge/reviews')).json.hosting).toMatchObject({ on: false, reviews: [], used: 0 });
    const id = await share();
    expect((await call('GET', '/bridge/reviews')).json.hosting).toMatchObject({ on: true, reviews: [{ id, state: 'on' }], used: COPY.length });
    const stream = await kept.openCopy(id);
    const over = new Promise((resolve) => { stream.once('close', resolve); });
    asked = [];
    expect((await call('POST', '/bridge/reviews/hosting', { on: false })).json.hosting).toMatchObject({ on: false, reviews: [{ id, state: 'off' }] });
    await over;
    expect(ended).toContain(id);
    // The review is told, so nobody is sent here for nothing.
    expect(asked.at(-1)).toMatchObject({ state: 'paused' });
    await expect(kept.openCopy(id)).rejects.toMatchObject({ code: 'review-off' });
    await again();
    expect((await call('GET', '/bridge/reviews')).json.hosting.on).toBe(false);
    expect(fs.existsSync(path.join(folder(id), 'copy'))).toBe(true);
    expect((await call('POST', '/bridge/reviews/hosting', { on: 'yes' })).status).toBe(400);
    expect((await call('POST', '/bridge/reviews/hosting', { on: true })).json.hosting.on).toBe(true);
  });
  it('hands whoever is to be joined to the part that joins them, and passes on what that has to say at once', async () => {
    const join = { id: 'd_1', route: 'direct' as const, notes: [{ id: 7, body: 'an answer' }] };
    answers = yes({ joins: [join], next: 0.5 });
    const id = await share();
    expect(told.at(-1)).toEqual({ id, joins: ['d_1'] });
    asked = [];
    kept.tellReview(id, { tell: [{ join: 'd_1', body: 'a call' }] });
    kept.tellReview(id, { over: [{ join: 'd_1', went: 'direct' }] });
    await vi.waitFor(() => { expect(asked.flatMap((one) => one.over)).toEqual([{ join: 'd_1', went: 'direct' }]); });
    expect(asked[0]).toMatchObject({ heard: 7, tell: [{ join: 'd_1', body: 'a call' }] });
    // Somebody is there: it asks again by itself, and soon.
    const so = asked.length;
    await vi.waitFor(() => { expect(asked.length).toBeGreaterThan(so); }, { timeout: 2_000 });
  });
  it('looks for somebody with real WebRTC, and asks no server it wasn’t given', async () => {
    const spoken: string[] = [];
    const send = vi.spyOn(dgram.Socket.prototype, 'send').mockImplementation(function (this: dgram.Socket, ...args: unknown[]) { spoken.push(args.filter((one) => typeof one === 'string').join(' ')); });
    const found: string[] = [];
    // An address needs no finding: some versions of Node still ask (22 does as a socket is opened, 24 doesn't).
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((name: string, ...rest: unknown[]) => {
      const answer = rest.at(-1) as (error: Error | null, address?: string, family?: number) => void;
      if (net.isIP(name)) return answer(null, name, net.isIP(name));
      found.push(name);
      answer(new Error('not in a test'));
    }) as unknown as typeof dns.lookup);
    process.env.FRAMELY_BRIDGE_TEST_ADDRESS = '127.0.0.1';
    try {
      (await import('../server/services/reviewSending.js')).startSending();
      answers = yes({ joins: [{ id: 'd_2', route: 'direct', notes: [], ways: { servers: [], seconds: null } }], next: 0.3 });
      const id = await share();
      await vi.waitFor(() => { expect(asked.flatMap((one) => one.tell).map((one) => one.body).join()).toContain('candidate'); }, { timeout: 10_000 });
      await new Promise((resolve) => { setTimeout(resolve, 500); });
      const said = asked.flatMap((one) => one.tell).map((one) => one.body).join('\n');
      expect(said).toContain('127.0.0.1');
      expect(said).not.toMatch(/srflx|relay /);
      expect(`${spoken.join(' ')} ${found.join(' ')}`).not.toMatch(/stun|google|19302/i);
      await call('DELETE', `/bridge/reviews/${id}`);
    } finally {
      delete process.env.FRAMELY_BRIDGE_TEST_ADDRESS;
      send.mockRestore();
      lookup.mockRestore();
      kept.provideSender(sender);
    }
  }, 30_000);
  it('sends the whole copy to somebody the review names, over real WebRTC', async () => {
    process.env.FRAMELY_BRIDGE_TEST_ADDRESS = '127.0.0.1';
    const { RTCPeerConnection: Line } = await import('werift');
    const line = new Line({ iceServers: [], iceUseDefaultStunServer: false, iceInterfaceAddresses: { udp4: '127.0.0.1' } });
    const parts: Buffer[] = [];
    const words: string[] = [];
    line.ondatachannel = ({ channel }) => {
      channel.onmessage = ({ data }) => {
        if (typeof data !== 'string') { parts.push(Buffer.from(data)); return; }
        const { kind } = JSON.parse(data) as { kind: string };
        words.push(kind);
        if (kind === 'file') channel.send(JSON.stringify({ kind: 'ready' }));
        if (kind === 'end') channel.send(JSON.stringify({ kind: 'whole' }));
      };
    };
    try {
      (await import('../server/services/reviewSending.js')).startSending();
      const join = (notes: Array<{ id: number; body: string }>) => yes({ joins: [{ id: 'd_3', route: 'direct', notes, ways: { servers: [], seconds: null } }], next: 0.3 });
      answers = join([]);
      const id = await share();
      const said = (): Array<{ description?: { type: 'offer'; sdp: string } }> => asked.flatMap((one) => one.tell).map((one) => JSON.parse(one.body) as { description?: { type: 'offer'; sdp: string } });
      await vi.waitFor(() => { expect(said().some((one) => one.description)).toBe(true); }, { timeout: 10_000 });
      await line.setRemoteDescription(said().find((one) => one.description)!.description!);
      await line.setLocalDescription(await line.createAnswer());
      answers = join([{ id: 1, body: JSON.stringify({ description: { type: 'answer', sdp: line.localDescription!.sdp } }) }]);
      await vi.waitFor(() => { expect(words).toContain('end'); }, { timeout: 20_000 });
      expect(words).toEqual(['file', 'end']);
      expect(Buffer.concat(parts).equals(COPY)).toBe(true);
      await call('DELETE', `/bridge/reviews/${id}`);
    } finally {
      delete process.env.FRAMELY_BRIDGE_TEST_ADDRESS;
      await line.close();
      kept.provideSender(sender);
    }
  }, 45_000);
  it('counts only what was read of a copy that stopped part way', async () => {
    const id = await share({ mostSent: COPY.length + 70_000 });
    const stream = await kept.openCopy(id);
    await new Promise((resolve) => { stream.once('data', resolve); });
    stream.destroy();
    await new Promise((resolve) => { stream.once('close', resolve); });
    const { sent } = (await call('GET', `/bridge/reviews/${id}`)).json.review;
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThanOrEqual(65_536 * 2);
  });
});

describe('after a restart', () => {
  it('goes on by itself only where that was asked for', async () => {
    const [on, off] = [await share({ again: true }), await share()];
    asked = [];
    await again();
    await vi.waitFor(async () => { expect(await state(on)).toBe('on'); });
    expect(await state(off)).toBe('paused');
    expect(asked.find((one) => one.key?.includes(off))?.state).toBe('paused');
    expect((await call('POST', `/bridge/reviews/${off}/resume`)).json.review.state).toBe('on');
  });
  it('waits for the review’s yes, and deletes what is past its day, was changed or is over', async () => {
    const ids = [await share({ again: true }), await share({ again: true }), await share({ again: true })];
    fs.writeFileSync(path.join(folder(ids[0]!), 'copy'), Buffer.alloc(COPY.length, 7));
    const file = path.join(folder(ids[1]!), 'share.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), until: '2020-01-01T00:00:00Z' }));
    answers = () => ({ status: 503 });
    await again();
    expect(await state(ids[0]!)).toBe('gone');
    expect(await state(ids[1]!)).toBe('gone');
    expect(await state(ids[2]!)).toBe('asking');
    await expect(kept.openCopy(ids[2]!)).rejects.toMatchObject({ code: 'review-asking' });
    answers = () => ({ status: 410 });
    await call('POST', `/bridge/reviews/${ids[2]!}/resume`);
    expect(fs.readdirSync(path.join(dir, 'review-copies'))).toEqual(['hosting.json']);
  });
});

// The tray's own window (installers/windows/tray/FramelyBridgeTray.cs HostingForm), compiled with Windows' csc and drawn off
// the screen from what the Bridge says: every review is listed, and each press asks the Bridge for just that.
describe('the tray’s Review Hosting window', () => {
  const csc = ['Framework64', 'Framework'].map((framework) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe')).find((candidate) => fs.existsSync(candidate));
  it.skipIf(process.platform !== 'win32' || !csc)('lists what is kept, and pauses, resumes and turns it off', () => {
    const [tray, made] = [path.join(process.cwd(), 'installers', 'windows', 'tray'), fs.mkdtempSync(path.join(os.tmpdir(), 'framely-tray-hosting-'))];
    const exe = path.join(made, 'harness.exe');
    execFileSync(csc!, ['/nologo', '/codepage:65001', '/target:exe', '/main:ReviewHostingHarness', '/r:System.Web.Extensions.dll', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', `/out:${exe}`, path.join(tray, 'FramelyBridgeTray.cs'), path.join(tray, 'tests', 'ReviewHostingHarness.cs')], { stdio: 'pipe' });
    const one = { until: '2027-01-04T18:00:00Z', bytes: 142_000_000, sent: 0, mostSent: 1_420_000_000, again: false, going: 0, words: '' };
    fs.writeFileSync(path.join(made, 'h.json'), JSON.stringify({ on: true, used: 184e6, free: 412e9, reviews: [{ ...one, id: 'k_1', title: 'Coastline & harbour', state: 'on', people: ['Maya'] }, { ...one, id: 'k_2', title: 'Trailer', state: 'paused', words: 'Paused', people: [] }] }));
    const said = execFileSync(exe, [path.join(made, 'h.json'), path.join(made, 'h.png'), 'Pause', 'Resume', 'Host reviews from this computer'], { encoding: 'utf8' });
    for (const words of ['Coastline & harbour', 'For Maya.', 'Trailer', 'Paused', '[x] Host reviews from this computer', '(button) Stop and delete the copy…']) expect(said).toContain(words);
    expect(said.split(/\r?\n/).filter((line) => line.startsWith('press '))).toEqual([expect.stringMatching(/^press k_1 pause/), expect.stringMatching(/^press k_2 resume/), expect.stringMatching(/^press - hosting .*false/)]);
    fs.rmSync(made, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 60_000);
});
