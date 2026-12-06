import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
// @ts-expect-error - a build script (plain ESM), without type declarations
import { changedSinceManifest, programsToSign, signCommand } from '../scripts/bridge/sign.mjs';

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

describe('Bridge signing order (Windows)', () => {
  it('builds each signtool command the way Inno Setup does: $f is the quoted file name', () => {
    expect(signCommand('"C:\\kits\\signtool.exe" sign /fd SHA256 /dlib "x.dll" $f', 'C:\\out\\tools\\ffmpeg.exe')).toBe('"C:\\kits\\signtool.exe" sign /fd SHA256 /dlib "x.dll" "C:\\out\\tools\\ffmpeg.exe"');
    expect(() => signCommand('signtool sign /fd SHA256', 'a.exe')).toThrow(/\$f/);
  });

  it('signs every program that is installed - the Bridge, its tray and the tools - and nothing else', () => {
    expect(programsToSign('out/framely-bridge.exe', 'out/FramelyBridgeTray.exe', { 'yt-dlp': ['out/tools/yt-dlp.exe'], ffmpeg: ['out/tools/ffmpeg.exe', 'out/tools/readme.txt'] }))
      .toEqual(['out/framely-bridge.exe', 'out/FramelyBridgeTray.exe', 'out/tools/yt-dlp.exe', 'out/tools/ffmpeg.exe']);
    expect(programsToSign('out/framely-bridge.exe', null, null)).toEqual(['out/framely-bridge.exe']);
  });

  it('finds any installed file changed after the manifest hashed it (what a later signature would do)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-sign-'));
    fs.mkdirSync(path.join(dir, 'tools'));
    const exe = Buffer.from('MZ program');
    const tool = Buffer.from('MZ tool');
    fs.writeFileSync(path.join(dir, 'framely-bridge.exe'), exe);
    fs.writeFileSync(path.join(dir, 'tools', 'ffmpeg.exe'), tool);
    const manifest = { components: [{ files: [{ path: 'framely-bridge.exe', sha256: sha(exe), bytes: exe.length }] }, { files: [{ path: 'tools/ffmpeg.exe', sha256: sha(tool), bytes: tool.length }, { path: 'tools/gone.exe', sha256: 'x', bytes: 1 }] }] };
    expect(changedSinceManifest(manifest, dir)).toEqual(['tools/gone.exe (missing)']);
    fs.appendFileSync(path.join(dir, 'tools', 'ffmpeg.exe'), 'appended certificate');
    expect(changedSinceManifest(manifest, dir)).toEqual(['tools/ffmpeg.exe', 'tools/gone.exe (missing)']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stays in that order: the build signs before it writes the manifest, and the installer never re-signs what it installs', () => {
    const build = fs.readFileSync('scripts/bridge/build.mjs', 'utf8');
    const signs = build.lastIndexOf('signWindowsPrograms(');
    const hashes = build.lastIndexOf('writeManifest(exe');
    expect(signs).toBeGreaterThan(0);
    expect(signs).toBeLessThan(hashes);
    const files = /\[Files\]([\s\S]*?)\n\[/.exec(fs.readFileSync('installers/windows/framely-bridge.iss', 'utf8'))![1]!;
    expect(files).not.toMatch(/sign/i);
  });
});
