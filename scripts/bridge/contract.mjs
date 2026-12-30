// The Bridge's contract (shared/bridge.ts: the product's pinned origin, the release location, the manifest parser),
// compiled on demand for the build scripts - so they read the same values the Bridge itself does, never typed twice.
//
//   import { loadContract } from './contract.mjs';
//   const { BRIDGE_RELEASE_REPO } = await loadContract();
//
// Or from a shell:  node scripts/bridge/contract.mjs BRIDGE_RELEASE_REPO

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function loadContract() {
  const esbuild = await import('esbuild');
  const result = await esbuild.build({
    entryPoints: [path.join(root, 'shared', 'bridge.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-bridge-contract-'));
  const file = path.join(dir, 'bridge.mjs');
  try {
    fs.writeFileSync(file, result.outputFiles[0].text);
    return await import(/* @vite-ignore */ pathToFileURL(file).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A value for a workflow step: `node scripts/bridge/contract.mjs NAME` prints it (an array: its first item).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const name = process.argv[2];
  const contract = await loadContract();
  if (!name || !(name in contract)) {
    console.error(`usage: node scripts/bridge/contract.mjs <export of shared/bridge.ts>`);
    process.exit(1);
  }
  const value = contract[name];
  console.log(Array.isArray(value) ? (value[0] ?? '') : String(value));
}
