/**
 * A stand-in for llama-server in tests (tests/bridgeAssistant.test.ts): takes the same arguments, listens where it is
 * told, answers only to its key, and writes down what it was asked. It thinks nothing: what it says is fixed.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const args = process.argv.slice(2);
const after = (name) => args[args.indexOf(name) + 1];
const notes = path.join(path.dirname(path.dirname(after('--model'))), '..', 'notes.jsonl');
const note = (what) => fs.appendFileSync(notes, `${JSON.stringify(what)}\n`);
const key = process.env.LLAMA_API_KEY ?? '';
note({ started: process.pid, args, key, strays: Object.keys(process.env).filter((name) => /^(LLAMA_ARG|FRAMELY_)/.test(name)) });

http.createServer((req, res) => {
  if (req.url === '/health') return void res.end('{"status":"ok"}');
  if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401); return void res.end('{}'); }
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const asked = JSON.parse(body);
    const user = asked.messages[1].content;
    note({ asked });
    if (user.includes('too much') && user.length > 12_000) { res.writeHead(400); return void res.end('{"error":{"type":"exceed_context_size_error"}}'); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const say = (content) => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    say('{"say": "I’ve warmed ');
    if (user.includes('take your time')) return;
    say('it.", "calls": [{"name": "grade", "args": {"target": "c2", "temperature": 0.3}}, {"name": "format_disk", "args": {}}]}');
    res.end('data: [DONE]\n\n');
  });
}).listen(Number(after('--port')), after('--host'));
