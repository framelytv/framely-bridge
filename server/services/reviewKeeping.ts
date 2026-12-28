/**
 * "Keep this review available from this computer" (shared/keeping.ts): finished copies the person chose to offer while
 * no page of theirs is open, each in a folder of its own beside the Bridge's settings.
 *
 *   what is kept   one file per share, handed over by the page and checked byte for byte. It is a copy made for the
 *                  review: no workspace, import or other file of this computer can be reached through any of this.
 *   Review Hosting off until the person turns it on, by keeping a review or with its own switch; off, nothing is asked
 *                  offered or sent and the copies stay where they are, until the review they are for is over.
 *   who decides    the review's own address. It is asked outwards, with a key good for that one copy; an answer lasts
 *                  a couple of minutes, and without a fresh one nothing is offered. Nobody outside this computer can
 *                  call this program: it learns from those answers that somebody has asked, and joins them itself.
 *   stopping       from the Windows tray, the page, or the review itself; each deletes the copy here.
 *   starting again only what the person said may, and only once the review's address has said yes again.
 *
 * Sending the bytes to somebody is another part's work (reviewSending.ts, given to this one with `provideSender`).
 * Without it nothing can be shared: the feature isn't announced, and a page that asks anyway is refused.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { KEEP_ID, KEEP_KEY, KEEP_LIMITS, KEPT_WORDS, PRINT_BYTES, type Hosting, type KeepAnswer, type KeepJoin, type KeepOrder, type KeepSaid, type KeepState, type KeptState, type KeptView } from '../../shared/keeping.js';
import { AppError } from '../lib/errors.js';
import { loadBaseConfig } from '../lib/baseConfig.js';
import { bridgeDataDir } from './bridgeWorkspaces.js';

interface Held extends KeepOrder {
  sent: number;
  paused: boolean;
  /** The file as it was when it was last checked whole. Null: not all here yet. */
  file: { size: number; modified: number } | null;
}
type Saying = Pick<KeepSaid, 'tell' | 'over' | 'ways'>;
interface Share {
  held: Held; state: KeptState; lease: { from: number; until: number } | null; open: Set<Readable>; saving: Promise<void>;
  asking: Promise<void> | null; again: boolean; next: NodeJS.Timeout | null; heard: number; saying: Saying;
}
const IDLE_SECONDS = 600;
const nothing = (): Saying => ({ tell: [], over: [], ways: [] });
const shareFrom = (held: Held, state: KeptState): Share => ({ held, state, lease: null, open: new Set(), saving: Promise.resolve(), asking: null, again: false, next: null, heard: 0, saying: nothing() });

/** What joins this computer to somebody's browser. Told of everybody to be sent a copy each time the review answers; those it isn't told of any more are over. */
export interface Sender {
  joins(share: { id: string; mime: string; bytes: number }, all: KeepJoin[]): void;
  /** Nothing of this one goes any further, now. */
  end(id: string): void;
  going(id: string): number;
}

const shares = new Map<string, Share>();
let loaded: Promise<void> | null = null;
let sender: Sender | null = null;
let hosting = false;

/** Called once by the part that joins this computer to somebody's browser, when there is one. */
export function provideSender(part: Sender): void { sender = part; }
export const canKeepReviews = (): boolean => sender !== null;

const home = (): string => path.join(bridgeDataDir(), 'review-copies');
const folder = (id: string): string => path.join(home(), id);
const copyFile = (id: string): string => path.join(folder(id), 'copy');
const switchFile = (): string => path.join(home(), 'hosting.json');
const missing = () => new AppError('This computer isn’t keeping that review.', { code: 'not-found', status: 404 });
const invalid = (words: string) => new AppError(words, { code: 'invalid-request', status: 400 });

/** One website and nothing more of it: https, or this same computer for a Bridge that is being developed. */
function siteOf(value: unknown): string {
  try {
    const url = new URL(String(value));
    const local = ['localhost', '127.0.0.1'].includes(url.hostname) || url.hostname.endsWith('.localhost');
    if (url.origin === value && (url.protocol === 'https:' ? !local : local && url.protocol === 'http:' && loadBaseConfig().env !== 'production')) return url.origin;
  } catch { /* Said below. */ }
  throw invalid('That isn’t the address of a review.');
}
const line = (value: unknown, most: number): string => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, most) : '');
const whole = (value: unknown, most: number): number | null => (Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= most ? Number(value) : null);

