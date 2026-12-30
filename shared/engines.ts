/**
 * Local sound engines: programs that make music or sound effects from a few words, on the person's own computer.
 *
 * Framely Bridge runs them; the page only ever sends a brief (words, seconds, a seed) and gets a sound back. Nothing
 * here is part of an installer. An engine arrives when the person says yes to it, from the addresses pinned below and
 * nowhere else, each file checked against its size and SHA-256 before it is used; it goes again when they remove it.
 *
 * Experimental: these are other people's programs and models, off until added, and what they make varies.
 */

export type EngineId = 'ace-step' | 'stable-audio-open-small';
export type EngineMakes = 'music' | 'effects';

/** A file Bridge fetches: where from, and exactly what it must be. */
export interface EngineDownload {
  /** Its name in the engine's own folder. */
  file: string;
  url: string;
  bytes: number;
  sha256: string;
  /** A zip, opened into the engine's folder and then thrown away; or a file kept as it is. */
  kind: 'program' | 'model';
}

/** A model file the person gets for themselves (its makers ask them to sign up and agree first). */
export interface EngineOwnFile {
  file: string;
  bytes: number;
  sha256: string;
}

export interface EngineRecord {
  id: EngineId;
  makes: EngineMakes;
  name: string;
  maker: string;
  /** What it is for, in a sentence. */
  summary: string;
  seconds: { min: number; max: number; usual: number };
  /** Whether it can sing words given to it. */
  lyrics: boolean;
  sampleRate: number;
  /** What the computer needs, said before anything is fetched. */
  needs: string;
  program: { name: string; version: string; licence: string; page: string };
  model: { licence: string; page: string; note: string };
  downloads: readonly EngineDownload[];
  /** Files the person must bring: the page to get them from, and what they are called. Empty when Bridge fetches it all. */
  own: { page: string; files: readonly EngineOwnFile[] } | null;
}

const AUDIO_CPP = 'https://github.com/0xShug0/audio.cpp/releases/download/v0.9.9/';
const SA3_CPP = 'https://github.com/betweentwomidnights/sa3.cpp/releases/download/v0.2.9/';

