// A stand-in for the local sound engines in tests: it takes the arguments Framely Bridge gives the real programs and
// writes a plain tone as long as was asked for. It is not a model, and nothing it makes says anything about one.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const words = value('--text') ?? value('--prompt') ?? '';
const seconds = Number(value('--duration-seconds') ?? value('--seconds'));
const rate = args.includes('--task') ? 48_000 : 44_100;
if (process.env.FAKE_ENGINE_NOTES) fs.writeFileSync(path.join(process.env.FAKE_ENGINE_NOTES, 'last-args.json'), JSON.stringify(args));
if (/fail/.test(words)) { process.stderr.write('vk::OutOfDeviceMemoryError\n'); process.exit(1); }
const make = () => {
  const frames = Math.round(seconds * rate);
  const wav = Buffer.alloc(44 + frames * 4);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 4, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 4, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(frames * 4, 40);
  const pitch = 220 + (Number(value('--seed')) % 12) * 20;
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * pitch * i) / rate) * 8000);
    wav.writeInt16LE(sample, 44 + i * 4);
    wav.writeInt16LE(sample, 46 + i * 4);
  }
  fs.writeFileSync(value('--out'), wav);
};
setTimeout(make, /slow/.test(words) ? 60_000 : 200);
