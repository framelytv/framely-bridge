/**
 * Getting a port. The first is the Bridge's own; a computer can refuse it - another program has it, or Windows has set
 * it aside for its own networking (EACCES, different ports after each restart) - and then the next is tried. Framely
 * looks in the same places (shared/bridge.ts), so nobody has to know.
 */

import type { Server } from 'node:http';

export type PortTrouble = { reason: 'port-in-use' | 'port-kept' | 'start-failed'; message: string };

/** Listens on the first port that can be had, and answers with it; else throws what the last one said. */
export async function listenOnFirst(server: Server, ports: readonly number[], host: string, passed: (port: number, next: number, code: string) => void = () => undefined): Promise<number> {
  for (const [index, port] of ports.entries()) {
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error): void => { server.off('listening', done); reject(error); };
        const done = (): void => { server.off('error', failed); resolve(); };
        server.once('error', failed);
        server.once('listening', done);
        server.listen(port, host);
      });
      // The port actually bound, not the one asked for: the tray shows what is true.
      const address = server.address();
      return typeof address === 'object' && address ? address.port : port;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      const next = ports[index + 1];
      if ((code !== 'EADDRINUSE' && code !== 'EACCES') || next === undefined) throw error;
      passed(port, next, code);
    }
  }
  throw new Error('No port to listen on.');
}

/** What went wrong, for the person to read in the Bridge's own window. */
export function portTrouble(error: unknown, ports: readonly number[]): PortTrouble {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'EACCES') return { reason: 'port-kept', message: 'This computer is keeping the ports Framely Bridge uses for itself. Restart the computer: it usually chooses others.' };
  if (code === 'EADDRINUSE') return { reason: 'port-in-use', message: `${ports.length > 1 ? 'Every port Framely Bridge can use is' : `Port ${ports[0]} is`} taken by another program, so Framely cannot reach the Bridge. Close that program, then restart Framely Bridge.` };
  return { reason: 'start-failed', message: 'Framely Bridge could not start. The log has the details.' };
}
