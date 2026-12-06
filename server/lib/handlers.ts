/** Express helpers every server here uses: async route wrapping, a route parameter, a caption track as a reply. */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from './errors.js';

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<unknown>;

/** Forwards rejected promises to the error middleware. */
export function asyncHandler(handler: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

/** Reads a required route parameter. */
export function param(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new AppError(`Missing ${name}.`, { code: 'invalid-request', status: 400 });
  }
  return value;
}

/** One caption track as text, with its format in a header (the reader is shared/timeline/captionFormats.ts). */
export function sendCaptions(res: Response, text: string, format: string): void {
  res.setHeader('Content-Type', format === 'vtt' ? 'text/vtt; charset=utf-8' : format === 'json3' ? 'application/json; charset=utf-8' : format === 'ttml' ? 'application/ttml+xml; charset=utf-8' : 'text/plain; charset=utf-8');
  res.setHeader('X-Caption-Format', format);
  res.setHeader('Cache-Control', 'no-store');
  res.send(text);
}

/** True for body-parser's "too large" rejection. */
export function isTooLarge(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { type?: string }).type === 'entity.too.large';
}