export function orderOf(body: Record<string, unknown>): KeepOrder {
  const bytes = whole(body.bytes, KEEP_LIMITS.bytes);
  const mostSent = whole(body.mostSent, Number.MAX_SAFE_INTEGER);
  const until = Date.parse(String(body.until));
  if (typeof body.id !== 'string' || !KEEP_ID.test(body.id) || typeof body.key !== 'string' || !KEEP_KEY.test(body.key) || typeof body.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(body.sha256)
    || !bytes || !mostSent || !(until > Date.now()) || !/^(video|audio|image)\/[\w.+-]{1,60}$/.test(String(body.mime))) throw invalid('That isn’t a review this Bridge can keep.');
  return { id: body.id, key: body.key, home: siteOf(body.home), title: line(body.title, 200) || 'A review', mime: String(body.mime), bytes, sha256: body.sha256, until: new Date(until).toISOString(), people: peopleOf(body.people), mostSent, again: body.again === true };
}
const peopleOf = (value: unknown): string[] => (Array.isArray(value) ? value.slice(0, 50).map((one) => line(one, 80)).filter(Boolean) : []);

const viewOf = ({ held, state: real }: Share): KeptView => {
  const state = hosting || real === 'waiting' ? real : 'off';
  return { id: held.id, title: held.title, bytes: held.bytes, people: held.people, until: held.until, state, words: KEPT_WORDS[state], sent: held.sent, mostSent: held.mostSent, again: held.again, going: sender?.going(held.id) ?? 0 };
};

