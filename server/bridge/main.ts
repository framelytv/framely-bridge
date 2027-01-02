/**
 * Framely Bridge, the program.
 *
 * This is what the installer puts on a computer: one executable (this file
 * bundled with the Node.js runtime, scripts/bridge/build.mjs), a `tools`
 * folder with yt-dlp and FFmpeg, an install manifest, and the licences.
 * It starts with the user's session, listens on 127.0.0.1:8741, does
 * nothing until the Framely page in that user's browser asks for an
 * import, and writes a small log to its own folder in the user profile.
 *
 *   framely-bridge              run (the installer and the session do this)
 *   framely-bridge --verify     hash every bundled component against the
 *                               install manifest; exit 0 when all match
 *   framely-bridge --version
 *   framely-bridge --manifest   print the install manifest
 *   framely-bridge --paths      where everything is, as JSON: the one place
 *                               the Windows tray (installers/windows/tray)
 *                               learns folders, port, web app and releases
 *
 * While it runs it keeps a small state file, bridge.json in its data
 * folder: its process id, the address it actually listens on, and whether
 * it is running, stopped or failed (and why - a port taken by another
 * program, say). The tray reads that file rather than guessing a port.
 * No other arguments exist. Nothing here reads a command, a path or an
 * argument from a request; see routes/bridge.ts for what it answers.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { listenOnFirst, portTrouble } from './listen.js';
import { BRIDGE_PORT, BRIDGE_PORTS, BRIDGE_RELEASE_MANIFEST_URL, BRIDGE_RELEASE_REPO } from '../../shared/bridge.js';
import { INSTALL_MANIFEST_NAME, installDir, installState, instanceId, readInstallManifest } from './install.js';

const LOG_LIMIT_BYTES = 1024 * 1024;

/** The Bridge's own folder in the user profile: settings, install record, log. Never the local app's. */
function bridgeDataDir(): string {
  const explicit = (process.env.FRAMELY_DATA_DIR ?? '').trim();
  if (explicit) return path.resolve(explicit);
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Framely Bridge');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Framely Bridge');
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'framely-bridge');
}

/** Console output goes to bridge.log (a session-started program has no terminal), capped by rotating once. */
function logToFile(dir: string): void {
  const file = path.join(dir, 'bridge.log');
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_LIMIT_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    return;
  }
  const write = (level: string, parts: unknown[]): void => {
    const line = `${new Date().toISOString()} ${level} ${parts.map((part) => (part instanceof Error ? part.message : typeof part === 'string' ? part : JSON.stringify(part))).join(' ')}\n`;
    try {
      fs.appendFileSync(file, line);
    } catch {
      // A full disk must not stop an import.
    }
  };
  console.log = (...parts: unknown[]) => write('info', parts);
  console.error = (...parts: unknown[]) => write('error', parts);
  console.warn = (...parts: unknown[]) => write('warn', parts);
}

interface OtherBridge {
  version: string;
  build: string;
  pid: number | null;
  instance: string | null;
  development: boolean;
}

/**
 * What already answers on the port, if it is a Framely Bridge. Its status
 * says which program it is: only the *same* executable makes this start a
 * harmless duplicate. Another Bridge on the port (a second installation,
 * an old version that survived an update, a development copy) is a
 * conflict to report - taking its answers for this installation's made the
 * tray say "Running" while Framely could not connect.
 */
function bridgeOnPort(port: number): Promise<OtherBridge | null> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/bridge/status', timeout: 1500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => {
        try {
          const status = JSON.parse(body) as Partial<OtherBridge> & { name?: string };
          if (res.statusCode !== 200 || status.name !== 'Framely Bridge') return resolve(null);
          resolve({ version: String(status.version ?? 'unknown'), build: String(status.build ?? ''), pid: typeof status.pid === 'number' ? status.pid : null, instance: typeof status.instance === 'string' ? status.instance : null, development: status.development === true });
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}



