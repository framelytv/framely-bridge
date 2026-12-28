/**
 * Framely Bridge's front door, without a platform in sight: what it
 * answers, whom it answers, and what it refuses before any tool runs -
 * foreign origins, requests that are not the product's, anything that is
 * not a single supported video link, and every general-purpose shape a
 * companion must never have (a command, a path, an execute endpoint).
 */

import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BRIDGE_PROTOCOL, BRIDGE_REQUEST_HEADER } from '../shared/bridge.js';
import { acceptedLink } from '../server/services/bridge.js';
import { importRequestOf } from '../server/routes/bridge.js';

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server;
let base = '';
const saved: Record<string, string | undefined> = {};
const ENV: Record<string, string> = {
  FRAMELY_RUNTIME: 'bridge',
  FRAMELY_ENV: 'development',
  FRAMELY_DATA_DIR: '',
  FRAMELY_BRIDGE_ORIGINS: 'https://framely.example',
};

const APP = 'https://framely.example';

function request(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const headers: Record<string, string> = { Host: '127.0.0.1', ...(options.headers ?? {}) };
    if (options.body) headers['Content-Type'] = 'application/json';
    const req = http.request({ host: url.hostname, port: url.port, path, method: options.method ?? 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** As the product's page would call: from its origin, with its header. */
const fromApp = (path: string, options: { method?: string; body?: string } = {}): Promise<Reply> => request(path, { ...options, headers: { Origin: APP, [BRIDGE_REQUEST_HEADER]: '1' } });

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

describe('what the Bridge accepts as a link', () => {
  it('single videos on supported platforms, normalised', () => {
    expect(acceptedLink('https://www.youtube.com/watch?v=jNQXAC9IVRw&t=3')).toEqual({ url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', platform: 'youtube' });
    expect(acceptedLink('https://youtube.com/shorts/tPEE9ZwTmy0').platform).toBe('shorts');
    expect(acceptedLink('https://www.tiktok.com/@tiktok/video/7106594312292453675').platform).toBe('tiktok');
    expect(acceptedLink('https://www.instagram.com/reel/C0WpFTUrDX1/').platform).toBe('instagram');
    expect(acceptedLink('https://x.com/SpaceX/status/1732824684683784516').platform).toBe('x');
  });

  it('nothing else: playlists, files, paths, commands, other sites', () => {
    for (const bad of [
      'https://www.youtube.com/playlist?list=PL1234567890abcdef',
      'file:///etc/passwd',
      'C:\\Windows\\System32\\cmd.exe',
      '/usr/bin/yt-dlp --exec rm',
      'https://example.com/video.mp4',
      'https://www.youtube.com/watch?v=x; rm -rf /',
      'ftp://youtube.com/watch?v=jNQXAC9IVRw',
      '',
      'x'.repeat(3000),
    ]) {
      expect(() => acceptedLink(bad), bad).toThrow();
    }
    expect(() => acceptedLink(42)).toThrow();
    expect(() => acceptedLink({ url: 'https://youtu.be/x' })).toThrow();
  });
});

describe('the Bridge over HTTP', () => {
  it('answers its health check and describes itself to the product', async () => {
    const health = await fromApp('/bridge/health');
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ status: 'ok', bridge: true });
    const caps = await fromApp('/bridge/capabilities');
    expect(caps.status).toBe(200);
    const parsed = JSON.parse(caps.body) as { name: string; protocol: number; platforms: Record<string, boolean>; tools: { ytDlp: { available: boolean }; ffmpeg: { available: boolean } }; workspace: { available: boolean }; maxBytes: number };
    expect(parsed.name).toBe('Framely Bridge');
    expect(parsed.protocol).toBe(BRIDGE_PROTOCOL);
    expect(parsed.platforms).toEqual({ youtube: true, shorts: true, tiktok: true, instagram: true, x: true });
    expect(typeof parsed.tools.ytDlp.available).toBe('boolean');
    expect(typeof parsed.tools.ffmpeg.available).toBe('boolean');
    expect(parsed.workspace.available).toBe(true);
    expect(parsed.maxBytes).toBeGreaterThan(0);
    expect(caps.headers['cache-control']).toBe('no-store');
  });

  it('answers the product origin with CORS, including the local-network preflight', async () => {
    const preflight = await request('/bridge/import', { method: 'OPTIONS', headers: { Origin: APP, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': BRIDGE_REQUEST_HEADER } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(APP);
    expect(String(preflight.headers['access-control-allow-headers'])).toContain(BRIDGE_REQUEST_HEADER);
    expect(preflight.headers['access-control-allow-private-network']).toBe('true');
  });

  it('refuses any other website, and a page without the product header', async () => {
    const foreign = await request('/bridge/capabilities', { headers: { Origin: 'https://evil.example', [BRIDGE_REQUEST_HEADER]: '1' } });
    expect(foreign.status).toBe(403);
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    const foreignPreflight = await request('/bridge/import', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    expect(foreignPreflight.headers['access-control-allow-origin']).toBeUndefined();
    const noHeader = await request('/bridge/capabilities', { headers: { Origin: APP } });
    expect(noHeader.status).toBe(403);
    // Not from a page at all (no Origin): the user's own machine; allowed.
    expect((await request('/bridge/health')).status).toBe(200);
  });

  it('refuses what is not a single supported video before any tool runs', async () => {
    for (const bad of ['https://example.com/page', 'https://www.youtube.com/playlist?list=PL1234567890abcdef', 'file:///etc/passwd', '/bin/sh -c id', '']) {
      const reply = await fromApp('/bridge/import', { method: 'POST', body: JSON.stringify({ url: bad }) });
      expect(reply.status, bad).toBe(400);
    }
    expect((await fromApp('/bridge/import', { method: 'POST', body: '{"command":"ls"}' })).status).toBe(400);
    expect((await fromApp('/bridge/import', { method: 'POST', body: 'not json' })).status).toBeGreaterThanOrEqual(400);
  });

  it('has no general endpoints and nothing of the application', async () => {
    for (const path of ['/execute', '/bridge/execute', '/bridge/exec', '/bridge/files', '/bridge/fs/read', '/api/anything', '/app', '/']) {
      const reply = await fromApp(path, { method: 'POST', body: '{}' });
      expect(reply.status, path).toBe(404);
    }
    expect((await fromApp('/bridge/jobs/nope')).status).toBe(404);
    expect((await fromApp('/bridge/jobs/nope/result')).status).toBe(404);
    expect((await fromApp('/bridge/jobs/nope/cancel', { method: 'POST' })).status).toBe(404);
    expect((await fromApp('/bridge/jobs/..%2F..%2Fetc%2Fpasswd/result')).status).toBe(404);
  });

  it('checks every optional import field before any tool runs', async () => {
    const link = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
    const bad = [
      { url: link, quality: 1080 },
      { url: link, quality: { height: 1080, tier: 1000 } },
      { url: link, quality: { height: '1080', tier: 1080 } },
      { url: link, captions: [{ lang: 'en', kind: 'auto' }, { lang: 'fr', kind: 'auto' }, { lang: 'de', kind: 'auto' }, { lang: 'es', kind: 'auto' }, { lang: 'it', kind: 'auto' }] },
      { url: link, captions: [{ lang: '../../etc', kind: 'auto' }] },
      { url: link, captions: [{ lang: 'en', kind: 'both' }] },
      { url: link, proxy: 'yes' },
    ];
    for (const body of bad) expect(() => importRequestOf(body), JSON.stringify(body)).toThrow();
    expect(importRequestOf({ url: link, quality: { height: 1920, tier: 1080 }, captions: [{ lang: 'en', kind: 'auto' }, { lang: 'en', kind: 'auto' }], proxy: true })).toEqual({ quality: { height: 1920, tier: 1080 }, captions: [{ lang: 'en', kind: 'auto' }], proxy: true });
    // And over HTTP, refused with a 400 before any tool runs.
    expect((await fromApp('/bridge/import', { method: 'POST', body: JSON.stringify(bad[0]) })).status).toBe(400);
    // Probing and caption fetching accept only a supported single video, and a well-formed track.
    expect((await fromApp('/bridge/probe', { method: 'POST', body: JSON.stringify({ url: 'file:///etc/passwd' }) })).status).toBe(400);
    expect((await fromApp('/bridge/probe', { method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/playlist?list=PL123' }) })).status).toBe(400);
    expect((await fromApp('/bridge/captions', { method: 'POST', body: JSON.stringify({ url: link, lang: 'en;rm', kind: 'auto' }) })).status).toBe(400);
    expect((await fromApp('/bridge/captions', { method: 'POST', body: JSON.stringify({ url: 'https://evil.example/x', lang: 'en', kind: 'auto' }) })).status).toBe(400);
    expect((await fromApp('/bridge/jobs/nope/proxy')).status).toBe(404);
    // A foreign page gets none of it.
    const foreign = await request('/bridge/probe', { method: 'POST', body: JSON.stringify({ url: link }), headers: { Origin: 'https://evil.example', [BRIDGE_REQUEST_HEADER]: '1' } });
    expect(foreign.status).toBe(403);
  });

  it('tells the Windows tray its live status, and no web page at all', async () => {
    // Any page, the product's own included, names itself in Origin: refused before anything is read.
    for (const origin of [APP, 'https://evil.example', 'null']) {
      const reply = await request('/bridge/status', { headers: { Origin: origin, [BRIDGE_REQUEST_HEADER]: '1' } });
      expect(reply.status, origin).toBe(403);
      expect(reply.body, origin).not.toMatch(/"pid"/);
    }

    const secrets = { FRAMELY_YTDLP_COOKIES: 'C:\\Users\\someone\\secret-cookies.txt', FRAMELY_YTDLP_PROXY: 'http://user:hunter2@proxy.example:8080', FRAMELY_TEST_SECRET: 'session-secret-value' };
    const before = Object.fromEntries(Object.keys(secrets).map((key) => [key, process.env[key]]));
    Object.assign(process.env, secrets);
    try {
      await fromApp('/bridge/health');
      const reply = await request('/bridge/status');
      expect(reply.status).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.headers['access-control-allow-origin']).toBeUndefined();
      const status = JSON.parse(reply.body) as Record<string, unknown>;
      expect(status).toMatchObject({ name: 'Framely Bridge', pid: process.pid, host: '127.0.0.1', port: Number(new URL(base).port), activeImports: 0 });
      expect(typeof status.version).toBe('string');
      expect(typeof status.uptimeSec).toBe('number');
      // "Connected" is honest: the product's page spoke to it moments ago.
      expect(Date.now() - (status.lastAppRequestAt as number)).toBeLessThan(10_000);
      expect(Object.keys(status).sort()).toEqual(['activeImports', 'build', 'components', 'development', 'host', 'hosting', 'install', 'instance', 'lastAppRequestAt', 'name', 'pid', 'port', 'profile', 'startedAt', 'tools', 'transcode', 'uptimeSec', 'version']);
      expect(reply.body).not.toMatch(/hunter2|secret|cookies|proxy\.example|Users|AppData/i);
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('never puts a path, a cookie or a credential in an error', async () => {
    const reply = await fromApp('/bridge/import', { method: 'POST', body: JSON.stringify({ url: 'file:///C:/Users/someone/secret/cookies.txt' }) });
    expect(reply.status).toBe(400);
    expect(reply.body).not.toMatch(/Users|cookies\.txt|secret/);
  });
});