/** The engines there are, each pinned to one version. Windows on an ordinary (x64) processor only, for now. */
export const ENGINES: readonly EngineRecord[] = [
  {
    id: 'ace-step',
    makes: 'music',
    name: 'ACE-Step 1.5',
    maker: 'ACE Studio and StepFun',
    summary: 'Makes a piece of music from a description, with singing if you write the words.',
    seconds: { min: 10, max: 240, usual: 60 },
    lyrics: true,
    sampleRate: 48_000,
    needs: 'A graphics card with 12 GB of memory or more is best. Without one it may take a very long time, or not manage.',
    program: { name: 'audio.cpp', version: '0.9.9', licence: 'Apache-2.0', page: 'https://github.com/0xShug0/audio.cpp' },
    model: { licence: 'MIT', page: 'https://huggingface.co/ACE-Step/Ace-Step1.5', note: 'Its makers allow what it makes to be used commercially. You are still responsible for what you publish.' },
    downloads: [
      { file: 'audio-cpp.zip', kind: 'program', url: `${AUDIO_CPP}audio-v0.9.9-bin-windows-x64-vulkan-portable.zip`, bytes: 59_411_087, sha256: '99e8a05111441e504b9c3df7a4f8c4a3d79abc3fd2c4ea14e50d09e11718295f' },
      // The 16-bit package: the program's own notes say the smaller 8-bit one can fail while it plans the music.
      { file: 'ace-step-1.5-turbo-bf16.gguf', kind: 'model', url: 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/0dc9c9307387635eb7731ae879671026c6994824/ACE-Step1.5-GGUF/turbo/ace-step-1.5-turbo-bf16.gguf', bytes: 10_090_406_336, sha256: '7aa8cc911bb7e47647bba619cf25afc22a42e35c568a102cd9a3b28a54b94013' },
    ],
    own: null,
  },
  {
    id: 'stable-audio-open-small',
    makes: 'effects',
    name: 'Stable Audio Open Small',
    maker: 'Stability AI and Arm',
    summary: 'Makes short sounds from a description: impacts, whooshes, rooms, weather, loops. Up to 11 seconds.',
    seconds: { min: 1, max: 11, usual: 5 },
    lyrics: false,
    sampleRate: 44_100,
    needs: 'Most computers from the last few years manage it. A graphics card makes it quicker.',
    program: { name: 'sa3.cpp', version: '0.2.9', licence: 'MIT', page: 'https://github.com/betweentwomidnights/sa3.cpp' },
    model: {
      licence: 'Stability AI Community License',
      page: 'https://huggingface.co/stabilityai/stable-audio-open-small',
      note: 'Stability AI asks you to sign in and accept its licence yourself. It is free to use while you, or your company, earn less than 1 million US dollars a year; above that you need an agreement with them.',
    },
    downloads: [
      { file: 'sa3-core.zip', kind: 'program', url: `${SA3_CPP}sa3-v0.2.9-windows-x64-core.zip`, bytes: 6_763_020, sha256: 'b2e5b06a5c5f23a880a80930573fc51ad268bdf806771ef27df3845766452ea7' },
      { file: 'sa3-vulkan.zip', kind: 'program', url: `${SA3_CPP}sa3-v0.2.9-windows-x64-vulkan.zip`, bytes: 12_421_183, sha256: 'cbf9595d67398593aeef7d0c1e4a63e472fca4a72f2ba6ce94df4cc863973f06' },
    ],
    own: {
      // The same model in the form this program reads, under the same licence: for someone who has accepted it.
      page: 'https://huggingface.co/thepatch/stable-audio-open-small-GGUF',
      files: [
        { file: 'stable-audio-open-small-dit-0.3B-v1.0-F16.gguf', bytes: 683_204_576, sha256: 'f9326325a76f65e05a45a2188b627e43333c2ce3e0c9a54f4a919008cd4cc47c' },
        { file: 'stable-audio-open-small-oobleck-v1.0-F16.gguf', bytes: 156_319_168, sha256: '5c4978ffcca3baf8c409cb39ba5e13f8ebb1b7200b780fbb6f930bcaf5e5256c' },
        { file: 't5-base-encoder-0.1B-v1.0-F16.gguf', bytes: 219_954_784, sha256: '3c648a060392c3670a0347b727814c80924e9862e407de4bf8cd60bca78d2ae3' },
      ],
    },
  },
];

export const engineRecord = (id: string): EngineRecord | null => ENGINES.find((engine) => engine.id === id) ?? null;
/** What Bridge fetches for it, in bytes. */
export const engineBytes = (engine: EngineRecord): number => engine.downloads.reduce((sum, one) => sum + one.bytes, 0);

/** What an engine is, right now, on this computer. */
export type EngineState = 'absent' | 'installing' | 'needs-files' | 'ready';

export interface EngineStatus {
  id: EngineId;
  makes: EngineMakes;
  name: string;
  state: EngineState;
  /** Always: shown beside its name wherever it is offered. */
  experimental: true;
  /** A stand-in is answering in place of the real engine (tests only): what it makes is a test tone, not the model's work. */
  standIn: boolean;
  /** What adding it fetches, and what it takes up now, in bytes. */
  downloadBytes: number;
  usedBytes: number;
  /** Where it is kept, as a person would find it (never needed by the page, shown so that they know). */
  folder: string;
  installing: { receivedBytes: number; totalBytes: number; doing: 'fetching' | 'checking' | 'opening' } | null;
  /** Why the last try to add it stopped, once. */
  problem: string | null;
}

/** `GET /bridge/engines`. */
export interface EnginesStatus {
  /** False where no engine can run (macOS, Linux and ARM computers, for now), and why. */
  available: boolean;
  reason: string | null;
  engines: EngineStatus[];
}

/** What the page asks for. Nothing else crosses: no file names, no folders, no options for the program. */
export interface EngineBrief {
  engine: EngineId;
  /** What it should sound like, in words. */
  text: string;
  seconds: number;
  /** The same seed and words give the same sound (or nearly). Left out: a new one is drawn, and told back. */
  seed?: number;
  /** Words to sing (music engines that can). Left out: instrumental. */
  lyrics?: string;
}

export const MAX_BRIEF_CHARS = 600;
export const MAX_LYRICS_CHARS = 4000;
export const MAX_ENGINE_SEED = 2 ** 31 - 1;

export type EngineJobStatus = 'making' | 'complete' | 'failed' | 'cancelled';

export interface EngineJob {
  id: string;
  engine: EngineId;
  status: EngineJobStatus;
  /** Seconds since it began. Engines don't all say how far they are, so none is guessed at. */
  runningFor: number;
  seconds: number;
  seed: number;
  error: string | null;
  standIn: boolean;
}

/** Control characters would end up in another program's arguments: they are turned into spaces (line breaks stay in lyrics). */
const plain = (text: string, lines: boolean): string => {
  const clean = lines ? text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ') : text.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return clean.trim();
};

/** A brief as Bridge will run it, or why it can't. */
export function readBrief(raw: unknown): { ok: true; brief: Required<Omit<EngineBrief, 'seed'>> & { seed: number | null } } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return no('Say what to make.');
  const body = raw as Record<string, unknown>;
  const known = new Set(['engine', 'text', 'seconds', 'seed', 'lyrics']);
  if (Object.keys(body).some((key) => !known.has(key))) return no('That is not something an engine can be asked.');
  const engine = typeof body.engine === 'string' ? engineRecord(body.engine) : null;
  if (!engine) return no('There is no such engine.');
  if (typeof body.text !== 'string') return no('Say what it should sound like.');
  const text = plain(body.text, false);
  if (!text) return no('Say what it should sound like.');
  if (text.length > MAX_BRIEF_CHARS) return no(`Keep the description under ${MAX_BRIEF_CHARS} characters.`);
  if (typeof body.seconds !== 'number' || !Number.isFinite(body.seconds)) return no('Say how long it should be.');
  const seconds = Math.round(body.seconds);
  if (seconds < engine.seconds.min || seconds > engine.seconds.max) return no(`${engine.name} makes ${engine.seconds.min} to ${engine.seconds.max} seconds at a time.`);
  let seed: number | null = null;
  if (body.seed !== undefined) {
    if (typeof body.seed !== 'number' || !Number.isInteger(body.seed) || body.seed < 0 || body.seed > MAX_ENGINE_SEED) return no('The seed must be a whole number.');
    seed = body.seed;
  }
  let lyrics = '';
  if (body.lyrics !== undefined) {
    if (typeof body.lyrics !== 'string') return no('The words to sing must be text.');
    lyrics = plain(body.lyrics, true);
    if (lyrics && !engine.lyrics) return no(`${engine.name} can't sing words.`);
    if (lyrics.length > MAX_LYRICS_CHARS) return no(`Keep the words under ${MAX_LYRICS_CHARS} characters.`);
  }
  return { ok: true, brief: { engine: engine.id, text, seconds, seed, lyrics } };
}
