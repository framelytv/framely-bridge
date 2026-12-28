import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Tests never read or write the real settings: the data folder is redirected into a temporary one.
const testDataDir = path.join(os.tmpdir(), 'framely-bridge-tests', 'appdata');

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Several files start an HTTP server and connect to it at once; a few workers keep loopback connects reliable.
    maxWorkers: 6,
    // Some start real programs (yt-dlp, FFmpeg) to see what they offer: on a slow computer the first start alone is seconds.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    env: {
      YTC_DATA_DIR: testDataDir,
    },
  },
});
