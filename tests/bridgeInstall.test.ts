/**
 * A packaged Framely Bridge knows what it is made of: the install manifest
 * the build wrote, verified by hashing the files again - a changed or
 * missing component fails, a manifest path can never reach outside the
 * program folder, and the capability report tells the browser the truth
 * about all of it.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BRIDGE_REQUEST_HEADER } from '../shared/bridge.js';
import { installState, readInstallManifest, verifyInstall, type InstallManifest } from '../server/bridge/install.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

function fakeInstall(dir: string): InstallManifest {
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'licenses'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'yt-dlp.exe'), 'yt-dlp-bytes');
  fs.writeFileSync(path.join(dir, 'tools', 'ffmpeg.exe'), 'ffmpeg-bytes');
  fs.writeFileSync(path.join(dir, 'licenses', 'THIRD-PARTY.txt'), 'notices');
  const manifest: InstallManifest = {
    schema: 1,
    name: 'Framely Bridge',
    version: '1.0.0',
    target: 'windows-x64',
    build: 'abc',
    builtAt: '2026-09-20T00:00:00.000Z',
    components: [
      { id: 'bridge', version: '1.0.0', files: [{ path: 'licenses/THIRD-PARTY.txt', sha256: sha('notices'), bytes: 7 }] },
      { id: 'yt-dlp', version: '2026.08.19', files: [{ path: 'tools/yt-dlp.exe', sha256: sha('yt-dlp-bytes'), bytes: 12 }] },
      { id: 'ffmpeg', version: '8.1.2', files: [{ path: 'tools/ffmpeg.exe', sha256: sha('ffmpeg-bytes'), bytes: 12 }] },
    ],
  };
  fs.writeFileSync(path.join(dir, 'install-manifest.json'), JSON.stringify(manifest));
  return manifest;
}

describe('the install manifest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bridge-install-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('verifies every listed file by size and SHA-256', async () => {
    const manifest = fakeInstall(dir);
    expect(readInstallManifest(dir)?.version).toBe('1.0.0');
    const result = await verifyInstall(manifest, dir);
    expect(result.ok).toBe(true);
    expect(result.components.map((component) => component.id)).toEqual(['bridge', 'yt-dlp', 'ffmpeg']);
  });

  it('fails on a changed, truncated or missing component and names it', async () => {
    const manifest = fakeInstall(dir);
    fs.writeFileSync(path.join(dir, 'tools', 'ffmpeg.exe'), 'ffmpeg-byteS');
    let result = await verifyInstall(manifest, dir);
    expect(result.ok).toBe(false);
    expect(result.components.find((component) => component.id === 'ffmpeg')).toMatchObject({ ok: false, failed: ['tools/ffmpeg.exe'] });
    expect(result.components.find((component) => component.id === 'yt-dlp')?.ok).toBe(true);
    fs.rmSync(path.join(dir, 'tools', 'yt-dlp.exe'));
    result = await verifyInstall(manifest, dir);
    expect(result.components.find((component) => component.id === 'yt-dlp')).toMatchObject({ ok: false, failed: ['tools/yt-dlp.exe'] });
  });

  it('never follows a manifest path outside the program folder', async () => {
    const manifest = fakeInstall(dir);
    manifest.components[1]!.files = [{ path: '../../etc/passwd', sha256: 'a'.repeat(64), bytes: 1 }, { path: 'C:\\Windows\\System32\\cmd.exe', sha256: 'a'.repeat(64), bytes: 1 }];
    const result = await verifyInstall(manifest, dir);
    expect(result.components[1]).toMatchObject({ ok: false, failed: ['../../etc/passwd', 'C:\\Windows\\System32\\cmd.exe'] });
  });

  it('reads nothing when there is no manifest (a development Bridge)', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bridge-empty-'));
    expect(readInstallManifest(empty)).toBeNull();
    fs.writeFileSync(path.join(empty, 'install-manifest.json'), '{"schema":9}');
    expect(readInstallManifest(empty)).toBeNull();
    fs.rmSync(empty, { recursive: true, force: true });
  });
});

describe('what a packaged Bridge tells the browser', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bridge-home-'));
  let server: http.Server;
  let base = '';
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    fakeInstall(dir);
    const ENV: Record<string, string> = {
      FRAMELY_RUNTIME: 'bridge',
      FRAMELY_ENV: 'development',
      FRAMELY_DATA_DIR: '',
      FRAMELY_BRIDGE_ORIGINS: 'https://framely.example',
      FRAMELY_BRIDGE_HOME: dir,
    };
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
    await installState(true);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports packaged, platform, verification and autostart in its capabilities', async () => {
    const reply = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const url = new URL(base);
      const req = http.request({ host: url.hostname, port: url.port, path: '/bridge/capabilities', headers: { Host: '127.0.0.1', Origin: 'https://framely.example', [BRIDGE_REQUEST_HEADER]: '1' } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(reply.status).toBe(200);
    const caps = JSON.parse(reply.body) as { install: { packaged: boolean; platform: string; arch: string; verified: boolean | null; autostart: boolean | null } };
    expect(caps.install.packaged).toBe(true);
    expect(['windows', 'macos', 'linux']).toContain(caps.install.platform);
    expect(caps.install.arch).toBe(process.arch);
    expect(caps.install.verified).toBe(true);
    expect(typeof caps.install.autostart).toBe('boolean');
    expect(reply.body).not.toContain(dir.replace(/\\/g, '\\\\'));
  });
});