async function verifyAndPrint(): Promise<number> {
  const { manifest, verification } = await installState(true);
  if (!manifest || !verification) {
    process.stdout.write(`No ${INSTALL_MANIFEST_NAME} in ${installDir()}: a development Bridge, nothing to verify.\n`);
    return 2;
  }
  for (const component of verification.components) {
    process.stdout.write(`${component.ok ? 'ok     ' : 'FAILED '} ${component.id} ${component.version}${component.failed.length ? ` (${component.failed.join(', ')})` : ''}\n`);
  }
  process.stdout.write(verification.ok ? 'Installation verified.\n' : 'Installation is damaged or incomplete.\n');
  return verification.ok ? 0 : 1;
}

/** The running Bridge's own account of itself, for the tray: never a secret, never a setting. */
interface BridgeState {
  version: string;
  build: string;
  pid: number;
  host: string;
  port: number;
  state: 'running' | 'stopped' | 'error';
  /** Machine-readable cause of an error ('port-in-use', 'other-bridge', 'start-failed'), with a sentence for people. */
  reason?: string;
  message?: string;
  /** For 'other-bridge': which Bridge holds the port. */
  other?: OtherBridge;
  startedAt: string;
  updatedAt: string;
  verified: boolean | null;
}

function writeState(file: string, state: Omit<BridgeState, 'updatedAt'>): void {
  try {
    fs.writeFileSync(file, `${JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2)}\n`);
  } catch {
    // The tray falls back to asking over HTTP; a full disk must not stop the Bridge.
  }
}

