/**
 * Framely Bridge's sound routes: VST 3 plugins (services/plugins.ts) and local sound engines (services/engines.ts).
 * Mounted by routes/bridge.ts behind its origin gate, like every other route.
 *
 *   GET  /bridge/plugins                       what was found, and which the person allowed
 *   POST /bridge/plugins/look                  look through this computer's plugin folders
 *   POST /bridge/plugins/one/:id/allow         { allowed }
 *   POST /bridge/plugins/one/:id/describe      { state?, params? }   its settings, in its own words
 *   POST /bridge/plugins/one/:id/window        { state?, params? }   its own window, on this computer
 *   GET  /bridge/plugins/windows/:id           how that window is; POST …/close
 *   POST /bridge/plugins/states                what a plugin kept (bytes in, an id out); GET …/:id gives them back
 *   POST /bridge/plugins/jobs                  { plugin, state?, params?, at, bpm, tailSeconds }
 *   POST /bridge/plugins/jobs/:id/sound        a WAV; GET …/:id how it goes; GET …/result a WAV; POST …/cancel
 *
 *   GET  /bridge/engines                       what there is and how it stands
 *   POST /bridge/engines/:id/install           (…/install/cancel)   POST …/files   POST …/remove
 *   POST /bridge/engines/make                  { engine, text, seconds, seed?, lyrics? }
 *   GET  /bridge/engines/jobs/:id              GET …/result a WAV; POST …/cancel
 *
 * No path, command or option crosses: plugins and engines go by id, settings by number, and words are only words.
 */

import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import type { Request, Response, Router } from 'express';
import { BRIDGE_ROUTES } from '../../shared/bridge.js';
import { isPluginId, MAX_PLUGIN_SOUND_BYTES, MAX_PLUGIN_TAIL_SECONDS, readSetting, type PluginSetting } from '../../shared/plugins.js';
import { AppError } from '../lib/errors.js';
import { asyncHandler } from '../lib/handlers.js';
import { createMemoryRateLimiter } from '../lib/memoryRateLimit.js';
import { bringEngineFiles, cancelEngineInstall, cancelEngineJob, engineJob, engineJobResult, enginesStatus, installEngine, makeSound, removeEngine } from '../services/engines.js';
import { allowPlugin, closePluginWindow, describePlugin, endPluginJob, lookForPlugins, openPluginWindow, orderPluginJob, pluginJob, pluginJobResult, pluginsStatus, pluginWindow, readState, takePluginSound, takeState } from '../services/plugins.js';

const refuse = (message: string): never => { throw new AppError(message, { code: 'invalid-request', status: 400 }); };
const isType = (req: Request, type: RegExp): boolean => type.test(String(req.headers['content-type'] ?? ''));

const pluginOf = (value: unknown): string => (isPluginId(value) ? value : refuse('Say which plugin.'));
function settingOf(body: unknown): PluginSetting {
  return readSetting(body ?? {}) ?? refuse('Those settings are not ones a plugin can have.');
}
const between = (value: unknown, least: number, most: number, usual: number): number => {
  if (value === undefined) return usual;
  return typeof value === 'number' && value >= least && value <= most ? value : refuse('That is not a number a plugin can be given.');
};

/** A finished WAV, sent whole. It stays until the page says it has it, so that a dropped answer can be asked for again. */
async function sendSound(res: Response, file: string): Promise<void> {
  const { size } = await fs.stat(file);
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('Content-Length', String(size));
  await new Promise<void>((resolve) => {
    const stream = createReadStream(file);
    stream.on('error', () => { res.destroy(); resolve(); });
    res.on('close', () => { stream.destroy(); resolve(); });
    stream.pipe(res);
  });
}

