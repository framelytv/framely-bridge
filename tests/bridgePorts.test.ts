/** Framely Bridge where the computer won't let it have its own port (server/bridge/listen.ts). */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { listenOnFirst, portTrouble } from '../server/bridge/listen.js';
import { BRIDGE_PORT, BRIDGE_PORTS } from '../shared/bridge.js';

const open: http.Server[] = [];
const fresh = (): http.Server => { const server = http.createServer(); open.push(server); return server; };
const portOf = (server: http.Server): number => (server.address() as AddressInfo).port;
afterEach(async () => { await Promise.all(open.splice(0).map((server) => new Promise((resolve) => server.close(resolve)))); });

/** A computer that keeps some ports for itself, as Windows does: asking for one is refused. */
function keeping(server: http.Server, kept: number[]): http.Server {
  const real = server.listen.bind(server) as (port: number, host: string) => http.Server;
  server.listen = ((port: number, host: string) => {
    if (!kept.includes(port)) return real(port, host);
    process.nextTick(() => server.emit('error', Object.assign(new Error(`listen EACCES: permission denied ${host}:${port}`), { code: 'EACCES' })));
    return server;
  }) as typeof server.listen;
  return server;
}

describe('getting a port', () => {
  it('goes to the next when one is taken or kept back, and says which it has', async () => {
    const taken = fresh();
    await listenOnFirst(taken, [0], '127.0.0.1');
    const passed: string[] = [];
    const server = keeping(fresh(), [BRIDGE_PORT]);
    const port = await listenOnFirst(server, [BRIDGE_PORT, portOf(taken), 0], '127.0.0.1', (from, _next, code) => passed.push(`${from} ${code}`));
    expect(passed).toEqual([`${BRIDGE_PORT} EACCES`, `${portOf(taken)} EADDRINUSE`]);
    expect(port).toBe(portOf(server));
    expect(server.listenerCount('error')).toBe(0);
  });

  it('says in plain words what is wrong when none can be had', async () => {
    const failed = await listenOnFirst(keeping(fresh(), [...BRIDGE_PORTS]), BRIDGE_PORTS, '127.0.0.1').catch((error: unknown) => error);
    expect(portTrouble(failed, BRIDGE_PORTS)).toMatchObject({ reason: 'port-kept', message: expect.stringContaining('Restart the computer') });
    expect(portTrouble({ code: 'EADDRINUSE' }, [9000]).message).toContain('Port 9000 is taken');
    expect(portTrouble(new Error('other'), BRIDGE_PORTS).reason).toBe('start-failed');
  });

  it('keeps them far enough apart that no one stretch Windows sets aside holds two', () => {
    expect(BRIDGE_PORTS[0]).toBe(BRIDGE_PORT);
    for (const [index, port] of BRIDGE_PORTS.slice(1).entries()) expect(port - BRIDGE_PORTS[index]!).toBeGreaterThan(5000);
  });
});
