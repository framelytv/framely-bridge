/**
 * Tiny JSON-file store. Everything it holds stays on this machine; nothing is
 * ever synced or uploaded.
 */

import fs from 'node:fs';
import path from 'node:path';
import { appDataDir, ensureDir } from '../lib/paths.js';

export class JsonStore<T> {
  private cache: T | null = null;
  private writeTimer: NodeJS.Timeout | null = null;
  private readonly file: string;

  constructor(
    filename: string,
    private readonly fallback: () => T,
    private readonly revive: (raw: unknown, fallback: T) => T = (raw, fb) =>
      (raw as T) ?? fb,
  ) {
    this.file = path.join(appDataDir(), filename);
  }

  get path(): string {
    return this.file;
  }

  read(): T {
    if (this.cache !== null) return this.cache;
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      this.cache = this.revive(JSON.parse(text) as unknown, this.fallback());
    } catch {
      // Missing or corrupt file: fall back to defaults rather than crashing the
      // app on launch. The next write replaces it.
      this.cache = this.fallback();
    }
    return this.cache;
  }

  write(value: T): T {
    this.cache = value;
    this.scheduleFlush();
    return value;
  }

  update(mutate: (current: T) => T): T {
    return this.write(mutate(this.read()));
  }

  /** Coalesces bursts of writes (history updates during a batch) into one flush. */
  private scheduleFlush(): void {
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.flush();
    }, 120);
    this.writeTimer.unref?.();
  }

  flush(): void {
    if (this.cache === null) return;
    try {
      ensureDir(path.dirname(this.file));
      const temp = `${this.file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(this.cache, null, 2), 'utf8');
      // Atomic replace, so an interrupted write cannot truncate the real file.
      fs.renameSync(temp, this.file);
    } catch (error) {
      console.error(`[store] could not write ${this.file}:`, error);
    }
  }
}
