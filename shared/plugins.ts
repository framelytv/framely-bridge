/**
 * VST 3 plugins, through Framely Bridge: what the page and the Bridge say to each other.
 *
 * A browser can't open a plugin, so Bridge does, in a small program of its own for each piece of work
 * (native/vst-host). The page names a plugin by an id made from the plugin's own class number; it never sees or sends
 * where a plugin is. Sound goes over as a WAV and comes back as one: nothing here plays live.
 */

/** Twenty minutes at a time: 32-bit stereo at 48 kHz is 23 MB a minute. */
export const MAX_PLUGIN_SECONDS = 20 * 60;
export const PLUGIN_RATE = 48_000;
export const MAX_PLUGIN_SOUND_BYTES = MAX_PLUGIN_SECONDS * PLUGIN_RATE * 8 + 4096;
/** The longest a plugin's echo may run on after what it was given. */
export const MAX_PLUGIN_TAIL_SECONDS = 20;
/** What a plugin may keep for itself in a session. Some (with samples inside) want more; those are told so. */
export const MAX_PLUGIN_STATE_BYTES = 2 * 1024 * 1024;
export const MAX_PLUGIN_PARAMS = 512;

export const isPluginId = (value: unknown): value is string => typeof value === 'string' && /^vst3-[0-9a-f]{32}$/.test(value);
/** A kept state is known by its SHA-256. */
export const isStateId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/** `new`: found, never allowed. `allowed`: the person said yes to it. `aside`: it crashed or stopped answering, and waits for them. */
export type PluginStanding = 'new' | 'allowed' | 'aside';

export interface PluginInfo {
  id: string;
  name: string;
  vendor: string;
  version: string;
  /** Its maker's own words for it: "Reverb", "Dynamics · EQ". */
  kinds: string;
  standing: PluginStanding;
  /** Why it was set aside, in a sentence. */
  why: string | null;
}

/** `GET /bridge/plugins`. */
export interface PluginsStatus {
  /** False where plugins can't be opened (macOS, Linux and ARM computers, for now), and why. */
  available: boolean;
  reason: string | null;
  /** When the person last had this computer looked through; null: never. */
  lookedAt: number | null;
  looking: { done: number; total: number } | null;
  plugins: PluginInfo[];
  /** Instruments, and files that would not open: counted, not listed. */
  instruments: number;
  wouldNotOpen: number;
}

/** One setting of a plugin. Values run from 0 to 1, as every VST 3 setting does; the words are the plugin's own. */
export interface PluginParam {
  id: number;
  name: string;
  units: string;
  /** 0: any value. 1: a switch. More: that many steps after the first. */
  steps: number;
  usual: number;
  value: number;
  text: string;
  /** The plugin's own on and off switch: Framely has one already. */
  bypass: boolean;
  /** Its words for evenly spaced values from 0 to 1. */
  texts: string[];
}

export interface PluginDescription {
  id: string;
  name: string;
  /** Whether it has a window of its own. */
  window: boolean;
  /** Samples it holds sound back by (taken off again when it works), and how long it rings on (-1: for ever). */
  latency: number;
  tail: number;
  params: PluginParam[];
}

/** How a plugin is set: what it keeps for itself, and what was changed since. */
export interface PluginSetting {
  state: string | null;
  params: Record<string, number>;
}

/** `POST /bridge/plugins/jobs`: then its sound is sent to `/jobs/:id/sound`. */
export interface PluginJobOrder extends PluginSetting {
  plugin: string;
  /** Where in the session the sound begins, in samples, and the tempo there: some effects keep time. */
  at: number;
  bpm: number;
  tailSeconds: number;
}

export interface PluginJob {
  id: string;
  plugin: string;
  status: 'waiting' | 'working' | 'complete' | 'failed' | 'cancelled';
  progress: number;
  error: { code: string; message: string } | null;
  result: { bytes: number; frames: number; latency: number; mended: number } | null;
}

/** A plugin's own window, open on this computer. */
export interface PluginWindow {
  id: string;
  plugin: string;
  status: 'opening' | 'open' | 'closed' | 'failed';
  /** Counts up each time what the plugin holds has changed; `state` is then the newest. */
  changes: number;
  state: string | null;
  error: { code: string; message: string } | null;
}

/** A setting from a page, checked: ids are whole numbers, values from 0 to 1, no more of them than a plugin may have. */
export function readSetting(raw: unknown): PluginSetting | null {
  if (!raw || typeof raw !== 'object') return null;
  const { state, params } = raw as { state?: unknown; params?: unknown };
  if (state !== undefined && state !== null && !isStateId(state)) return null;
  if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) return null;
  const entries = Object.entries((params ?? {}) as Record<string, unknown>);
  if (entries.length > MAX_PLUGIN_PARAMS) return null;
  const clean: Record<string, number> = {};
  for (const [id, value] of entries) {
    if (!/^\d{1,10}$/.test(id) || Number(id) > 0xffffffff) return null;
    if (typeof value !== 'number' || !(value >= 0 && value <= 1)) return null;
    clean[id] = value;
  }
  return { state: (state as string | null | undefined) ?? null, params: clean };
}

/** Whether these are the first bytes of the only WAV plugins are sent: 32-bit float, stereo, 48 kHz. */
export function isPluginWav(head: Uint8Array): boolean {
  if (head.length < 44) return false;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const word = (at: number): string => String.fromCharCode(...head.subarray(at, at + 4));
  return word(0) === 'RIFF' && word(8) === 'WAVE' && word(12) === 'fmt ' && view.getUint16(20, true) === 3 && view.getUint16(22, true) === 2 && view.getUint32(24, true) === PLUGIN_RATE && view.getUint16(34, true) === 32;
}