export function addSoundRoutes(router: Router): void {
  /** Polled a few times a second while something works, by one page; a loop gone wrong is stopped. */
  const plugins = createMemoryRateLimiter({ name: 'bridge-plugins', limit: 1200, windowMs: 60_000, keyBy: () => 'bridge' });
  const windows = createMemoryRateLimiter({ name: 'bridge-plugin-windows', limit: 20, windowMs: 60_000, keyBy: () => 'bridge' });
  const engines = createMemoryRateLimiter({ name: 'bridge-engines', limit: 300, windowMs: 60_000, keyBy: () => 'bridge' });
  router.use(BRIDGE_ROUTES.plugins, plugins.middleware, (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.use(BRIDGE_ROUTES.engines, engines.middleware, (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

  router.get(BRIDGE_ROUTES.plugins, asyncHandler(async (_req, res) => void res.json(await pluginsStatus())));
  router.post(BRIDGE_ROUTES.pluginsLook, asyncHandler(async (_req, res) => void res.status(202).json(await lookForPlugins())));
  router.post('/bridge/plugins/one/:id/allow', asyncHandler(async (req, res) => {
    const { allowed } = (req.body ?? {}) as { allowed?: unknown };
    if (typeof allowed !== 'boolean') refuse('Say yes or no.');
    res.json(await allowPlugin(pluginOf(req.params.id), allowed as boolean));
  }));
  router.post('/bridge/plugins/one/:id/describe', asyncHandler(async (req, res) => void res.json({ plugin: await describePlugin(pluginOf(req.params.id), settingOf(req.body)) })));
  router.post('/bridge/plugins/one/:id/window', windows.middleware, asyncHandler(async (req, res) => void res.status(202).json({ window: await openPluginWindow(pluginOf(req.params.id), settingOf(req.body)) })));
  router.get('/bridge/plugins/windows/:id', asyncHandler(async (req, res) => void res.json({ window: pluginWindow(String(req.params.id)) })));
  router.post('/bridge/plugins/windows/:id/close', asyncHandler(async (req, res) => void res.json({ window: closePluginWindow(String(req.params.id)) })));

  router.post(BRIDGE_ROUTES.pluginStates, asyncHandler(async (req, res) => {
    if (!isType(req, /^application\/octet-stream\b/i)) refuse('Send the settings as they are.');
    res.json({ state: await takeState(req) });
  }));
  router.get('/bridge/plugins/states/:id', asyncHandler(async (req, res) => {
    const bytes = await readState(String(req.params.id));
    res.setHeader('Content-Type', 'application/octet-stream');
    res.send(bytes);
  }));

  router.post(BRIDGE_ROUTES.pluginJobs, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.status(202).json({ job: await orderPluginJob({
      ...settingOf(body),
      plugin: pluginOf(body.plugin),
      at: Math.round(between(body.at, 0, 1e12, 0)),
      bpm: between(body.bpm, 20, 400, 120),
      tailSeconds: between(body.tailSeconds, 0, MAX_PLUGIN_TAIL_SECONDS, 0),
    }) });
  }));
  router.post('/bridge/plugins/jobs/:id/sound', asyncHandler(async (req, res) => {
    if (!isType(req, /^audio\/(wav|wave|x-wav)\b/i)) throw new AppError('Send the sound as a WAV file.', { code: 'unsupported-type', status: 415 });
    if (Number(req.headers['content-length'] ?? 0) > MAX_PLUGIN_SOUND_BYTES) throw new AppError('That is too long for a plugin in one go (twenty minutes at most).', { code: 'too-large', status: 413 });
    res.status(202).json({ job: await takePluginSound(String(req.params.id), req) });
  }));
  router.get('/bridge/plugins/jobs/:id', asyncHandler(async (req, res) => void res.json({ job: pluginJob(String(req.params.id)) })));
  router.get('/bridge/plugins/jobs/:id/result', asyncHandler(async (req, res) => sendSound(res, pluginJobResult(String(req.params.id)).path)));
  router.post('/bridge/plugins/jobs/:id/cancel', asyncHandler(async (req, res) => void res.json({ job: await endPluginJob(String(req.params.id)) })));

  router.get(BRIDGE_ROUTES.engines, asyncHandler(async (_req, res) => void res.json(await enginesStatus())));
  router.post(BRIDGE_ROUTES.engineMake, asyncHandler(async (req, res) => void res.status(202).json({ job: await makeSound(req.body) })));
  router.get('/bridge/engines/jobs/:id', asyncHandler(async (req, res) => void res.json({ job: engineJob(String(req.params.id)) })));
  router.get('/bridge/engines/jobs/:id/result', asyncHandler(async (req, res) => sendSound(res, engineJobResult(String(req.params.id)).path)));
  router.post('/bridge/engines/jobs/:id/cancel', asyncHandler(async (req, res) => void res.json({ job: cancelEngineJob(String(req.params.id)) })));
  router.post('/bridge/engines/:id/install', asyncHandler(async (req, res) => void res.status(202).json(await installEngine(String(req.params.id)))));
  router.post('/bridge/engines/:id/install/cancel', asyncHandler(async (req, res) => { await cancelEngineInstall(String(req.params.id)); res.json({ ok: true }); }));
  router.post('/bridge/engines/:id/files', asyncHandler(async (req, res) => void res.json({ status: await bringEngineFiles(String(req.params.id)) })));
  router.post('/bridge/engines/:id/remove', asyncHandler(async (req, res) => void res.json(await removeEngine(String(req.params.id)))));
}
