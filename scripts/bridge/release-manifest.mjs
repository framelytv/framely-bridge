// Merges the per-target entries scripts/bridge/package.mjs wrote
// (dist/bridge/release/<target>.json) into the release manifest Framely
// reads: dist/bridge/release/framely-bridge-release.json.
//
//   node scripts/bridge/release-manifest.mjs [--tag bridge-v1.0.0] [--dir dist/bridge/release]
//
// The result is validated with the same parser Framely uses
// (shared/bridge.ts parseBridgeRelease, through scripts/bridge/contract.mjs), so
// a manifest the browser would refuse never gets published. Every
// installer URL must be under the official release location; every field
// is measured, none is typed here.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContract } from './contract.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Framely Bridge's version (bridge/version.json).
const pkg = { version: JSON.parse(fs.readFileSync(path.join(root, 'bridge', 'version.json'), 'utf8')).version };
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const tag = option('--tag', `bridge-v${pkg.version}`);
const dir = path.resolve(root, option('--dir', path.join('dist', 'bridge', 'release')));

const { BRIDGE_PROTOCOL, BRIDGE_RELEASE_MANIFEST_NAME, BRIDGE_RELEASE_REPO, parseBridgeRelease } = await loadContract();

const platforms = {};
for (const name of fs.readdirSync(dir)) {
  if (!name.endsWith('.json') || name === BRIDGE_RELEASE_MANIFEST_NAME) continue;
  const entry = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  if (!entry.target || !entry.installer) continue;
  platforms[entry.target] = entry;
}
if (Object.keys(platforms).length === 0) throw new Error(`no per-target entries in ${dir}`);

const manifest = {
  schema: 1,
  name: 'Framely Bridge',
  version: pkg.version,
  protocol: BRIDGE_PROTOCOL,
  minimumVersion: process.env.FRAMELY_BRIDGE_MINIMUM_VERSION ?? pkg.version,
  releasedAt: new Date().toISOString(),
  notes: `https://github.com/${BRIDGE_RELEASE_REPO}/releases/tag/${tag}`,
  platforms,
};
// The web app will refuse anything this refuses; better here than after publishing.
parseBridgeRelease(manifest);
const out = path.join(dir, BRIDGE_RELEASE_MANIFEST_NAME);
fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`[bridge:release] ${out}: ${manifest.version}, ${Object.keys(platforms).join(', ')}`);
