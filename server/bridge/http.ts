/**
 * The Bridge's own request log and error responder: nothing in either is shared with any other server.
 *
 * The log is one line per request - method, path, status, time - with no query string, no body, no header, and every
 * id- or token-like path segment masked. The responder gives every failure the same JSON shape: a plain message and a
 * code (and, for an AppError, its details); never a stack trace.
 */

import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../lib/errors.js';
import { isTooLarge } from '../lib/handlers.js';

interface ErrorBody {
  error: { message: string; code: string; details?: string };
}

const TOKENISH = /^[A-Za-z0-9_-]{20,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMBER = /^\d+$/;

/** A path fit for a log: no query or fragment, ids and tokens masked, nothing very long. */
export function logPath(path: string): string {
  const bare = path.split('?')[0]!.split('#')[0]!;
  const parts = bare.split('/').map((segment) => {
    if (!segment) return segment;
    if (UUID.test(segment) || NUMBER.test(segment)) return ':id';
    if (TOKENISH.test(segment)) return ':token';
    return segment.length > 40 ? ':long' : segment;
  });
  return parts.join('/') || '/';
}

export function requestLog() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = process.hrtime.bigint();
    // Read now: a router rewrites req.path to its own mount point while it runs.
    const fullPath = req.path;
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      console.log(`${req.method} ${logPath(fullPath)} ${res.statusCode} ${ms.toFixed(1)}ms`);
    });
    next();
  };
}

export function errorHandler(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error instanceof AppError) {
    res.status(error.status).json({ error: { message: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) } } satisfies ErrorBody);
    return;
  }
  // body-parser rejects malformed or oversized payloads before any route runs: the caller's mistake, not a failure.
  if (error instanceof SyntaxError && 'body' in error) {
    res.status(400).json({ error: { message: 'The request body was not valid JSON.', code: 'invalid-json' } } satisfies ErrorBody);
    return;
  }
  if (isTooLarge(error)) {
    res.status(413).json({ error: { message: 'That request was too large.', code: 'payload-too-large' } } satisfies ErrorBody);
    return;
  }
  console.error('[bridge] unhandled error:', error);
  res.status(500).json({ error: { message: 'Something went wrong inside Framely Bridge.', code: 'internal' } } satisfies ErrorBody);
}
