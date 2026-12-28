/**
 * Sending a kept copy (reviewKeeping.ts) to somebody who asked for it: this computer and their browser are joined to
 * each other over WebRTC, and the copy goes along that line, encrypted from one end to the other. It says and expects
 * the same words as a page that sends one (shared/meeting.ts).
 *
 *   who      only those the review's address names in its last answer. One it doesn't name any more is let go of at once.
 *   what     the one copy the review lists, read through `openCopy`, which asks again whether it still may go, whether the
 *            file is still the same one, and how much has been sent. Nothing they say chooses a file.
 *   where    only the servers that came with that answer are asked for ways to be found. The library would by itself
 *            ask one of Google's: that is switched off here, and there is a test that it stays off.
 *
 * WebRTC is werift, which is all JavaScript, so the program stays one file. It is loaded when somebody is first joined.
 */

import type { Readable } from 'node:stream';
import { KEEP_NOTES, type KeepJoin, type KeepWays } from '../../shared/keeping.js';
import { HAND, MEET_MS, onlyRelayed, renewIn, type HandWord } from '../../shared/meeting.js';
import type { RTCDataChannel, RTCPeerConnection } from 'werift';
import { loadBaseConfig } from '../lib/baseConfig.js';
import { openCopy, provideSender, tellReview } from './reviewKeeping.js';

interface What { id: string; mime: string; bytes: number }
type Went = 'direct' | 'relay' | 'never';
const joined = new Map<string, Map<string, Sending>>();

export function startSending(): void {
  provideSender({
    joins(share, all) {
      const now = joined.get(share.id) ?? new Map<string, Sending>();
      joined.set(share.id, now);
      for (const [id, one] of now) if (!all.some((join) => join.id === id)) { one.close(); now.delete(id); }
      for (const join of all) {
        const known = now.get(join.id);
        if (known) known.hear(join); else now.set(join.id, new Sending(share, join));
      }
    },
    end(id) { for (const one of joined.get(id)?.values() ?? []) one.close(); joined.delete(id); },
    going: (id) => [...(joined.get(id)?.values() ?? [])].filter((one) => one.sending).length,
  });
}

/** In a test nothing leaves this computer: the one address it is found at is given here. Not read by an installed Bridge. */
const testAddress = (): string | null => (loadBaseConfig().env === 'production' ? null : (process.env.FRAMELY_BRIDGE_TEST_ADDRESS ?? '').trim() || null);

class Sending {
  sending = false;
  private line: RTCPeerConnection | null = null;
  private done = false;
  private up = false;
  private heard = 0;
  private stream: Readable | null = null;
  private readonly early: KeepJoin['notes'] = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private wake: () => void = () => undefined;

