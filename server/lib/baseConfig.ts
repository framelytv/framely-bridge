/**
 * The configuration, read once from the environment: which environment this is, where it listens, where it keeps its
 * data, what build it is, and which web origins may call a Bridge.
 *
 *   FRAMELY_ENV      development | test | production
 *
 * A host process with a fuller configuration can provide it instead (provideBaseConfig), so that one process never
 * holds two answers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_PORT, BRIDGE_TRUSTED_ORIGINS } from '../../shared/bridge.js';

export type FramelyEnv = 'development' | 'test' | 'production';

export interface BuildInfo {
  /** The version (bridge/version.json for the Bridge). */
  version: string;
  /** Short git SHA the build was made from, or `dev`. */
  build: string;
  /** ISO time the bundle was built. */
  builtAt: string;
  /** ISO time this process started. */
  startedAt: string;
}

export interface BaseConfig {
  env: FramelyEnv;
  /** Which program this is: `bridge` for Framely Bridge (FRAMELY_RUNTIME, which the Bridge sets itself). */
  runtime: string;
  host: string;
  port: number;
  /** Where the durable state lives (its settings). */
  dataDir: string | null;
  buildInfo: BuildInfo;
  /** Bridge runtime: the web origins whose pages may call it. */
  bridgeOrigins: string[];
}

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export function readEnum<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  throw new Error(`${name} must be one of ${allowed.join(', ')} (got "${raw}")`);
}

function readVersion(runtime: string): string {
  // A Bridge run from source reports its own version (bridge/version.json).
  const candidates = [
    ...(runtime === 'bridge' ? [path.resolve(moduleDir, '..', '..', '..', 'bridge', 'version.json'), path.resolve(moduleDir, '..', '..', 'bridge', 'version.json')] : []),
    path.resolve(moduleDir, '..', '..', '..', 'package.json'),
    path.resolve(moduleDir, '..', '..', 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: string };
        if (parsed.version) return parsed.version;
      }
    } catch {
      // Fall through.
    }
  }
  return '0.0.0';
}

/** The web origins a Bridge answers: the product's, plus local ones while developing, or an explicit list. */
function bridgeOrigins(env: FramelyEnv): string[] {
  const explicit = (process.env.FRAMELY_BRIDGE_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter((origin) => origin.length > 0);
  if (explicit.length > 0) return explicit;
  const local = env === 'development' ? ['http://localhost:5180', 'http://127.0.0.1:5180', 'http://localhost:8799', 'http://127.0.0.1:8797', 'http://localhost:8730'] : [];
  return [...BRIDGE_TRUSTED_ORIGINS, ...local];
}

/**
 * The configuration for an environment and program. `stamp` is a build stamp the caller found, if any; `defaults` are
 * where it listens unless the environment says otherwise (the Bridge: this computer only, on its own port).
 */
export function readBaseConfig(env: FramelyEnv, runtime: string, stamp: Partial<BuildInfo> = {}, defaults: { host: string; port: number } = { host: '127.0.0.1', port: BRIDGE_PORT }): BaseConfig {
  const port = Number.parseInt(process.env.PORT ?? process.env.FRAMELY_PORT ?? process.env.YTC_PORT ?? String(defaults.port), 10);
  return {
    env,
    runtime,
    host: (process.env.FRAMELY_HOST ?? process.env.YTC_HOST ?? defaults.host).trim(),
    port: Number.isFinite(port) ? port : defaults.port,
    dataDir: (process.env.FRAMELY_DATA_DIR ?? process.env.YTC_DATA_DIR ?? '').trim() || null,
    buildInfo: {
      version: stamp.version ?? process.env.FRAMELY_VERSION ?? readVersion(runtime),
      build: stamp.build ?? process.env.FRAMELY_BUILD ?? 'dev',
      builtAt: stamp.builtAt ?? process.env.FRAMELY_BUILT_AT ?? new Date(0).toISOString(),
      startedAt: new Date().toISOString(),
    },
    bridgeOrigins: bridgeOrigins(env),
  };
}

let provider: { get: () => BaseConfig; reset: () => void } | null = null;
let cached: BaseConfig | null = null;

/** A runtime with a fuller configuration provides it, so everything in the process reads one configuration. */
export function provideBaseConfig(get: () => BaseConfig, reset: () => void): void {
  provider = { get, reset };
  cached = null;
}

export function loadBaseConfig(): BaseConfig {
  if (provider) return provider.get();
  cached ??= readBaseConfig(readEnum<FramelyEnv>('FRAMELY_ENV', ['development', 'test', 'production'], 'development'), (process.env.FRAMELY_RUNTIME ?? '').trim().toLowerCase() || 'bridge');
  return cached;
}

/** For tests: forget the cached configuration so the next call re-reads the environment. */
export function resetBaseConfig(): void {
  cached = null;
  provider?.reset();
}