/** One at a time for each: two at once would be putting their file in the same place. Windows also refuses it for a moment while anything reads it. */
function save(share: Share): Promise<void> {
  const next = share.saving.catch(() => undefined).then(async () => {
    if (!shares.has(share.held.id) && share.held.file) return;
    const target = path.join(folder(share.held.id), 'share.json');
    const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    // Its key is in it: for this person's own account on this computer only.
    await fs.writeFile(temp, JSON.stringify(share.held, null, 2), { encoding: 'utf8', mode: 0o600 });
    for (let turn = 0; ; turn += 1) {
      try { return await fs.rename(temp, target); } catch (error) {
        if (turn === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) { await fs.rm(temp, { force: true }).catch(() => undefined); throw error; }
        await new Promise((resolve) => { setTimeout(resolve, 20 * (turn + 1)); });
      }
    }
  });
  share.saving = next;
  return next;
}
function shut(share: Share): void {
  share.lease = null;
  sender?.end(share.held.id);
  share.saying = nothing();
  for (const stream of share.open) stream.destroy();
  share.open.clear();
}
async function drop(share: Share): Promise<void> {
  shares.delete(share.held.id);
  if (share.next) clearTimeout(share.next);
  shut(share);
  await share.saving.catch(() => undefined);
  await fs.rm(folder(share.held.id), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

/* ---------- Asking whether it still may ---------- */

async function put(share: Share, state: KeepState, saying: Saying, patience = 10_000): Promise<{ answer: KeepAnswer | null } | null> {
  try {
    const response = await fetch(`${share.held.home}/api/room/kept`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(patience),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${share.held.id}.${share.held.key}` },
      body: JSON.stringify({ state, sent: share.held.sent, heard: share.heard, ...saying } satisfies KeepSaid),
    });
    // Only this one answer means it is over. Anything else is a network, or an address, having a bad day.
    if (response.status === 410) return { answer: null };
    if (!response.ok) return null;
    const answer = await response.json() as KeepAnswer;
    return ['on', 'paused'].includes(answer.state) && Number.isFinite(answer.seconds) && Date.parse(answer.until) > 0 && Array.isArray(answer.joins) ? { answer } : null;
  } catch { return null; }
}
function ask(share: Share): Promise<void> {
  let wait: number = KEEP_LIMITS.restSeconds;
  if (share.next) clearTimeout(share.next);
  share.next = null;
  return (share.asking ??= (async () => {
    const { held } = share;
    if (Date.parse(held.until) <= Date.now()) return void (await drop(share));
    if (!held.file) return;
    const from = Date.now();
    const { saying } = share;
    share.saying = nothing();
    const said = await put(share, !hosting || held.paused || share.state === 'changed' || share.state === 'spent' ? 'paused' : 'on', saying);
    if (!shares.has(held.id)) return;
    // Not said after all: with the next one, unless what it was about has stopped since.
    if (!said && share.lease) wait = KEEP_LIMITS.nearSeconds;
    if (!said && share.lease) share.saying = { tell: [...saying.tell, ...share.saying.tell], over: [...saying.over, ...share.saying.over], ways: [...saying.ways, ...share.saying.ways] };
    if (said && !said.answer) return void (await drop(share));
    if (said?.answer) {
      const { answer } = said;
      if (answer.sha256 !== held.sha256 || answer.bytes !== held.bytes) { shut(share); share.state = 'changed'; return; }
      const until = new Date(Math.min(Date.parse(answer.until), Date.parse(held.until))).toISOString();
      const people = peopleOf(answer.people);
      if (until !== held.until || people.join('\n') !== held.people.join('\n')) { Object.assign(held, { until, people }); await save(share); }
      if (!hosting || held.paused || ['changed', 'spent'].includes(share.state)) return;
      if (answer.state === 'paused') { shut(share); share.state = 'paused'; return; }
      // Counted from when it was asked, and never longer than this Bridge itself allows.
      share.lease = { from, until: from + Math.min(answer.seconds, KEEP_LIMITS.leaseSeconds) * 1000 };
      share.state = 'on';
      wait = Math.min(KEEP_LIMITS.restSeconds, Math.max(0.2, Number(answer.next) || KEEP_LIMITS.restSeconds));
      share.heard = Math.max(share.heard, ...answer.joins.flatMap((join) => join.notes.map((note) => note.id)));
      sender?.joins({ id: held.id, mime: held.mime, bytes: held.bytes }, answer.joins.slice(0, KEEP_LIMITS.atOnce));
    } else if (!leased(share) && share.state === 'on') { shut(share); share.state = 'asking'; }
  })().catch(() => undefined).finally(() => {
    share.asking = null;
    if (!shares.has(share.held.id)) return;
    // Paused or off, it only looks now and then whether the review is over and the copy should go.
    if (!hosting || share.held.paused) wait = IDLE_SECONDS;
    // Something was to be said while it was asking: at once, then.
    if (share.again) { share.again = false; void ask(share); return; }
    share.next = setTimeout(() => { if (share.state === 'on' && !leased(share)) { shut(share); share.state = 'asking'; } void ask(share); }, wait * 1000);
    share.next.unref();
  }));
}
/** What the sending part has for somebody, passed on by the review's address with the next question, which is asked now. */
export function tellReview(id: string, what: Partial<Saying>): void {
  const share = shares.get(id);
  if (!share) return;
  for (const kind of ['tell', 'over', 'ways'] as const) (share.saying[kind] as unknown[]).push(...(what[kind] ?? []));
  if (share.asking) share.again = true; else void ask(share);
}
/** A computer that slept, or had its clock put back, has no yes until it has asked again. */
const leased = ({ lease }: Share): boolean => lease !== null && Date.now() >= lease.from && Date.now() < lease.until;

/* ---------- Taking one on ---------- */

export async function offerReview(order: KeepOrder): Promise<KeptView> {
  if (!sender) throw new AppError('This Framely Bridge can’t send a review to anybody yet.', { code: 'not-available', status: 404 });
  await loadKept();
  if (shares.has(order.id)) throw new AppError('This computer is keeping that already.', { code: 'exists', status: 409 });
  if (shares.size >= KEEP_LIMITS.copies) throw new AppError(`This computer keeps ${KEEP_LIMITS.copies} reviews already. Stop one first.`, { code: 'too-many', status: 409 });
  await fs.mkdir(folder(order.id), { recursive: true });
  // Keeping one is saying yes to it, and the page says so.
  if (!hosting) await switchTo(true);
  await mustFit(order.bytes);
  const share = shareFrom({ ...order, sent: 0, paused: false, file: null }, 'waiting');
  await save(share);
  shares.set(order.id, share);
  return viewOf(share);
}
async function mustFit(bytes: number): Promise<void> {
  const free = await fs.statfs(home()).then((disk) => Number(disk.bavail) * Number(disk.bsize)).catch(() => null);
  if (free !== null && free < bytes + 64 * 1024 * 1024) throw new AppError('There isn’t enough room on this computer to keep a copy. Nothing was shared.', { code: 'disk-full', status: 507 });
}

/** The copy itself. Offered only once it is all here and is exactly the one the review lists. */
export async function takeCopy(id: string, body: Readable): Promise<KeptView> {
  const share = await shareOf(id);
  if (share.state !== 'waiting') throw new AppError('This computer has that copy already.', { code: 'exists', status: 409 });
  const { held } = share;
  const temp = path.join(folder(id), `.${randomBytes(6).toString('hex')}.part`);
  try {
    await mustFit(held.bytes);
    const print = printing();
    let size = 0;
    await pipeline(body, async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > held.bytes) throw new AppError('That isn’t the copy this review lists.', { code: 'not-the-same', status: 409 });
        print.add(chunk);
        yield chunk;
      }
    }, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    if (size !== held.bytes || print.done() !== held.sha256) throw new AppError('That isn’t the copy this review lists. Nothing was shared.', { code: 'not-the-same', status: 409 });
    await fs.rename(temp, copyFile(id));
    held.file = await now(id);
    await save(share);
    share.state = 'asking';
  } catch (error) {
    // Nothing half done is left on their disk.
    await fs.rm(temp, { force: true }).catch(() => undefined);
    await drop(share).catch(() => undefined);
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new AppError('This computer ran out of room for the copy. Nothing was shared.', { code: 'disk-full', status: 507 });
    throw new AppError('The copy didn’t arrive whole. Nothing was shared.', { code: 'incomplete', status: 400 });
  }
  await ask(share);
  return viewOf(share);
}
const now = async (id: string): Promise<Held['file']> => fs.lstat(copyFile(id)).then((stat) => (stat.isFile() ? { size: stat.size, modified: stat.mtimeMs } : null), () => null);

/* ---------- What the person can do ---------- */

async function shareOf(id: string): Promise<Share> {
  await loadKept();
  const share = shares.get(id);
  if (!share) throw missing();
  return share;
}
export const keptReview = async (id: string): Promise<KeptView> => viewOf(await shareOf(id));
export async function pauseReview(id: string): Promise<KeptView> {
  const share = await shareOf(id);
  shut(share);
  share.held.paused = true;
  if (['on', 'asking'].includes(share.state)) share.state = 'paused';
  await save(share);
  void ask(share);
  return viewOf(share);
}
export async function resumeReview(id: string): Promise<KeptView> {
  const share = await shareOf(id);
  share.held.paused = false;
  await save(share);
  if (share.state === 'paused') share.state = 'asking';
  // One that was being asked while it was paused has the old answer.
  await share.asking;
  await ask(share);
  return viewOf(share);
}
export async function setAgain(id: string, again: boolean): Promise<KeptView> {
  const share = await shareOf(id);
  share.held.again = again;
  await save(share);
  return viewOf(share);
}
/** Stopped for good: the copy goes from this computer whether or not the review's address can be told just now. */
export async function stopReview(id: string): Promise<void> {
  const share = await shareOf(id);
  await drop(share);
  await put(share, 'ended', nothing(), 5_000);
}

/** Everything of Review Hosting, as its page shows it. */
export async function hostingNow(): Promise<Hosting> {
  await loadKept();
  const free = await fs.statfs(home()).then((disk) => Number(disk.bavail) * Number(disk.bsize)).catch(() => null);
  return { on: hosting, reviews: [...shares.values()].map(viewOf), used: [...shares.values()].reduce((sum, { held }) => sum + (held.file?.size ?? 0), 0), free };
}
/** All of it at once. Off, nothing is offered or sent; the copies stay, and what was paused stays paused when it is on again. */
export async function setHosting(on: boolean): Promise<Hosting> {
  if (!sender) throw new AppError('This Framely Bridge can’t send a review to anybody yet.', { code: 'not-available', status: 404 });
  await loadKept();
  await switchTo(on);
  for (const share of shares.values()) {
    if (!on) shut(share);
    if (['on', 'asking'].includes(share.state)) share.state = 'asking';
  }
  // Told either way, so nobody is sent to a computer that won't answer.
  await Promise.all([...shares.values()].map(async (share) => { await share.asking; await ask(share); }));
  return hostingNow();
}
async function switchTo(on: boolean): Promise<void> {
  hosting = on;
  await fs.mkdir(home(), { recursive: true });
  await fs.writeFile(switchFile(), JSON.stringify({ on }), 'utf8');
}

/* ---------- After a restart ---------- */

/** What was kept before. Only what the person said may goes on by itself; the rest is there, paused, for them to resume or delete. */
export function loadKept(): Promise<void> {
  return (loaded ??= (async () => {
    hosting = await fs.readFile(switchFile(), 'utf8').then((text) => (JSON.parse(text) as { on?: unknown }).on === true).catch(() => false);
    for (const entry of await fs.readdir(home(), { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !KEEP_ID.test(entry.name)) continue;
      const share = await read(entry.name);
      if (!share) { await fs.rm(folder(entry.name), { recursive: true, force: true }).catch(() => undefined); continue; }
      shares.set(entry.name, share);
    }
    for (const share of shares.values()) void ask(share);
  })());
}
async function read(id: string): Promise<Share | null> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(folder(id), 'share.json'), 'utf8')) as Partial<Held>;
    // Past its last day it is refused here, and its copy goes.
    const held: Held = { ...orderOf(raw as Record<string, unknown>), sent: Math.max(0, Number(raw.sent) || 0), paused: raw.paused === true || raw.again !== true, file: null };
    if (held.id !== id) return null;
    // Read again from its first byte to its last: a file can be changed while nothing is running.
    if ((await now(id))?.size !== held.bytes || (await hashFile(copyFile(id))) !== held.sha256) return null;
    held.file = await now(id);
    return shareFrom(held, held.sent >= held.mostSent ? 'spent' : held.paused ? 'paused' : 'asking');
  } catch { return null; }
}
async function hashFile(file: string): Promise<string> {
  const print = printing();
  for await (const chunk of createReadStream(file)) print.add(chunk as Buffer);
  return print.done();
}
/** A copy's print, taken as it goes by, however it is cut up on the way: the same one a page takes. */
export function printing(): { add(bytes: Buffer): void; done(): string } {
  const all = createHash('sha256');
  let piece = createHash('sha256');
  let taken = 0;
  return {
    add: (bytes) => {
      for (let at = 0; at < bytes.length;) {
        const part = bytes.subarray(at, at + PRINT_BYTES - taken);
        piece.update(part);
        at += part.length;
        taken += part.length;
        if (taken === PRINT_BYTES) { all.update(piece.digest()); piece = createHash('sha256'); taken = 0; }
      }
    },
    done: () => { if (taken) all.update(piece.digest()); return all.digest('hex'); },
  };
}

/* ---------- For the part that sends it ---------- */

/** A stretch of the copy, while everything it rests on holds; it ends in the middle when that stops being so. */
export async function openCopy(id: string, from = 0, to = Infinity): Promise<Readable> {
  const share = await shareOf(id);
  const { held } = share;
  if (!hosting) throw new AppError(KEPT_WORDS.off, { code: 'review-off', status: 409 });
  const refuse = (): never => { throw new AppError(KEPT_WORDS[share.state], { code: `review-${share.state}`, status: 409 }); };
  if (share.state === 'on' && !leased(share)) { shut(share); share.state = 'asking'; }
  // Back online, or awake again: asked at once, not at the next turn.
  if (share.state === 'asking') await ask(share);
  if (share.state !== 'on') refuse();
  if (share.open.size >= KEEP_LIMITS.atOnce) throw new AppError(`It’s going to ${KEEP_LIMITS.atOnce} people already. Try again in a moment.`, { code: 'busy', status: 429 });
  const end = Math.min(to, held.bytes);
  if (!Number.isSafeInteger(from) || from < 0 || from >= end) throw new AppError('That part isn’t in the copy.', { code: 'bad-range', status: 416 });
  // Set aside before any of it goes, so two at once can't both have the last of it.
  if (held.sent + (end - from) > held.mostSent) { shut(share); share.state = 'spent'; void ask(share); refuse(); }
  held.sent += end - from;
  const stream = createReadStream(copyFile(id), { start: from, end: end - 1 });
  share.open.add(stream);
  // What was set aside and never read is given back.
  stream.once('close', () => { share.open.delete(stream); held.sent -= end - from - stream.bytesRead; if (shares.has(id)) void save(share).catch(() => undefined); });
  stream.on('error', () => undefined);
  const is = await now(id);
  if (!is || is.size !== held.file?.size || is.modified !== held.file.modified) { shut(share); share.state = 'changed'; void ask(share); refuse(); }
  return stream;
}

/** For tests: as if the Bridge had just started. */
export function forgetKept(): void { for (const share of shares.values()) { if (share.next) clearTimeout(share.next); shut(share); } shares.clear(); loaded = null; sender = null; hosting = false; }