  constructor(private readonly share: What, private readonly join: KeepJoin) {
    this.after(MEET_MS + 10_000, () => { if (!this.up) this.finish('never'); });
    this.hear(join);
    if (!join.ways) tellReview(share.id, { ways: [join.id] });
  }
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); if (!this.done) then(); }, ms);
    timer.unref();
    this.timers.add(timer);
  }

  hear(join: KeepJoin): void {
    if (this.done) return;
    if (join.ways) void this.found(join.ways).catch(() => this.finish('never'));
    for (const note of join.notes) {
      if (note.id <= this.heard) continue;
      this.heard = note.id;
      if (this.line?.remoteDescription || this.asked) void this.take(note.body).catch(() => undefined); else this.early.push(note);
    }
  }
  /** Our call has gone, so an answer means something. */
  private asked = false;

  /** Where to look has come: the first time everything begins, later it is the next few minutes of a relay. */
  private async found(ways: KeepWays): Promise<void> {
    if (ways.seconds !== null) this.after(renewIn(ways.seconds) * 1000, () => { if (!this.up || this.went() === 'relay') tellReview(this.share.id, { ways: [this.join.id] }); });
    const iceServers = ways.servers;
    if (this.line) {
      this.line.setConfiguration({ iceServers });
      return;
    }
    const { RTCPeerConnection: Line } = await import('werift');
    if (this.done) return;
    const at = testAddress();
    const line = this.line = new Line({
      iceServers, iceUseDefaultStunServer: false, iceTransportPolicy: this.join.route === 'relay-only' ? 'relay' : 'all', iceGatheringCompletion: 'standard',
      ...(at ? { iceInterfaceAddresses: { udp4: at } } : {}),
    });
    line.onicecandidate = ({ candidate }) => { if (candidate?.candidate) this.say({ candidates: [{ candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? '0', sdpMLineIndex: candidate.sdpMLineIndex ?? 0 }] }); };
    line.onconnectionstatechange = () => {
      if (line.connectionState === 'connected') this.up = true;
      else if (line.connectionState === 'failed' || line.connectionState === 'closed') this.finish(this.up ? null : 'never');
    };
    const channel = line.createDataChannel('copy');
    channel.onopen = () => void this.give(channel);
    await this.call();
  }
  private async call(): Promise<void> {
    const line = this.line!;
    await line.setLocalDescription(await line.createOffer());
    this.asked = true;
    this.say({ description: { type: 'offer', sdp: line.localDescription!.sdp } });
    for (const note of this.early.splice(0)) await this.take(note.body).catch(() => undefined);
  }
  private say(what: unknown): void {
    if (this.done) return;
    const text = JSON.stringify(what);
    const body = this.join.route === 'relay-only' ? onlyRelayed(text) : text;
    if (body && body.length <= KEEP_NOTES.bytes) tellReview(this.share.id, { tell: [{ join: this.join.id, body }] });
  }
  private async take(body: string): Promise<void> {
    const line = this.line;
    if (!line || this.done) return;
    const { description, candidates } = JSON.parse(body) as { description?: { type: string; sdp: string }; candidates?: Array<{ candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }> };
    if (description?.type === 'answer') await line.setRemoteDescription({ type: 'answer', sdp: description.sdp });
    else if (Array.isArray(candidates)) for (const one of candidates.slice(0, 60)) if (one.candidate) await line.addIceCandidate({ candidate: one.candidate, sdpMid: one.sdpMid ?? undefined, sdpMLineIndex: one.sdpMLineIndex ?? undefined }).catch(() => undefined);
  }
  private went(): Went | null {
    const pair = this.line?.iceTransports[0]?.getSelectedCandidatePair();
    return pair ? ([pair.local, pair.remote].some((one) => one?.type === 'relay') ? 'relay' : 'direct') : null;
  }

  private async give(channel: RTCDataChannel): Promise<void> {
    const words: HandWord[] = [];
    channel.onmessage = ({ data }) => { if (typeof data !== 'string' || data.length > 1000) return; try { words.push(JSON.parse(data) as HandWord); } catch { return; } this.wake(); };
    channel.onclose = () => this.finish(null);
    channel.bufferedAmountLowThreshold = HAND.low;
    channel.onbufferedamountlow = () => this.wake();
    const say = (word: HandWord): void => { if (channel.readyState === 'open') channel.send(JSON.stringify(word)); };
    /** Until something has happened on the line, or nothing has for a minute. */
    const something = (): Promise<void> => new Promise((resolve) => { const timer = setTimeout(() => { this.finish(null); resolve(); }, 60_000); this.wake = () => { clearTimeout(timer); resolve(); }; });
    const next = async (): Promise<HandWord | null> => {
      while (!words.length && !this.done) await something();
      return this.done ? null : words.shift()!;
    };
    try {
      say({ kind: 'file', bytes: this.share.bytes, mime: this.share.mime });
      if ((await next())?.kind !== 'ready') return this.finish(null);
      this.stream = await openCopy(this.share.id);
      if (this.done) return void this.stream.destroy();
      this.sending = true;
      let sent = 0;
      for await (const block of this.stream) {
        for (let at = 0; at < (block as Buffer).length && !this.done; at += HAND.piece) {
          while (channel.bufferedAmount > HAND.high && !this.done && !words.length) await something();
          if (this.done || words.length) break;
          const piece = (block as Buffer).subarray(at, at + HAND.piece);
          channel.send(piece);
          sent += piece.length;
        }
        if (this.done || words.length) break;
      }
      if (this.done) return;
      // Anything said before the end is that they have stopped. A stream cut short is a yes that has run out.
      if (words.length || sent !== this.share.bytes) { say({ kind: 'no', why: 'interrupted' }); return this.finish(null); }
      say({ kind: 'end' });
      await next();
    } catch {
      say({ kind: 'no', why: 'interrupted' });
    }
    // What was said last is given a moment to get there.
    this.after(500, () => this.finish(null));
  }
  private finish(how: Went | null): void {
    if (this.done) return;
    const went = how ?? this.went();
    this.close();
    joined.get(this.share.id)?.delete(this.join.id);
    tellReview(this.share.id, { over: [{ join: this.join.id, went }] });
  }
  close(): void {
    if (this.done) return;
    this.done = true;
    this.sending = false;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.stream?.destroy();
    this.wake();
    void this.line?.close().catch(() => undefined);
  }
}
