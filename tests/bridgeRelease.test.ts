/**
 * The Framely Bridge release: what the browser is allowed to be told.
 *
 * The release manifest names files the person will run, so the parser is
 * strict - the exact shape the workflow writes, every installer under the
 * official release location. Also: which installer fits which computer,
 * and version comparison for "an update is available".
 */

import { describe, expect, it } from 'vitest';
import { BRIDGE_RELEASE_DOWNLOAD_PREFIX, BRIDGE_RELEASE_PREVIOUS_REPO, BRIDGE_RELEASE_REPO, compareVersions, parseBridgeRelease, resolveBridgeTarget } from '../shared/bridge.js';

const PREFIX = BRIDGE_RELEASE_DOWNLOAD_PREFIX;

function sample(): Record<string, unknown> {
  return {
    schema: 1,
    name: 'Framely Bridge',
    version: '1.2.0',
    protocol: 1,
    minimumVersion: '1.0.0',
    releasedAt: '2026-09-20T00:00:00.000Z',
    notes: `https://github.com/${BRIDGE_RELEASE_REPO}/releases/tag/bridge-v1.2.0`,
    platforms: {
      'windows-x64': {
        target: 'windows-x64',
        installer: `${PREFIX}bridge-v1.2.0/FramelyBridge-1.2.0-windows-x64.exe`,
        filename: 'FramelyBridge-1.2.0-windows-x64.exe',
        sha256: 'a'.repeat(64),
        bytes: 150_000_000,
        status: 'stable',
        signed: true,
        components: [
          { id: 'bridge', version: '1.2.0', bytes: 86_000_000 },
          { id: 'yt-dlp', version: '2026.08.19', bytes: 17_000_000 },
          { id: 'ffmpeg', version: '8.1.2', bytes: 250_000_000 },
        ],
      },
    },
  };
}

