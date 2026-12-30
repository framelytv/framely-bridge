/**
 * The real VST 3 host with a real VST 3 file - Framely's own test effect (tests/native/test-effect), built by
 * `node scripts/bridge/vst-host.mjs --test-effect`. Without that build (or off Windows) there is nothing to run, and
 * these are skipped: tests/bridgePlugins.test.ts covers Bridge's side with a stand-in.
 *
 * What a sound comes back as is worked out here by hand: the level, the echo a quarter of a second later, the delay
 * the effect adds taken off again, its last echo kept; its settings carried by number and by what it keeps; its own
 * window opened, moved and closed; a crash told apart from a refusal.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const built = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'bridge', 'vst-host');
const host = path.join(built, 'framely-vst-host.exe');
const effect = path.join(built, 'vst3', 'Framely Test.vst3');
const here = process.platform === 'win32' && fs.existsSync(host) && fs.existsSync(effect);

interface Answer { code: number | null; out: string; err: string; json: Record<string, unknown> }

describe.skipIf(!here)('the VST 3 host', () => {
  let dir: string;
  const uid: Record<string, string> = {};
  const run = (args: string[]): Answer => {
    const result = spawnSync(host, args, { encoding: 'utf8', timeout: 30_000 });
    const last = result.stdout.trim().split('\n').pop() ?? '';
    let json = {};
    try { json = JSON.parse(last) as Record<string, unknown>; } catch { /* it refused */ }
    return { code: result.status, out: result.stdout, err: result.stderr, json };
  };
  const write = (name: string, left: (i: number) => number, frames: number): string => {
    const wav = Buffer.alloc(44 + frames * 8);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(3, 20); wav.writeUInt16LE(2, 22); wav.writeUInt32LE(48_000, 24); wav.writeUInt32LE(384_000, 28); wav.writeUInt16LE(8, 32); wav.writeUInt16LE(32, 34);
    wav.write('data', 36); wav.writeUInt32LE(frames * 8, 40);
    for (let i = 0; i < frames; i += 1) { wav.writeFloatLE(left(i), 44 + i * 8); wav.writeFloatLE(0.25, 48 + i * 8); }
    const file = path.join(dir, name);
    fs.writeFileSync(file, wav);
    return file;
  };
  const read = (file: string) => {
    const wav = fs.readFileSync(file);
    return { frames: (wav.length - 44) / 8, left: (i: number) => wav.readFloatLE(44 + i * 8), right: (i: number) => wav.readFloatLE(48 + i * 8) };
  };

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'framely-vst-host-'));
    for (const one of run(['list', effect]).json as unknown as Array<{ uid: string; name: string }>) uid[one.name.replace('Framely Test ', '')] = one.uid;
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('lists what a file holds, and tells an instrument from an effect', () => {
    const all = run(['list', effect]).json as unknown as Array<{ name: string; instrument: boolean; vendor: string }>;
    expect(all.map((one) => [one.name, one.instrument])).toEqual([['Framely Test Gain', false], ['Framely Test Crash', false], ['Framely Test Stuck', false], ['Framely Test Synth', true]]);
    expect(all[0]!.vendor).toBe('Framely Tests');
  });

  it('says what can be set, in the plugin’s own words', () => {
    const told = run(['describe', effect, uid.Gain!]).json as { window: boolean; latency: number; tail: number; params: Array<{ name: string; text: string; steps: number; texts: string[] }> };
    expect(told).toMatchObject({ window: true, latency: 64, tail: 12_000 });
    expect(told.params.map((one) => [one.name, one.text, one.steps])).toEqual([['Level', '1.0000', 0], ['Flip', 'Off', 1]]);
    expect(told.params[1]!.texts).toEqual(['Off', 'On']);
  });

  it('puts a sound through it, in time to the sample, with its last echo', () => {
    const sound = (i: number): number => (i % 97) / 200;
    const input = write('in.wav', sound, 30_000);
    const params = path.join(dir, 'params.txt');
    fs.writeFileSync(params, '1 0.25\n2 1\nnonsense\n9 7\n');
    const out = path.join(dir, 'out.wav');
    const answer = run(['render', effect, uid.Gain!, '--in', input, '--out', out, '--params', params, '--tail', '96000']);
    expect([answer.code, answer.json]).toEqual([0, { frames: 42_000, rate: 48_000, latency: 64, mended: 0 }]);
    expect(answer.out).toMatch(/progress 1\.00/);
    const back = read(out);
    for (const i of [0, 1, 500, 11_999, 12_000, 29_999, 41_999]) {
      const now = i < 30_000 ? sound(i) : 0;
      const then = i >= 12_000 ? sound(i - 12_000) : 0;
      expect(back.left(i)).toBeCloseTo(-0.5 * (now + 0.25 * then), 5);
    }
    // Room for no tail: exactly as long as it was.
    expect((run(['render', effect, uid.Gain!, '--in', input, '--out', out]).json as { frames: number }).frames).toBe(30_000);
  });

  it('opens the plugin’s window, keeps what is moved there, and closes when told', async () => {
    const keep = path.join(dir, 'keep.bin');
    const child = spawn(host, ['window', effect, uid.Gain!, '--keep', keep, '--title', 'Framely test'], { env: { ...process.env, FRAMELY_TEST_EFFECT_MOVES: '1' } });
    let out = '';
    const over = new Promise<number | null>((resolve) => child.on('close', resolve));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`It never said so: ${out}`)), 15_000);
      child.stdout.setEncoding('utf8').on('data', (text: string) => {
        out += text;
        if (out.includes('changed')) { clearTimeout(timer); resolve(); }
      });
    });
    child.stdin.write('close\n');
    expect(await over).toBe(0);
    expect(out.split('\n')[0]!.trim()).toBe('open');
    // The slider moved itself to a quarter: that is what the plugin holds now, and what a later run starts from.
    const again = run(['describe', effect, uid.Gain!, '--state', keep]).json as { params: Array<{ value: number }> };
    expect(again.params[0]!.value).toBeCloseTo(0.25, 6);
  });

  it('closes its window by itself when Bridge is gone', async () => {
    const child = spawn(host, ['window', effect, uid.Gain!, '--keep', path.join(dir, 'gone.bin')]);
    const over = new Promise<number | null>((resolve) => child.on('close', resolve));
    await new Promise((resolve) => child.stdout.once('data', resolve));
    child.stdin.end();
    expect(await over).toBe(0);
  });

  it('tells a crash from a refusal', () => {
    const input = write('one.wav', () => 0.5, 5000);
    const out = path.join(dir, 'no.wav');
    expect(run(['render', effect, uid.Crash!, '--in', input, '--out', out])).toMatchObject({ code: 9 });
    expect(run(['list', path.join(dir, 'one.wav')])).toMatchObject({ code: 3, err: 'The plugin would not open.\n' });
    expect(run(['describe', effect, 'F'.repeat(32)]).code).toBe(3);
    fs.writeFileSync(path.join(dir, 'bad.bin'), 'FRVS\u0001\u00ff\u00ff\u00ff\u007f');
    expect(run(['describe', effect, uid.Gain!, '--state', path.join(dir, 'bad.bin')]).code).toBe(5);
    expect(run(['format', effect, uid.Gain!]).code).toBe(2);
  });
});
