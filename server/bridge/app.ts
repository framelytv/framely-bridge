/**
 * The Framely Bridge application: the companion's HTTP surface and nothing
 * of the product's. One Express app, the loopback host guard, the request
 * log (paths and statuses; never a link, never a query string), the Bridge
 * routes (routes/bridge.ts), a 404 for everything else.
 *
 * A Bridge run from source, the tests and the
 * packaged executable (bridge/main.ts) all run exactly this.
 */

import express from 'express';
import { MAX_ASK_BYTES } from '../../shared/ai/assistant/bridge.js';
import { BRIDGE_ROUTES } from '../../shared/bridge.js';
import { loadBaseConfig } from '../lib/baseConfig.js';
import { errorHandler, requestLog } from './http.js';
import { bridgeRouter } from '../routes/bridge.js';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** The Bridge answers this computer only; a request that names another host is a rebinding trick, not a user. */
function loopbackOnly(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const raw = (req.headers.host ?? '').toLowerCase();
  const host = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : (raw.split(':')[0] ?? '');
  if (!LOOPBACK.has(host)) {
    res.status(403).json({ error: { message: 'Framely Bridge only accepts requests from this computer.', code: 'forbidden' } });
    return;
  }
  next();
}

export function createBridgeApp(): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  if (loadBaseConfig().env !== 'test') app.use(requestLog());
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  // One route takes more than a few words: a step of Framely AI's, with the project in outline and the talk so far.
  app.use([BRIDGE_ROUTES.assistantThink, BRIDGE_ROUTES.assistantReady], express.json({ limit: MAX_ASK_BYTES }));
  app.use(express.json({ limit: '16kb' }));
  app.use(loopbackOnly);
  app.use(bridgeRouter);
  // No pages, no product: anything that is not the Bridge's API is a plain 404.
  app.use((_req, res) => res.status(404).json({ error: { message: 'No such endpoint.', code: 'not-found' } }));
  app.use(errorHandler);
  return app;
}
