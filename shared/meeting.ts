/**
 * What two ends say to one another when a copy goes straight from one to the other, whichever they are: two browsers,
 * or a browser and Framely Bridge. The same words and the same sizes on both sides, or they wouldn't understand each other.
 */

/** Straight, straight with a relay to fall back on, or through a relay and nothing else. */
export type Route = 'direct' | 'relay' | 'relay-only';

/** A copy goes in pieces of this many bytes, no faster than the line takes them: more is put on it when less than `low` waits, until `high` does. */
export const HAND = { piece: 16 * 1024, low: 256 * 1024, high: 1024 * 1024 } as const;
export type HandEnd = 'interrupted' | 'unsupported' | 'corrupt' | 'no-room' | 'cancelled';
/** Said beside the pieces, as text. `whole` comes only after the other end has checked that it has all of it. */
export type HandWord = { kind: 'file'; bytes: number; mime: string } | { kind: 'ready' } | { kind: 'end' } | { kind: 'whole' } | { kind: 'no'; why: HandEnd };

const candidateLine = (line: string): string | null => (/ typ relay(?: |$)/.test(line) ? line.replace(/ raddr \S+ rport \d+/, ' raddr 0.0.0.0 rport 0') : null);
const cleanSdp = (sdp: string): string => sdp.split(/\r\n|\n/).flatMap((line) => {
  if (line.startsWith('a=candidate:')) { const kept = candidateLine(line); return kept === null ? [] : [kept]; }
  if (line.startsWith('c=')) return ['c=IN IP4 0.0.0.0'];
  if (line.startsWith('a=rtcp:')) return ['a=rtcp:9 IN IP4 0.0.0.0'];
  return [line];
}).join('\r\n');

/**
 * What one end says to be found by the other, with every address of its own taken out and only the relay's left. A
 * browser told to use a relay only finds nothing else; this is so that a mistake there gives nothing away either. Used
 * by the page before it speaks, and again by the server before it passes anything on. Null for what isn't such a note.
 */
export function onlyRelayed(body: string): string | null {
  let said: unknown;
  try { said = JSON.parse(body); } catch { return null; }
  if (!said || typeof said !== 'object' || Array.isArray(said)) return null;
  const { description, candidates, candidate } = said as { description?: { type?: unknown; sdp?: unknown } | null; candidates?: unknown; candidate?: unknown };
  const one = (value: unknown): Record<string, unknown> | null => {
    const text = (value as { candidate?: unknown } | null)?.candidate;
    if (typeof text !== 'string') return null;
    // The empty one says there are no more.
    const kept = text === '' ? '' : candidateLine(text);
    return kept === null ? null : { ...(value as Record<string, unknown>), candidate: kept };
  };
  if (description) return typeof description.sdp === 'string' && (description.type === 'offer' || description.type === 'answer') ? JSON.stringify({ description: { type: description.type, sdp: cleanSdp(description.sdp) } }) : null;
  if (Array.isArray(candidates)) return JSON.stringify({ candidates: candidates.flatMap((value) => one(value) ?? []) });
  if (candidate) { const kept = one(candidate); return JSON.stringify(kept ? { candidate: kept } : {}); }
  return null;
}

/** How long after a name and password for a relay came the next is asked for: a minute before they run out, or later where they are short. */
export const renewIn = (seconds: number): number => Math.max(seconds * 0.6, seconds - 60);
/** One try to be joined is given this long. */
export const MEET_MS = 15_000;
