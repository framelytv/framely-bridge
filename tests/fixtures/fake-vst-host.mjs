// A stand-in for framely-vst-host in tests: the same commands and the same kind of answers, with no plugin and no
// Windows. Which "plugin" a file holds is written in the file itself: gain, synth, crash, stuck, big or broken.
import fs from 'node:fs';
import path from 'node:path';

const [job, module, uid, ...rest] = process.argv.slice(2);
const value = (flag) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : null);
const inside = path.join(module, 'Contents', 'x86_64-win', path.basename(module));
const kind = fs.readFileSync(fs.existsSync(inside) ? inside : module, 'utf8').split('\n')[0].trim();
const uids = { gain: 'A'.repeat(32), synth: 'B'.repeat(32), crash: 'C'.repeat(32), stuck: 'D'.repeat(32), big: 'E'.repeat(32) };
const say = (line) => fs.writeSync(1, `${line}\n`);

if (kind === 'broken') { process.stderr.write('The plugin would not open.\n'); process.exit(3); }
if (job === 'list') {
  say(JSON.stringify([{ uid: uids[kind], name: `Test ${kind}`, vendor: 'Nobody', version: '1.0', kinds: kind === 'synth' ? 'Instrument|Synth' : 'Fx|Dynamics', instrument: kind === 'synth' }]));
  process.exit(0);
}
if (uid !== uids[kind]) process.exit(3);

// What it is set to: kept in the wrapper's first part as text, changed values on top.
let level = 0.5;
if (value('--state')) level = Number(fs.readFileSync(value('--state')).subarray(9).toString('utf8', 0, 8));
if (value('--params')) for (const line of fs.readFileSync(value('--params'), 'utf8').split('\n')) if (line.startsWith('1 ')) level = Number(line.slice(2));
const kept = () => {
  const text = Buffer.from(level.toFixed(6));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(text.length);
  return Buffer.concat([Buffer.from('FRVS\u0001', 'latin1'), size, text, Buffer.alloc(kind === 'big' ? 3_000_000 : 4)]);
};
const params = () => [{ id: 1, value: level, text: `${(level * 2).toFixed(2)} x`, name: 'Level', units: 'x', steps: 0, usual: 0.5, bypass: false, texts: ['0.00 x', '1.00 x', '2.00 x'] }];

if (job === 'describe') {
  say(JSON.stringify({ name: `Test ${kind}`, window: true, latency: 0, tail: 0, channels: [2, 2], params: params() }));
} else if (job === 'render') {
  if (kind === 'crash') process.exit(9);
  if (kind === 'stuck') setInterval(() => undefined, 1000);
  else {
    const wav = fs.readFileSync(value('--in'));
    fs.writeFileSync(path.join(process.env.FAKE_VST_NOTES, 'last-args.json'), JSON.stringify({ rest, cwd: process.cwd(), told: Object.keys(process.env).filter((name) => name.startsWith('FRAMELY')) }));
    say('progress 0.50');
    for (let at = 44; at + 4 <= wav.length; at += 4) wav.writeFloatLE(wav.readFloatLE(at) * level * 2, at);
    fs.writeFileSync(value('--out'), wav);
    say(JSON.stringify({ frames: (wav.length - 44) / 8, rate: 48000, latency: 0, mended: 0 }));
  }
} else if (job === 'window') {
  say('open');
  setTimeout(() => { level = 0.25; fs.writeFileSync(value('--keep'), kept()); say('changed'); }, 80);
  process.stdin.setEncoding('utf8').on('data', (text) => {
    if (!text.includes('close')) return;
    fs.writeFileSync(value('--keep'), kept());
    say(JSON.stringify({ closed: true, params: params() }));
    process.exit(0);
  });
}
