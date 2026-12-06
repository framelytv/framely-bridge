// A stand-in for whisper.cpp's whisper-cli in tests: reads the arguments Framely Bridge passes, writes the full JSON
// whisper-cli would (two segments of tokens, special tokens and a word split across tokens included), and reports
// progress on stderr as whisper-cli does. It records its arguments beside the models, for the test to read.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
const out = value('-of');
const lang = value('-l');
fs.writeFileSync(path.join(process.env.FRAMELY_SPEECH_DIR, 'last-args.json'), JSON.stringify(args));
if (!fs.existsSync(value('-f')) || !fs.existsSync(value('-m'))) process.exit(2);
for (const pct of [0, 50, 100]) process.stderr.write(`whisper_print_progress_callback: progress = ${pct}%\n`);
if (process.env.FAKE_WHISPER_FAIL) process.exit(3);
const token = (text, from, to) => ({ text, offsets: { from, to } });
fs.writeFileSync(`${out}.json`, JSON.stringify({
  result: { language: lang === 'auto' ? 'en' : lang },
  transcription: [
    { text: ' We started Framely.', offsets: { from: 0, to: 2000 }, tokens: [token('[_BEG_]', 0, 0), token(' We', 100, 300), token(' started', 300, 800), token(' Frame', 900, 1200), token('ly.', 1200, 1600), token('[_TT_80]', 1600, 1600)] },
    { text: ' Because editing took too long', offsets: { from: 3000, to: 5000 }, tokens: [token(' Because', 3000, 3400), token(' editing', 3400, 3900), token(' took', 3900, 4200), token(' too', 4200, 4500), token(' long', 4500, 4900)] },
  ],
}));
