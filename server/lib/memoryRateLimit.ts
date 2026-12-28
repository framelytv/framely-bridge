/**
 * A token bucket per key, kept in this process's memory: for a single long-lived process such as Framely Bridge. When
 * the limit is hit the answer is a 429 with `Retry-After`, and nothing about the request is kept beyond its key.
 */

import type { NextFunction, Request, Response } from 'express';
import { AppError } from './errors.js';

export interface RateLimitOptions {
  /** A name for the limiter; keys are scoped by it. */
  name: string;
  /** Requests allowed per window. */
  limit: number;
  windowMs: number;
  /** What to count by; the client address unless given. */
  keyBy?: (req: Request) => string;
}

export interface RateLimiter {
  middleware: (req: Request, res: Response, next: NextFunction) => void;
  /** Consumes one token for `key`; resolves to how long to wait (ms) when it cannot, else 0. */
  take(key: string): Promise<number>;
  reset(): Promise<void>;
}

const SWEEP_EVERY_MS = 60_000;
let lastSweep = 0;

/** The client's address as Express resolves it under the configured `trust proxy`. */
export function clientAddress(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

/** The middleware around any `take`: 429 with Retry-After when it says wait. */
/** Told the limiter's name (never the key) when a request is refused, so refusals can be counted. Set by the web server. */
let limitedObserver: ((name: string) => void) | null = null;
export function observeRateLimits(observer: ((name: string) => void) | null): void {
  limitedObserver = observer;
}

export function limiterMiddleware(options: RateLimitOptions, take: (key: string) => Promise<number>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = options.keyBy ? options.keyBy(req) : clientAddress(req);
    take(key)
      .then((wait) => {
        if (wait > 0) {
          try {
            limitedObserver?.(options.name);
          } catch {
            // Counting never changes the answer.
          }
          res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
          next(new AppError('Too many attempts. Please wait a moment and try again.', { code: 'rate-limited', status: 429 }));
          return;
        }
        next();
      })
      .catch(next);
  };
}

export function createMemoryRateLimiter(options: RateLimitOptions): RateLimiter {
  const refillPerMs = options.limit / options.windowMs;
  const scope = `${options.name}:`;
  const memory = new Map<string, { tokens: number; updatedAt: number }>();

  const take = async (raw: string): Promise<number> => {
    const key = scope + raw;
    const now = Date.now();
    if (now - lastSweep > SWEEP_EVERY_MS) {
      lastSweep = now;
      for (const [id, bucket] of memory) if (now - bucket.updatedAt > 60 * 60_000) memory.delete(id);
    }
    const bucket = memory.get(key);
    const tokens = bucket ? Math.min(options.limit, bucket.tokens + (now - bucket.updatedAt) * refillPerMs) : options.limit;
    if (tokens >= 1) {
      memory.set(key, { tokens: tokens - 1, updatedAt: now });
      return 0;
    }
    memory.set(key, { tokens, updatedAt: now });
    return Math.ceil((1 - tokens) / refillPerMs);
  };

  return {
    middleware: limiterMiddleware(options, take),
    take,
    reset: async () => {
      memory.clear();
    },
  };
}