/** The web app's address: the first https origin this Bridge answers (production: the product's own). */
function appUrlOf(origins: readonly string[]): string | null {
  const origin = origins.find((candidate) => candidate.startsWith('https://')) ?? origins[0] ?? null;
  return origin ? `${origin}/app` : null;
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const manifest = readInstallManifest();

  // The environment the rest of the server reads; explicit values win, so a developer can still steer it.
  process.env.FRAMELY_RUNTIME = 'bridge';
  process.env.FRAMELY_ENV ||= 'production';
  process.env.FRAMELY_DATA_DIR = bridgeDataDir();
  const tools = path.join(installDir(), 'tools');
  if (!process.env.FRAMELY_BRIDGE_TOOLS && fs.existsSync(tools)) process.env.FRAMELY_BRIDGE_TOOLS = tools;
  if (manifest) {
    process.env.FRAMELY_VERSION ||= manifest.version;
    process.env.FRAMELY_BUILD ||= manifest.build;
    process.env.FRAMELY_BUILT_AT ||= manifest.builtAt;
  }

  if (args.has('--version') || args.has('-v')) {
    process.stdout.write(`Framely Bridge ${manifest?.version ?? process.env.FRAMELY_VERSION ?? 'development'}\n`);
    return;
  }
  if (args.has('--manifest')) {
    process.stdout.write(manifest ? `${JSON.stringify(manifest, null, 2)}\n` : `No ${INSTALL_MANIFEST_NAME} in ${installDir()}.\n`);
    return;
  }
  if (args.has('--verify')) {
    process.exitCode = await verifyAndPrint();
    return;
  }
  if (args.has('--paths')) {
    // Everything the tray shows that is not live, from the same code the Bridge itself runs on.
    const { loadBaseConfig } = await import('../lib/baseConfig.js');
    const { _workspaceRoot } = await import('../services/bridge.js');
    const config = loadBaseConfig();
    const dataDir = config.dataDir ?? bridgeDataDir();
    process.stdout.write(
      `${JSON.stringify(
        {
          name: 'Framely Bridge',
          version: config.buildInfo.version,
          build: config.buildInfo.build,
          installDir: installDir(),
          executable: process.execPath,
          dataDir,
          stateFile: path.join(dataDir, 'bridge.json'),
          logFile: path.join(dataDir, 'bridge.log'),
          workspace: _workspaceRoot,
          host: config.host,
          configuredPort: config.port || BRIDGE_PORT,
          appUrl: appUrlOf(config.bridgeOrigins),
          releaseRepoUrl: `https://github.com/${BRIDGE_RELEASE_REPO}`,
          releaseManifestUrl: BRIDGE_RELEASE_MANIFEST_URL,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  if (args.has('--help') || args.has('-h') || [...args].some((arg) => arg.startsWith('-') && arg !== '--log')) {
    process.stdout.write('Framely Bridge\n  framely-bridge            start\n  framely-bridge --verify   check the installed components\n  framely-bridge --version\n  framely-bridge --manifest\n  framely-bridge --paths\n');
    return;
  }

  if (manifest || args.has('--log')) logToFile(process.env.FRAMELY_DATA_DIR);

  const { loadBaseConfig } = await import('../lib/baseConfig.js');
  const { createBridgeApp } = await import('./app.js');
  const { cleanWorkspace } = await import('../services/bridge.js');
  const { loadKept } = await import('../services/reviewKeeping.js');
  const { startSending } = await import('../services/reviewSending.js');
  const { endPlugins } = await import('../services/plugins.js');
  const { endEngines } = await import('../services/engines.js');
  const { endAssistant } = await import('../services/assistant.js');
  const config = loadBaseConfig();
  // A port somebody chose is the only one tried; its own has others to go to.
  const ports = config.port && config.port !== BRIDGE_PORT ? [config.port] : BRIDGE_PORTS;
  const dataDir = config.dataDir ?? bridgeDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const stateFile = path.join(dataDir, 'bridge.json');
  const host = '127.0.0.1';

  const found = (await Promise.all(ports.map(async (port) => ({ port, bridge: await bridgeOnPort(port) })))).filter((one) => one.bridge);
  // This installation itself, wherever it got to; else another one, which Framely would find instead of it.
  const { port, bridge: other } = found.find((one) => one.bridge!.instance === instanceId()) ?? found[0] ?? { port: ports[0]!, bridge: null };
  if (other && other.instance === instanceId()) {
    console.log(`Framely Bridge is already running on 127.0.0.1:${port} (process ${other.pid}); this copy exits.`);
    return;
  }

  await cleanWorkspace();
  const { verification } = await installState();
  const base = { version: config.buildInfo.version, build: config.buildInfo.build, pid: process.pid, host, port, startedAt: config.buildInfo.startedAt, verified: verification?.ok ?? null };

  if (other) {
    // Another Bridge holds the port. Said plainly (and in the state file, for the tray); this copy does not pretend to run.
    const what = other.development ? `a development copy of Framely Bridge (${other.version})` : `another Framely Bridge installation (version ${other.version})`;
    const message = `Port ${port} is used by ${what}, so this installation cannot start. Close that copy - or restart this computer - then start Framely Bridge again.`;
    console.error(message);
    writeState(stateFile, { ...base, state: 'error', reason: 'other-bridge', message, other: { version: other.version, build: other.build, pid: other.pid, instance: other.instance, development: other.development } });
    process.exitCode = 1;
    return;
  }

  const server = http.createServer(createBridgeApp());
  let actualPort: number;
  try {
    actualPort = await listenOnFirst(server, ports, host, (refused, next, code) => console.warn(`Port ${refused} can't be had (${code}); trying ${next}.`));
  } catch (error) {
    // Said in the state file too, so the tray can name the cause instead of showing a bare error.
    const trouble = portTrouble(error, ports);
    console.error('Framely Bridge could not start:', error, trouble.message);
    writeState(stateFile, { ...base, state: 'error', ...trouble });
    process.exitCode = 1;
    return;
  }
  server.on('error', (error) => console.error('Framely Bridge:', error));
  writeState(stateFile, { ...base, port: actualPort, state: 'running' });
  // Reviews kept available from this computer: looked at now, and only those the person said may go on by themselves.
  startSending();
  void loadKept();
  console.log(`Framely Bridge ${config.buildInfo.version} (${config.buildInfo.build}) listening on ${host}:${actualPort}; tools ${process.env.FRAMELY_BRIDGE_TOOLS ? 'bundled' : 'from this computer'}; installation ${verification ? (verification.ok ? 'verified' : 'DAMAGED') : 'unpackaged'}`);

  const stop = (): void => {
    writeState(stateFile, { ...base, state: 'stopped' });
    endPlugins();
    endEngines();
    endAssistant();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main();
