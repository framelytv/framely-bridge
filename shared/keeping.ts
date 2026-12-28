/**
 * "Keep this review available from this computer": what the page, Framely Bridge and the review's own address say to
 * one another. The page hands Bridge one finished copy of one version, and a key that is good for that alone. Bridge
 * asks the review's address, outwards, whether it may still offer it, and offers it only for as long as the last yes lasts.
 */

import type { Route } from './meeting.js';

export const KEEP_LIMITS = {
  /** The largest copy one computer keeps for a review. */
  bytes: 20 * 1024 ** 3,
  /** Copies one computer keeps at a time. */
  copies: 20,
  /** People one copy goes to at the same moment. */
  atOnce: 2,
  /** How long a yes lasts. Taken back, it is over within this, however the network is. */
  leaseSeconds: 150,
  /** How long until it is asked for again: while nobody is there, once somebody who may have it is, and while somebody is being joined. */
  restSeconds: 30,
  nearSeconds: 2,
  meetingSeconds: 0.5,
  /** Somebody can be joined to a computer that has been heard from this lately. */
  seenSeconds: 75,
  /** How many times over a copy may be sent, unless less is asked for. */
  times: 20,
} as const;

/** A copy's print is SHA-256 over the SHA-256 of each of these many bytes, as a page takes it, so it can be taken a piece at a time. */
export const PRINT_BYTES = 4 * 1024 * 1024;

export type KeepState = 'on' | 'paused' | 'ended';
export const KEEP_ID = /^k_[A-Za-z0-9_-]{16,40}$/;
export const KEEP_KEY = /^[A-Za-z0-9_-]{43}$/;

/** What Bridge is asked to keep. */
export interface KeepOrder {
  id: string;
  key: string;
  /** The review's own address: the only one Bridge ever asks about it. */
  home: string;
  title: string;
  mime: string;
  bytes: number;
  /** Its print (PRINT_BYTES says how one is taken). */
  sha256: string;
  until: string;
  people: string[];
  /** Bytes it may send in all before it stops. */
  mostSent: number;
  /** Whether it goes on by itself after Bridge or the computer starts again. */
  again: boolean;
}

/** What the review's address answers when it is asked. */
export interface KeepAnswer {
  state: KeepState;
  until: string;
  /** How long this answer is good for. */
  seconds: number;
  people: string[];
  sha256: string;
  bytes: number;
  /** Seconds until it should ask again. */
  next: number;
  /** Those to be sent it now: each has asked, may have it, and is there. One that isn't in here any more is over. */
  joins: KeepJoin[];
}
/** What a computer says as it asks. */
export interface KeepSaid {
  state: KeepState;
  sent: number;
  /** The last note it has had. */
  heard: number;
  /** What it has to say to those it is joining. */
  tell: Array<{ join: string; body: string }>;
  /** Those it is done with, and how they were joined. */
  over: Array<{ join: string; went: 'direct' | 'relay' | 'never' | null }>;
  /** Those it needs to know how to look for. */
  ways: string[];
}
export interface KeepJoin {
  id: string;
  route: Route;
  notes: Array<{ id: number; body: string }>;
  /** Only when it was asked for: what helps the two find each other, and for how long that is good. */
  ways?: KeepWays;
}
export interface KeepWays { servers: Array<{ urls: string[]; username?: string; credential?: string }>; seconds: number | null }
export const KEEP_NOTES = { atOnce: 20, bytes: 20_000 } as const;

/** `waiting`: the copy isn't all here. `asking`: nothing is offered until the review's address has said yes. */
export type KeptState = 'waiting' | 'asking' | 'on' | 'paused' | 'changed' | 'spent' | 'off';
export const KEPT_WORDS: Record<KeptState, string> = {
  waiting: 'The copy isn’t all here yet',
  asking: 'Waiting for an answer from the review',
  on: 'Available while this computer is awake and online',
  paused: 'Paused',
  off: 'Not available: Review Hosting is off',
  changed: 'Stopped: the copy on this computer isn’t the one you shared any more',
  spent: 'Stopped: it has been sent as many times as you allowed',
};
/** What is said of one: never its key, and never where it is on the computer. */
export interface KeptView { id: string; title: string; bytes: number; people: string[]; until: string; state: KeptState; words: string; sent: number; mostSent: number; again: boolean; /** Going to somebody now. */ going: number }
/** Everything the Review Hosting page shows, in the tray and in the settings of the web app. */
export interface Hosting { on: boolean; reviews: KeptView[]; /** Bytes of disk the copies take, and how much is left. */ used: number; free: number | null }
