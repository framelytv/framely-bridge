#!/usr/bin/env node
// Keeps Framely's own copy of what the Bridge's licences ask to stay available, in releases of the public release
// repository (bridge/tools.json → <tool>.mirror): the FFmpeg builds with their source (BtbN prunes old autobuilds, so a
// pinned build would stop downloading), and the source of yt-dlp and the GPL library inside its builds. Run by the Bridge
// release workflow before it builds; safe to run again (it uploads only what is missing). Each copy is a pre-release, so
// it is never the release Framely calls "latest".
//
//   node scripts/bridge/mirror-tools.mjs            (needs GH_TOKEN with write access to the release repository, and gh)
//   node scripts/bridge/mirror-tools.mjs --plan     (says what it would do; touches nothing)

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tools = JSON.parse(fs.readFileSync(path.join(root, 'bridge', 'tools.json'), 'utf8'));
const plan = process.argv.includes('--plan');

const fileOf = (url) => path.posix.basename(new URL(url).pathname);
const gh = (args, options = {}) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });

/** Everything a copy holds: the pinned builds (checked against their pins) and their source. */
function wantedFor(name, tool) {
  const builds = tool.mirror.builds === false ? [] : Object.entries(tool.artifacts)
    .filter(([, artifact]) => artifact.url)
    .map(([target, artifact]) => ({ file: fileOf(artifact.url), url: artifact.url, sha256: artifact.sha256, bytes: artifact.bytes, what: `${name} ${tool.version} build for ${target}` }));
  return [...builds, ...(tool.mirror.sources ?? []).map((source) => ({ file: source.file, url: source.url, sha256: source.sha256 ?? null, bytes: null, what: source.what }))];
}

/** A release's assets by name, with GitHub's own digest of each; null when the release does not exist yet. */
function assetsOf(mirror) {
  try {
    const json = JSON.parse(gh(['release', 'view', mirror.tag, '--repo', mirror.repo, '--json', 'assets']));
    return new Map(json.assets.map((asset) => [asset.name, { size: asset.size, sha256: String(asset.digest ?? '').replace(/^sha256:/, '') || null }]));
  } catch (error) {
    if (/release not found|Not Found/i.test(String(error.stderr ?? error.message))) return null;
    throw error;
  }
}

/** Streams a file to disk, hashing it on the way; refuses one that does not match its pin. */
async function fetchChecked(item, into) {
  const response = await fetch(item.url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`${item.url}: HTTP ${response.status}`);
  const hash = createHash('sha256');
  let bytes = 0;
  const counted = Readable.fromWeb(response.body).on('data', (chunk) => {
    hash.update(chunk);
    bytes += chunk.length;
  });
  const file = path.join(into, item.file);
  await pipeline(counted, fs.createWriteStream(file));
  const sha256 = hash.digest('hex');
  if (item.bytes && bytes !== item.bytes) throw new Error(`${item.url}: ${bytes} bytes, pinned ${item.bytes}`);
  if (item.sha256 && sha256 !== item.sha256) throw new Error(`${item.url}: SHA-256 ${sha256} does not match the pinned ${item.sha256}; refusing to copy it`);
  return { file, sha256, bytes };
}

const notesFor = (name, tool) => [
  tool.mirror.builds === false
    ? `Framely's copy of the source of ${name} ${tool.version} and of the GPL library its standalone builds contain, for Framely Bridge.`
    : `Framely's copy of the ${name} ${tool.version} builds that Framely Bridge ships, with their corresponding source.`,
  '',
  'Copied unchanged; SOURCES.txt lists each file, its SHA-256 and where it came from. Each is under its own licence.',
  '',
  'This is not a Framely Bridge release. Install Framely Bridge from inside Framely.',
].join('\n');

async function mirrorTool(name, tool) {
  const { mirror } = tool;
  const wanted = wantedFor(name, tool);
  if (plan) {
    console.log(`mirror: ${mirror.repo} @ ${mirror.tag} (pre-release) would hold:`);
    for (const item of wanted) console.log(`  ${item.file}  <- ${item.url}`);
    return;
  }
  let present = assetsOf(mirror);
  if (!present) {
    console.log(`mirror: creating ${mirror.repo} @ ${mirror.tag} (pre-release)`);
    gh(['release', 'create', mirror.tag, '--repo', mirror.repo, '--prerelease', '--latest=false', '--title', `${name} ${tool.version} for Framely Bridge (${mirror.tag})`, '--notes', notesFor(name, tool)]);
    present = new Map();
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-mirror-'));
  try {
    for (const item of wanted) {
      const there = present.get(item.file);
      if (there && (!item.bytes || there.size === item.bytes) && (!item.sha256 || !there.sha256 || there.sha256 === item.sha256)) {
        console.log(`mirror: ${item.file} already there`);
        continue;
      }
      if (there) throw new Error(`${item.file} is in ${mirror.tag} but does not match its pin; remove it by hand after checking why`);
      console.log(`mirror: copying ${item.file}`);
      const got = await fetchChecked(item, work);
      gh(['release', 'upload', mirror.tag, got.file, '--repo', mirror.repo]);
      fs.rmSync(got.file, { force: true });
    }
    // What is there, by GitHub's own digests: the record that goes beside the files.
    const now = assetsOf(mirror) ?? new Map();
    const lines = wanted.map((item) => `${now.get(item.file)?.sha256 ?? '(digest not reported)'}  ${item.file}\n    ${item.what}\n    from ${item.url}`);
    const sources = path.join(work, 'SOURCES.txt');
    fs.writeFileSync(sources, [`${name} ${tool.version} for Framely Bridge - ${mirror.tag}`, '', ...lines, ''].join('\n'));
    gh(['release', 'upload', mirror.tag, sources, '--repo', mirror.repo, '--clobber']);
    console.log(`mirror: ${mirror.repo} @ ${mirror.tag} holds ${wanted.length} files and SOURCES.txt`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const mirrored = Object.entries(tools).filter(([, tool]) => tool?.mirror?.repo && tool.mirror.tag);
if (mirrored.length === 0) console.log('mirror: bridge/tools.json names no mirror; nothing to do');
for (const [name, tool] of mirrored) await mirrorTool(name, tool);
