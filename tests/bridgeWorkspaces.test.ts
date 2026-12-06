/**
 * Framely Bridge's workspace folders (server/services/bridgeWorkspaces.ts), through the real HTTP API: only folders the
 * person approved, by an opaque id; paths kept inside the folder whatever a request tries (traversal, absolute paths,
 * drives, links and junctions that lead out); writes only to Framely's own places, never over the person's files;
 * ranges for playback; a token for video elements; foreign pages and requests without the product's header refused.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BRIDGE_REQUEST_HEADER, BRIDGE_ROUTES } from '../shared/bridge.js';

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

let server: http.Server;
let base = '';
let dataDir = '';
let root = '';
let outside = '';
const saved: Record<string, string | undefined> = {};
const APP = 'https://framely.example';
const fromApp = { Origin: APP, [BRIDGE_REQUEST_HEADER]: '1' };

function request(method: string, url: string, headers: Record<string, string> = {}, body?: Buffer | string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const target = new URL(base);
    const data = body === undefined ? undefined : Buffer.from(body);
    const req = http.request({ host: target.hostname, port: target.port, path: url, method, headers: { Host: '127.0.0.1', ...(data ? { 'Content-Length': String(data.length) } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

const json = (reply: Reply): Record<string, unknown> => JSON.parse(reply.body.toString('utf8')) as Record<string, unknown>;
const q = (value: string): string => encodeURIComponent(value);

let id = '';

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bw-data-'));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bw-root-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bw-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'not yours');
  fs.mkdirSync(path.join(root, 'Shoot', 'Day 01'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Shoot', 'Day 01', 'A001.mp4'), Buffer.alloc(10_000, 7));
  fs.writeFileSync(path.join(root, 'notes.txt'), 'the person’s own');
  // A junction (no special rights needed on Windows) and a link that lead out of the folder.
  fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'secret-link.txt'));
  } catch {
    // Creating a file symlink can need rights Windows does not give; the junction covers the case.
  }
  Object.assign(saved, { FRAMELY_RUNTIME: process.env.FRAMELY_RUNTIME, FRAMELY_ENV: process.env.FRAMELY_ENV, FRAMELY_BRIDGE_ORIGINS: process.env.FRAMELY_BRIDGE_ORIGINS, FRAMELY_BRIDGE_DATA_DIR: process.env.FRAMELY_BRIDGE_DATA_DIR, FRAMELY_DATA_DIR: process.env.FRAMELY_DATA_DIR });
  Object.assign(process.env, { FRAMELY_RUNTIME: 'bridge', FRAMELY_ENV: 'development', FRAMELY_BRIDGE_ORIGINS: APP, FRAMELY_BRIDGE_DATA_DIR: dataDir, FRAMELY_DATA_DIR: '' });
  const { resetBaseConfig } = await import('../server/lib/baseConfig.js');
  resetBaseConfig();
  const { createBridgeApp } = await import('../server/bridge/app.js');
  server = http.createServer(createBridgeApp());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // The person approves the folder (in tests, without the dialog).
  const { approveFolder } = await import('../server/services/bridgeWorkspaces.js');
  id = (await approveFolder(root)).id;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of [dataDir, root, outside]) fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  const { _forTests } = await import('../server/services/bridgeWorkspaces.js');
  _forTests.reset();
});

describe('a Bridge workspace folder', () => {
  it('is known by an opaque id and its name; its path never reaches a page', async () => {
    expect(id).toMatch(/^bw_[0-9a-f]{32}$/);
    const listed = await request('GET', BRIDGE_ROUTES.workspaces, fromApp);
    expect(listed.status).toBe(200);
    expect(json(listed).workspaces).toEqual([{ id, name: path.basename(root) }]);
    expect(listed.body.toString()).not.toContain(root.replace(/\\/g, '\\\\'));
    expect(listed.body.toString()).not.toContain(os.tmpdir().replace(/\\/g, '\\\\'));
  });

  it('lists the person’s folders, leaving out links that lead outside', async () => {
    const top = json(await request('GET', `${BRIDGE_ROUTES.workspaceList(id)}?dir=`, fromApp)).entries as Array<{ path: string; kind: string }>;
    expect(top.map((entry) => entry.path).sort()).toEqual(['Shoot', 'notes.txt']);
    const day = json(await request('GET', `${BRIDGE_ROUTES.workspaceList(id)}?dir=${q('Shoot/Day 01')}`, fromApp)).entries as Array<{ path: string; size: number }>;
    expect(day).toMatchObject([{ path: 'Shoot/Day 01/A001.mp4', kind: 'file', size: 10_000 }]);
  });

  it('refuses every path that leaves the folder: traversal, absolute, drives, encoded, and links out', async () => {
    const attempts = ['../secret.txt', '..%2Fsecret.txt', 'Shoot/../../secret.txt', '..\\..\\secret.txt', path.join(outside, 'secret.txt'), '/etc/passwd', 'C:\\Windows\\win.ini', 'file:///etc/passwd', 'escape/secret.txt', 'secret-link.txt', ''];
    for (const attempt of attempts) {
      const reply = await request('GET', `${BRIDGE_ROUTES.workspaceFile(id)}?path=${q(attempt)}`, fromApp);
      expect([400, 404], attempt).toContain(reply.status);
      expect(reply.body.toString(), attempt).not.toContain('not yours');
    }
    // Listing through the junction is refused too.
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList(id)}?dir=escape`, fromApp)).status).toBe(400);
  });

  it('serves a file whole or in ranges, for playback', async () => {
    const whole = await request('GET', `${BRIDGE_ROUTES.workspaceFile(id)}?path=${q('Shoot/Day 01/A001.mp4')}`, fromApp);
    expect(whole.status).toBe(200);
    expect(whole.body.length).toBe(10_000);
    expect(whole.headers['accept-ranges']).toBe('bytes');
    const part = await request('GET', `${BRIDGE_ROUTES.workspaceFile(id)}?path=${q('Shoot/Day 01/A001.mp4')}`, { ...fromApp, Range: 'bytes=100-199' });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 100-199/10000');
    expect(part.body.length).toBe(100);
    const tail = await request('GET', `${BRIDGE_ROUTES.workspaceFile(id)}?path=${q('Shoot/Day 01/A001.mp4')}`, { ...fromApp, Range: 'bytes=-10' });
    expect(tail.headers['content-range']).toBe('bytes 9990-9999/10000');
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceFile(id)}?path=${q('Shoot/Day 01/A001.mp4')}`, { ...fromApp, Range: 'bytes=20000-' })).status).toBe(416);
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceFile(id)}?path=${q('Shoot/Day 01/A001.mp4')}`, { ...fromApp, Range: 'bytes=0-1,5-9' })).status).toBe(416);
  });

  it('writes only Framely’s own files, whole, and never over the person’s', async () => {
    const write = (where: string, body: string): Promise<Reply> => request('POST', `${BRIDGE_ROUTES.workspaceWrite(id)}?path=${q(where)}`, { ...fromApp, 'Content-Type': 'application/octet-stream' }, body);
    expect((await write('Episode.framelyws', '{"a":1}')).status).toBe(200);
    expect((await write('Episode.framelyws', '{"a":2}')).status).toBe(200);
    expect(fs.readFileSync(path.join(root, 'Episode.framelyws'), 'utf8')).toBe('{"a":2}');
    expect((await write('.framely/recovery/history.json', '[]')).status).toBe(200);
    expect((await write('Exports/final.mp3', 'mp3')).status).toBe(200);
    // Exports and Media are never replaced: Framely picks a free name.
    expect((await write('Exports/final.mp3', 'other')).status).toBe(409);
    expect(fs.readFileSync(path.join(root, 'Exports', 'final.mp3'), 'utf8')).toBe('mp3');
    // The person's own files and folders are not Framely's to write.
    expect((await write('notes.txt', 'overwritten')).status).toBe(403);
    expect((await write('Shoot/Day 01/A001.mp4', 'x')).status).toBe(403);
    expect(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8')).toBe('the person’s own');
    // Nor anywhere outside, by any spelling.
    for (const attempt of ['../outside.framelyws', '.framely/../../outside.txt', 'escape/.framely/x', path.join(outside, 'x.framelyws')]) {
      expect([400, 403], attempt).toContain((await write(attempt, 'x')).status);
    }
    expect(fs.readdirSync(outside)).toEqual(['secret.txt']);
    // No temporary file is left behind.
    expect(fs.readdirSync(root).filter((name) => name.endsWith('.framely-part'))).toEqual([]);
  });

  it('removes only Framely’s own files', async () => {
    fs.mkdirSync(path.join(root, '.framely', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(root, '.framely', 'cache', 'x.bin'), 'x');
    expect((await request('POST', `${BRIDGE_ROUTES.workspaceRemove(id)}?path=${q('.framely/cache/x.bin')}`, fromApp)).status).toBe(200);
    expect(fs.existsSync(path.join(root, '.framely', 'cache', 'x.bin'))).toBe(false);
    expect((await request('POST', `${BRIDGE_ROUTES.workspaceRemove(id)}?path=${q('notes.txt')}`, fromApp)).status).toBe(403);
    expect(fs.existsSync(path.join(root, 'notes.txt'))).toBe(true);
  });

  it('lets a video element play with a token, and nothing without one', async () => {
    const token = json(await request('POST', BRIDGE_ROUTES.workspaceToken(id), fromApp)).token as string;
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    // A video element sends the page's origin but cannot send the product's header.
    const played = await request('GET', `${BRIDGE_ROUTES.workspaceMedia(id)}?path=${q('Shoot/Day 01/A001.mp4')}&t=${token}`, { Origin: APP, Range: 'bytes=0-99' });
    expect(played.status).toBe(206);
    expect(played.headers['access-control-allow-origin']).toBe(APP);
    expect(String(played.headers['access-control-expose-headers'])).toContain('Content-Range');
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceMedia(id)}?path=${q('Shoot/Day 01/A001.mp4')}&t=${'0'.repeat(48)}`, { Origin: APP })).status).toBe(403);
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceMedia(id)}?path=${q('Shoot/Day 01/A001.mp4')}`, { Origin: APP })).status).toBe(403);
    // A token opens its own workspace's files only, and no path outside.
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceMedia(id)}?path=${q('escape/secret.txt')}&t=${token}`, { Origin: APP })).status).toBe(400);
  });

  it('answers no other website, and no page request without the product’s header', async () => {
    expect((await request('GET', BRIDGE_ROUTES.workspaces, { Origin: 'https://evil.example', [BRIDGE_REQUEST_HEADER]: '1' })).status).toBe(403);
    expect((await request('GET', BRIDGE_ROUTES.workspaces, { Origin: APP })).status).toBe(403);
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceFile(id)}?path=notes.txt`, { Origin: APP })).status).toBe(403);
  });

  it('knows only approved workspaces, and forgets one when asked - the folder untouched', async () => {
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList('bw_' + '0'.repeat(32))}?dir=`, fromApp)).status).toBe(404);
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList('../../etc')}?dir=`, fromApp)).status).toBe(404);
    const { approveFolder } = await import('../server/services/bridgeWorkspaces.js');
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bw-other-'));
    const second = await approveFolder(other);
    expect((await request('POST', BRIDGE_ROUTES.workspaceForget(second.id), fromApp)).status).toBe(200);
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList(second.id)}?dir=`, fromApp)).status).toBe(404);
    expect(fs.existsSync(other)).toBe(true);
    fs.rmSync(other, { recursive: true, force: true });
  });

  it('reads the approvals again when the tray removed one', async () => {
    const file = path.join(dataDir, 'workspaces.json');
    const registry = JSON.parse(fs.readFileSync(file, 'utf8')) as { workspaces: Array<{ id: string }> };
    const { approveFolder } = await import('../server/services/bridgeWorkspaces.js');
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bw-tray-'));
    const third = await approveFolder(other);
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList(third.id)}?dir=`, fromApp)).status).toBe(200);
    // The tray rewrites the file without it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(file, JSON.stringify({ version: 1, workspaces: registry.workspaces }));
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList(third.id)}?dir=`, fromApp)).status).toBe(404);
    fs.rmSync(other, { recursive: true, force: true });
  });

  // The tray's own code (installers/windows/tray/FramelyBridgeTray.cs WorkspaceApprovals), compiled with Windows' csc
  // and a small harness: "Remove Framely's access" removes exactly that folder, keeps the others, and the Bridge stops
  // serving it at once.
  const csc = ['Framework64', 'Framework'].map((framework) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe')).find((candidate) => fs.existsSync(candidate));
  it.skipIf(process.platform !== 'win32' || !csc)('the tray’s own revocation removes exactly that folder, and the Bridge stops serving it', async () => {
    const { execFileSync } = await import('node:child_process');
    const tray = path.join(process.cwd(), 'installers', 'windows', 'tray');
    const exe = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'framely-tray-harness-')), 'harness.exe');
    execFileSync(csc!, ['/nologo', '/codepage:65001', '/target:exe', '/main:WorkspaceApprovalsHarness', '/r:System.Web.Extensions.dll', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', `/out:${exe}`, path.join(tray, 'FramelyBridgeTray.cs'), path.join(tray, 'tests', 'WorkspaceApprovalsHarness.cs')], { stdio: 'pipe' });
    const file = path.join(dataDir, 'workspaces.json');
    const { approveFolder } = await import('../server/services/bridgeWorkspaces.js');
    const folders = [fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bw-tray-a-')), fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bw-tray-b-'))];
    const [gone, stays] = [await approveFolder(folders[0]!), await approveFolder(folders[1]!)];
    const before = execFileSync(exe, ['list', file], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    expect(before).toEqual(expect.arrayContaining([id, gone.id, stays.id]));
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList(gone.id)}?dir=`, fromApp)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    execFileSync(exe, ['revoke', file, gone.id], { stdio: 'pipe' });
    // The others kept, as they were; the folder itself untouched.
    expect(execFileSync(exe, ['list', file], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean).sort()).toEqual(before.filter((one) => one !== gone.id).sort());
    expect(fs.existsSync(folders[0]!)).toBe(true);
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList(gone.id)}?dir=`, fromApp)).status).toBe(404);
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList(stays.id)}?dir=`, fromApp)).status).toBe(200);
    expect((await request('GET', `${BRIDGE_ROUTES.workspaceList(id)}?dir=`, fromApp)).status).toBe(200);
    for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true });
    fs.rmSync(path.dirname(exe), { recursive: true, force: true });
  }, 60_000);
});