describe('the release manifest parser', () => {
  it('accepts exactly the shape the workflow writes', () => {
    const release = parseBridgeRelease(sample());
    expect(release.version).toBe('1.2.0');
    expect(release.platforms['windows-x64']?.filename).toBe('FramelyBridge-1.2.0-windows-x64.exe');
    expect(release.platforms['windows-x64']?.components).toHaveLength(3);
  });

  it('refuses an installer that is not under the official release location', () => {
    for (const installer of ['https://evil.example/FramelyBridge.exe', 'https://github.com/someone-else/Framely/releases/download/x/FramelyBridge-1.2.0-windows-x64.exe', `${PREFIX}../../evil/FramelyBridge-1.2.0-windows-x64.exe`, `${PREFIX}x/FramelyBridge-1.2.0-windows-x64.exe?x=<script>`]) {
      const raw = sample();
      (raw.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.installer = installer;
      expect(() => parseBridgeRelease(raw), installer).toThrow(/refused/);
    }
  });

  it('after the move, still accepts the location releases came from (their manifests name it) - and nothing near either', () => {
    const moved = sample();
    const next = `https://github.com/${BRIDGE_RELEASE_PREVIOUS_REPO}/releases/download/`;
    (moved.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.installer = `${next}bridge-v1.2.0/FramelyBridge-1.2.0-windows-x64.exe`;
    moved.notes = `https://github.com/${BRIDGE_RELEASE_PREVIOUS_REPO}/releases/tag/bridge-v1.2.0`;
    expect(parseBridgeRelease(moved).platforms['windows-x64']?.installer.startsWith(next)).toBe(true);
    for (const installer of ['https://github.com/framelytv/other/releases/download/x/FramelyBridge-1.2.0-windows-x64.exe', 'https://github.com/fluffybeean/framely-releases-evil/releases/download/x/FramelyBridge-1.2.0-windows-x64.exe', 'https://github.com/fluffybeean/other/releases/download/x/FramelyBridge-1.2.0-windows-x64.exe', 'https://github.com/framelytv/framely-bridge-evil/releases/download/x/FramelyBridge-1.2.0-windows-x64.exe', 'https://github.com/framelytv-evil/framely-bridge/releases/download/x/FramelyBridge-1.2.0-windows-x64.exe']) {
      const raw = sample();
      (raw.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.installer = installer;
      expect(() => parseBridgeRelease(raw), installer).toThrow(/refused/);
    }
    // A location set for a test is the only one accepted.
    expect(() => parseBridgeRelease(moved, PREFIX)).toThrow(/refused/);
  });

  it('refuses a filename that does not match the installer, a bad checksum, an unknown target, a foreign notes page, another schema', () => {
    const cases: Array<(raw: Record<string, unknown>) => void> = [
      (raw) => ((raw.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.filename = 'other.exe'),
      (raw) => ((raw.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.sha256 = 'not-a-hash'),
      (raw) => ((raw.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.bytes = 0),
      (raw) => ((raw.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.status = 'beta'),
      (raw) => ((raw.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.components = []),
      (raw) => ((raw.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.components = [{ id: 'malware', version: '1', bytes: 1 }]),
      (raw) => ((raw.platforms as Record<string, unknown>)['amiga'] = (raw.platforms as Record<string, unknown>)['windows-x64']),
      (raw) => (raw.notes = 'https://evil.example/notes'),
      (raw) => (raw.schema = 2),
      (raw) => (raw.version = 'latest'),
      (raw) => (raw.name = 'Something Else'),
    ];
    for (const [index, mutate] of cases.entries()) {
      const raw = sample();
      mutate(raw);
      expect(() => parseBridgeRelease(raw), `case ${index}`).toThrow(/refused/);
    }
    expect(() => parseBridgeRelease(null)).toThrow();
    expect(() => parseBridgeRelease('x')).toThrow();
  });

  it('accepts another prefix only when told to (a test deployment)', () => {
    const raw = sample();
    (raw.platforms as Record<string, Record<string, unknown>>)['windows-x64']!.installer = 'http://127.0.0.1:9/FramelyBridge-1.2.0-windows-x64.exe';
    expect(() => parseBridgeRelease(raw)).toThrow();
    expect(parseBridgeRelease(raw, 'http://127.0.0.1:9/').platforms['windows-x64']?.installer).toContain('127.0.0.1');
  });
});

describe('versions', () => {
  it('compares semantic versions, pre-releases older than releases', () => {
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0', '1.1.0')).toBe(-1);
    expect(compareVersions('2.0.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.10', '1.0.9')).toBe(1);
  });
});

describe('which installer fits which computer', () => {
  it('picks from the OS and the architecture', () => {
    expect(resolveBridgeTarget({ platform: 'Windows', arch: 'x86', bitness: '64' })).toEqual({ os: 'windows', target: 'windows-x64' });
    expect(resolveBridgeTarget({ platform: 'Windows', arch: 'arm', bitness: '64' })).toEqual({ os: 'windows', target: 'windows-arm64' });
    expect(resolveBridgeTarget({ platform: 'macOS', arch: 'arm' })).toEqual({ os: 'macos', target: 'macos-arm64' });
    expect(resolveBridgeTarget({ platform: 'macOS', arch: 'x86' })).toEqual({ os: 'macos', target: 'macos-x64' });
    expect(resolveBridgeTarget({ platform: 'Linux', arch: 'x86_64' })).toEqual({ os: 'linux', target: 'linux-x64-deb' });
    expect(resolveBridgeTarget({ platform: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0)', arch: 'x86_64' })).toEqual({ os: 'windows', target: 'windows-x64' });
  });

  it('asks rather than guesses when the architecture is unknown, and offers nothing to a phone or an unsupported OS', () => {
    expect(resolveBridgeTarget({ platform: 'macOS', arch: null })).toEqual({ os: 'macos', target: null });
    expect(resolveBridgeTarget({ platform: 'Windows', arch: 'x86', bitness: '32' })).toEqual({ os: 'windows', target: null });
    expect(resolveBridgeTarget({ platform: 'Android', arch: 'arm', mobile: true })).toEqual({ os: null, target: null });
    expect(resolveBridgeTarget({ platform: 'iOS', arch: 'arm' })).toEqual({ os: null, target: null });
    expect(resolveBridgeTarget({ platform: 'Chrome OS', arch: 'x86' })).toEqual({ os: null, target: null });
  });
});
