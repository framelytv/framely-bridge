/**
 * Framely Bridge's routes for Framely AI's bigger model (services/assistant.ts, shared/ai/assistant/bridge.ts).
 * Mounted by routes/bridge.ts behind its origin gate, like every other route.
 *
 *   GET  /bridge/assistant                      how it stands on this computer
 *   POST /bridge/assistant/install              (…/install/cancel)   POST …/remove
 *   POST /bridge/assistant/ready                { brief, shape }   got ready ahead of a question
 *   POST /bridge/assistant/think                { brief, shape, outline, dialogue }   one step of a request
 *   GET  /bridge/assistant/thoughts/:id         how it goes, then its answer; POST …/cancel
 *
 * No setting, file or address crosses: what the model is told, the shape of its answer, the project and the talk.
 */

import type { Router } from 'express';
import { BRIDGE_ROUTES } from '../../shared/bridge.js';
import { asyncHandler } from '../lib/handlers.js';
import { createMemoryRateLimiter } from '../lib/memoryRateLimit.js';
import { assistantStatus, cancelAssistantInstall, cancelThought, installAssistant, readyAssistant, removeAssistant, think, thought } from '../services/assistant.js';

export function addAssistantRoutes(router: Router): void {
  /** Polled a few times a second while it thinks, by one page; a loop gone wrong is stopped. */
  const looks = createMemoryRateLimiter({ name: 'bridge-assistant', limit: 900, windowMs: 60_000, keyBy: () => 'bridge' });
  const thinks = createMemoryRateLimiter({ name: 'bridge-assistant-think', limit: 60, windowMs: 60_000, keyBy: () => 'bridge' });
  router.use(BRIDGE_ROUTES.assistant, looks.middleware, (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

  router.get(BRIDGE_ROUTES.assistant, asyncHandler(async (_req, res) => void res.json(await assistantStatus())));
  router.post(BRIDGE_ROUTES.assistantInstall, asyncHandler(async (_req, res) => void res.status(202).json(await installAssistant())));
  router.post(BRIDGE_ROUTES.assistantInstallCancel, asyncHandler(async (_req, res) => { await cancelAssistantInstall(); res.json({ ok: true }); }));
  router.post(BRIDGE_ROUTES.assistantRemove, asyncHandler(async (_req, res) => void res.json(await removeAssistant())));
  router.post(BRIDGE_ROUTES.assistantReady, asyncHandler(async (req, res) => { await readyAssistant(req.body); res.json({ ok: true }); }));
  router.post(BRIDGE_ROUTES.assistantThink, thinks.middleware, asyncHandler(async (req, res) => void res.status(202).json({ thought: await think(req.body) })));
  router.get('/bridge/assistant/thoughts/:id', asyncHandler(async (req, res) => void res.json({ thought: thought(String(req.params.id)) })));
  router.post('/bridge/assistant/thoughts/:id/cancel', asyncHandler(async (req, res) => void res.json({ thought: cancelThought(String(req.params.id)) })));
}
