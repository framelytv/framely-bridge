/**
 * Framely Bridge: the job manager.
 *
 * One import is one job: validate the link, resolve it (yt-dlp metadata),
 * download it to a temporary workspace on this computer (yt-dlp, with
 * FFmpeg merging video and audio where the platform serves them apart),
 * and hold the file until the browser has collected it. Then the
 * workspace goes. Cancellation, failure, a browser that never collects,
 * and a restart all end in the same place: nothing left on disk.
 *
 * Jobs live in memory; the Bridge is a companion process, not a store.
 * Nothing here takes a command, a path or an argument from a request -
 * only a link that `shared/url.ts` recognises as a single video on a
 * platform the Bridge accepts.
 */

import { assistantAvailable } from './assistant.js';
import { enginesAvailable, useEngineWorkspace } from './engines.js';
import { sweepPlugins, usePluginWorkspace, vstHost } from './plugins.js';
import { whisperCommand } from './speech.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BRIDGE_FEATURES,
  BRIDGE_MAX_BYTES,
  BRIDGE_PROTOCOL,
  type BridgeCapabilities,
  type BridgeCaptionRequest,
  type BridgeCaptionStatus,
  type BridgeImportJob,
  type BridgeImportProfile,
  type BridgeJobStatus,
  type BridgePlatform,
  type BridgeProbe,
} from '../../shared/bridge.js';
import { bridgeFormatPolicy } from '../../shared/formats.js';
import { planImport, type ImportPlan } from '../../shared/importPlan.js';
import { qualityName, qualityOffers, qualityPolicy, wantsProxy, type QualityChoice } from '../../shared/importQuality.js';
import { SOURCES } from '../../shared/sources.js';
import { parseMediaUrl } from '../../shared/url.js';
import { loadBaseConfig } from '../lib/baseConfig.js';
import { AppError } from '../lib/errors.js';
import { autostartRegistered, installState, platformName } from '../bridge/install.js';
import { detectDependencies } from './deps.js';
import { mp3Encoder } from './mp3.js';
import { canKeepReviews } from './reviewKeeping.js';
import { availableEncoders, proxyTranscodeOptions, transcodeToEditable } from './transcode.js';
import { addVideo, getCaptionText } from './videos.js';
import { downloadCaptionText, downloadToFile, fetchMetadata } from './ytdlp.js';

const WORKSPACE_ROOT = path.join(os.tmpdir(), 'framely-bridge');
/** A finished job the browser has not collected is kept this long, then swept. */
const RESULT_TTL_MS = 15 * 60_000;
/** Finished, failed and cancelled jobs are forgotten after this. */
const JOB_TTL_MS = 60 * 60_000;

/**
 * How much of a source to fetch (FRAMELY_IMPORT_PROFILE). The default fetches
 * up to 1080p and prefers 30 fps where the platform has it - the editor
 * renders at 30 fps and exports 1080p at most, so a 60 fps master is bytes
 * thrown away. Never from a request: one Bridge, one policy.
 */
function importProfile(): BridgeImportProfile {
  const raw = (process.env.FRAMELY_IMPORT_PROFILE ?? '').trim().toLowerCase();
  return raw === 'fast' || raw === 'high' ? raw : 'balanced';
}

interface JobState {
  job: BridgeImportJob;
  workspace: string;
  abort: AbortController;
  file: string | null;
  /** Stage boundaries, for the measured timings the job reports. */
  clock: { start: number; resolved: number | null; merging: number | null };
  /**
   * The file a streamed (direct) job is being written to, which
   * `/bridge/jobs/:id/stream` may read as it grows. Null for every other
   * plan: FFmpeg's output is never read before it is finished.
   */
  streamPath: string | null;
  /** What the browser asked for (all optional: an older page sends only the link). */
  request: { quality: QualityChoice | null; captions: BridgeCaptionRequest[]; proxy: boolean };
  /** Caption texts fetched alongside the media, by `kind:lang`. */
  captionTexts: Map<string, Promise<{ text: string; format: string } | null>>;
  /** The editing copy's file, once made. */
  proxyFile: string | null;
  /** The browser has the original. */
  collected: boolean;
  /**
   * yt-dlp counts bytes per file, and a merged download is two files: when
   * the audio starts its counter restarts at zero. Carrying the finished
   * files' bytes keeps one honest, rising figure for the whole download
   * instead of a bar that reaches the end twice.
   */
  transferred: { done: number; current: number };
}

const jobs = new Map<string, JobState>();
let sweeper: ReturnType<typeof setInterval> | null = null;

/** The platforms this Bridge accepts: the product's link sources, all of them today. */
function platforms(): Record<BridgePlatform, boolean> {
  const map = {} as Record<BridgePlatform, boolean>;
  for (const source of SOURCES) if (source.entry === 'link') map[source.id as BridgePlatform] = true;
  return map;
}

export async function bridgeCapabilities(): Promise<BridgeCapabilities> {
  const config = loadBaseConfig();
  const report = await detectDependencies();
  const install = await installState();
  const verified = (id: 'yt-dlp' | 'ffmpeg'): boolean => install.verification?.components.find((component) => component.id === id)?.ok === true;
  const tool = (name: 'yt-dlp' | 'ffmpeg') => {
    const found = report.dependencies.find((dependency) => dependency.name === name);
    return { available: Boolean(found?.found), version: found?.version ?? null, bundled: found?.source === 'bundled' && verified(name) };
  };
  let workspace = false;
  try {
    await fs.mkdir(WORKSPACE_ROOT, { recursive: true });
    await fs.access(WORKSPACE_ROOT);
    workspace = true;
  } catch {
    workspace = false;
  }
  return {
    name: 'Framely Bridge',
    version: config.buildInfo.version,
    protocol: BRIDGE_PROTOCOL,
    profile: importProfile(),
    platforms: platforms(),
    tools: { ytDlp: tool('yt-dlp'), ffmpeg: tool('ffmpeg') },
    workspace: { available: workspace },
    maxBytes: BRIDGE_MAX_BYTES,
    features: [...BRIDGE_FEATURES, ...(uninstallWindowAvailable(install.manifest !== null) ? (['uninstall-window'] as const) : []), ...((await mp3Encoder()) ? (['mp3'] as const) : []), ...(whisperCommand() ? (['speech'] as const) : []), ...(canKeepReviews() ? (['keep-reviews'] as const) : []), ...(vstHost() ? (['plugins'] as const) : []), ...(enginesAvailable() ? (['engines'] as const) : []), ...(assistantAvailable() ? (['assistant'] as const) : [])],
    transcode: await availableEncoders().then((encoders) => ({ available: encoders.length > 0, encoders })),
    components: install.manifest?.components.map((component) => ({ id: component.id, version: component.version, licence: component.licence ?? null })),
    install: {
      packaged: install.manifest !== null,
      platform: platformName(),
      arch: process.arch,
      verified: install.verification ? install.verification.ok : null,
      autostart: install.manifest ? autostartRegistered() : null,
    },
  };
}

/** A link the Bridge will touch: one video, on a platform it accepts. */
export function acceptedLink(raw: unknown): { url: string; platform: BridgePlatform } {
  if (typeof raw !== 'string' || raw.length > 2048) throw new AppError('A link is required.', { code: 'invalid-url', status: 400 });
  const parsed = parseMediaUrl(raw.trim());
  if (parsed.kind !== 'video' || !parsed.normalized || !parsed.source || parsed.source === 'upload') {
    throw new AppError(parsed.kind === 'playlist' ? 'That is a playlist. Import its videos one link at a time.' : (parsed.reason ?? 'That link is not a supported video.'), { code: 'invalid-url', status: 400 });
  }
  if (!platforms()[parsed.source]) throw new AppError('This Bridge does not support that platform.', { code: 'unsupported-platform', status: 400 });
  return { url: parsed.normalized, platform: parsed.source };
}

function publicJob(state: JobState): BridgeImportJob {
  return { ...state.job };
}

export function getJob(id: string): BridgeImportJob | null {
  const state = jobs.get(id);
  return state ? publicJob(state) : null;
}

export function listJobs(): BridgeImportJob[] {
  return [...jobs.values()].map(publicJob);
}

/**
 * What a link offers, before anything is downloaded: one yt-dlp metadata
 * call. The qualities are the platform's real ones (qualityOffers), each
 * with its approximate size and how much work the Bridge will do.
 */
export async function probeLink(link: { url: string; platform: BridgePlatform }): Promise<BridgeProbe> {
  const { info, raw } = await fetchMetadata(link.url, link.platform);
  const canTranscode = (await availableEncoders()).length > 0;
  return {
    url: link.url,
    platform: link.platform,
    title: info.title,
    uploader: info.uploader,
    duration: info.duration,
    thumbnail: info.thumbnail,
    offers: qualityOffers(raw.formats ?? [], info.duration, { maxBytes: BRIDGE_MAX_BYTES, canTranscode }),
    captions: info.captions,
    maxBytes: BRIDGE_MAX_BYTES,
    canTranscode,
  };
}

/** One caption track of a supported link, on its own (a project reopened after the import). */
export async function linkCaptions(link: { url: string }, kind: 'manual' | 'auto', lang: string): Promise<{ text: string; format: string }> {
  const dir = path.join(WORKSPACE_ROOT, `captions-${randomUUID()}`);
  try {
    return await downloadCaptionText({ url: link.url, lang, kind, destDir: dir });
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface ImportRequest {
  quality: QualityChoice | null;
  captions: BridgeCaptionRequest[];
  proxy: boolean;
}

/** Starts an import; the job is returned at once and runs on its own. */
export function startImport(link: { url: string; platform: BridgePlatform }, request: ImportRequest = { quality: null, captions: [], proxy: false }): BridgeImportJob {
  const id = randomUUID();
  const state: JobState = {
    job: { id, status: 'queued', sourceUrl: link.url, platform: link.platform, createdAt: Date.now(), requested: { quality: request.quality, captions: request.captions, proxy: request.proxy } },
    workspace: path.join(WORKSPACE_ROOT, id),
    abort: new AbortController(),
    file: null,
    clock: { start: Date.now(), resolved: null, merging: null },
    streamPath: null,
    transferred: { done: 0, current: 0 },
    request,
    captionTexts: new Map(),
    proxyFile: null,
    collected: false,
  };
  jobs.set(id, state);
  ensureSweeper();
  void run(state);
  return publicJob(state);
}

function set(state: JobState, status: BridgeJobStatus, patch: Partial<BridgeImportJob> = {}): void {
  state.job = { ...state.job, ...patch, status };
}

async function run(state: JobState): Promise<void> {
  const { job, abort } = state;
  try {
    set(state, 'resolving');
    // One yt-dlp call: the metadata, and which formats the chosen quality (or the Bridge's profile) picks.
    const policy = state.request.quality ? qualityPolicy(state.request.quality) : bridgeFormatPolicy(importProfile());
    const { info, selected } = await addVideo(job.sourceUrl, true, policy);
    if (abort.signal.aborted) throw new Cancelled();
    state.clock.resolved = Date.now();
    const plan = planImport(selected ?? [], (await availableEncoders()).length > 0);
    // Captions are fetched while the media downloads, not after it.
    startCaptions(state, info.url, info.captions);
    const asked = state.request.quality;
    const note = asked && asked !== 'best' && plan.height && plan.height < asked.height ? `This video's highest version here is ${qualityName(Math.min(plan.height, plan.width ?? plan.height))} (${plan.height}p).` : undefined;
    if (note) set(state, 'resolving', { note });
    await fs.mkdir(state.workspace, { recursive: true });
    // A direct source is written to one known file, append-only, which the page may read as it grows.
    state.streamPath = plan.delivery === 'stream' ? path.join(state.workspace, `source.${plan.container}`) : null;
    set(state, 'downloading', { info, plan, progress: 0, totalBytes: plan.expectedBytes });

    let file = await downloadToFile({
      url: info.url,
      selector: policy.selector,
      sort: policy.sort,
      // Refused up front rather than after ten minutes of downloading.
      maxBytes: BRIDGE_MAX_BYTES,
      concurrentFragments: plan.concurrentFragments,
      noFixup: plan.delivery === 'stream',
      remuxVideo: plan.path === 'remux' ? 'mp4' : undefined,
      destDir: state.workspace,
      container: 'mp4',
      signal: abort.signal,
      onProgress: (progress) => {
        if (state.job.status !== 'downloading') return;
        const current = progress.downloadedBytes ?? 0;
        // A counter that went backwards means the previous file finished.
        if (current < state.transferred.current) state.transferred.done += state.transferred.current;
        state.transferred.current = current;
        const downloaded = state.transferred.done + current;
        const total = progress.totalBytes ? state.transferred.done + progress.totalBytes : null;
        const fraction = total ? Math.min(0.99, downloaded / total) : undefined;
        set(state, 'downloading', { progress: fraction, downloadedBytes: downloaded, totalBytes: total });
      },
      onStage: (stage) => {
        if (stage === 'merging' && state.clock.merging === null) {
          state.clock.merging = Date.now();
          set(state, 'processing', { progress: undefined });
        }
      },
    });
    if (abort.signal.aborted) throw new Cancelled();

    // Re-encode only what no browser reliably decodes, and only when this Bridge can.
    let encoder: string | undefined;
    let effectivePlan: ImportPlan = plan;
    if (plan.path === 'transcode' && plan.transcode) {
      state.clock.merging ??= Date.now();
      set(state, 'processing', { progress: 0 });
      const output = path.join(state.workspace, 'editable.mp4');
      try {
        encoder = await transcodeToEditable({
          input: file,
          output,
          video: plan.transcode.video,
          audio: plan.transcode.audio,
          height: plan.height,
          durationSec: info.duration,
          signal: abort.signal,
          onProgress: (fraction) => set(state, 'processing', { progress: fraction }),
        });
        await fs.rm(file, { force: true }).catch(() => undefined);
        file = output;
      } catch {
        if (abort.signal.aborted) throw new Cancelled();
        // The original may still play in this browser; hand it over and say so, rather than fail the import.
        await fs.rm(output, { force: true }).catch(() => undefined);
        effectivePlan = { ...plan, transcode: null, warning: `This video could not be converted here; it was imported as it is, and some browsers may not play it.` };
      }
    }

    set(state, 'preparing');
    const stat = await fs.stat(file);
    if (stat.size > BRIDGE_MAX_BYTES) throw new AppError('This video is larger than Framely can hold in a browser. Try a shorter section, or a smaller import quality.', { code: 'too-large', status: 413 });
    state.file = file;
    const safeTitle = (info.title || 'video').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 120) || 'video';
    const done = Date.now();
    const { start, resolved, merging } = state.clock;
    const proxyWanted = state.request.proxy && wantsProxy(effectivePlan.height, effectivePlan.width) && (await availableEncoders()).length > 0;
    set(state, 'complete', {
      ...(state.request.proxy ? { proxy: proxyWanted ? { status: 'pending' as const } : { status: 'skipped' as const, message: wantsProxy(effectivePlan.height, effectivePlan.width) ? 'This Bridge has no encoder for an editing copy.' : 'Not needed: this video plays smoothly as it is.' } } : {}),
      plan: effectivePlan,
      ...(encoder && encoder !== 'copy' ? { encoder } : {}),
      result: { filename: `${safeTitle}.mp4`, mimeType: 'video/mp4', bytes: stat.size },
      timings: {
        resolveMs: (resolved ?? done) - start,
        downloadMs: (merging ?? done) - (resolved ?? start),
        processMs: merging === null ? 0 : done - merging,
        bytes: state.transferred.done + state.transferred.current || stat.size,
      },
      completedAt: done,
      progress: 1,
    });
    if (proxyWanted) void makeProxy(state, file, info.duration);
  } catch (error) {
    if (error instanceof Cancelled || abort.signal.aborted) {
      set(state, 'cancelled', { completedAt: Date.now() });
    } else {
      const known = error instanceof AppError ? error : null;
      set(state, 'failed', {
        completedAt: Date.now(),
        error: { code: known?.code ?? 'import-failed', message: known?.message ?? 'The media could not be fetched.', details: safeDetails(known?.details ?? (error instanceof Error ? error.message : '')) },
      });
    }
    await removeWorkspace(state);
  }
}

class Cancelled extends Error {}

/** Technical detail fit for "View details": no paths, no cookies, a bounded length. */
function safeDetails(text: string | undefined): string | undefined {
  if (!text) return undefined;
  return text
    .replace(/[A-Za-z]:\\[^\s"']+/g, '…')
    .replace(/\/(?:tmp|home|Users|var)\/[^\s"']+/g, '…')
    .replace(/cookies?[^\s]*/gi, '…')
    .slice(0, 2000);
}

export function cancelJob(id: string): BridgeImportJob | null {
  const state = jobs.get(id);
  if (!state) return null;
  if (['complete', 'failed', 'cancelled'].includes(state.job.status)) return publicJob(state);
  state.abort.abort();
  set(state, 'cancelled', { completedAt: Date.now() });
  void removeWorkspace(state);
  return publicJob(state);
}

/** The produced file's path, for streaming to the browser; null until complete. */
export function resultFile(id: string): { path: string; filename: string; mimeType: string; bytes: number } | null {
  const state = jobs.get(id);
  if (!state || state.job.status !== 'complete' || !state.file || !state.job.result) return null;
  return { path: state.file, ...state.job.result };
}

/**
 * What `/bridge/jobs/:id/stream` may read: the one file a direct job is
 * writing, while the job is running or once it is complete - and nothing
 * for any other plan, any other job, or any job that has ended otherwise.
 * The path comes from the job, never from the request.
 */
export function streamSource(id: string): { path: string; job: () => BridgeImportJob | null; finalFile: () => string | null } | null {
  const state = jobs.get(id);
  if (!state || !state.streamPath || state.job.plan?.delivery !== 'stream') return null;
  if (!['downloading', 'processing', 'preparing', 'complete'].includes(state.job.status)) return null;
  return { path: state.streamPath, job: () => (jobs.has(id) ? publicJob(state) : null), finalFile: () => state.file };
}

/**
 * Called once the browser has the file. The workspace goes - unless an
 * editing copy is still being made from that file, in which case only
 * what is no longer needed goes once the copy is done (or collected).
 */
export async function resultCollected(id: string): Promise<void> {
  const state = jobs.get(id);
  if (!state) return;
  state.collected = true;
  const proxy = state.job.proxy?.status;
  if (proxy === 'pending' || proxy === 'working' || proxy === 'ready') return;
  await removeWorkspace(state);
}

/** Called once the browser has the editing copy: nothing of the job is needed any more. */
export async function proxyCollected(id: string): Promise<void> {
  const state = jobs.get(id);
  if (!state) return;
  state.proxyFile = null;
  await removeWorkspace(state);
}

/** The editing copy, once made. */
export function proxyResult(id: string): { path: string; bytes: number } | null {
  const state = jobs.get(id);
  if (!state || !state.proxyFile || state.job.proxy?.status !== 'ready') return null;
  return { path: state.proxyFile, bytes: state.job.proxy.bytes ?? 0 };
}

/**
 * A caption track of an import: the text fetched alongside the media when
 * it was asked for, otherwise fetched now. Returns the text and its format
 * (the browser reads WebVTT, SRT, TTML and json3).
 */
export async function jobCaptions(id: string, kind: 'manual' | 'auto', lang: string): Promise<{ text: string; format: string }> {
  const state = jobs.get(id);
  if (!state?.job.info) throw new AppError('No such import.', { code: 'not-found', status: 404 });
  const fetched = state.captionTexts.get(`${kind}:${lang}`);
  if (fetched) {
    const result = await fetched;
    if (result) return result;
  }
  return getCaptionText(state.job.info.id, kind, lang);
}

/** Starts fetching the asked-for caption tracks the video actually has, in parallel with the media. */
function startCaptions(state: JobState, url: string, available: ReadonlyArray<{ lang: string; kind: 'manual' | 'auto'; name: string }>): void {
  const statuses: BridgeCaptionStatus[] = [];
  for (const wanted of state.request.captions) {
    const track = available.find((candidate) => candidate.lang === wanted.lang && candidate.kind === wanted.kind);
    if (!track) {
      statuses.push({ ...wanted, name: wanted.lang, status: 'skipped', message: 'This video has no such caption track.' });
      continue;
    }
    const status: BridgeCaptionStatus = { ...wanted, name: track.name, status: 'working' };
    statuses.push(status);
    const dir = path.join(state.workspace, `captions-${wanted.kind}-${wanted.lang}`);
    const work = downloadCaptionText({ url, lang: wanted.lang, kind: wanted.kind, destDir: dir, signal: state.abort.signal })
      .then((result) => {
        updateCaption(state, wanted, { status: 'ready', format: result.format });
        return result;
      })
      .catch((error: unknown) => {
        updateCaption(state, wanted, { status: 'failed', message: error instanceof AppError ? error.message : 'The captions could not be fetched.' });
        return null;
      })
      .finally(() => void fs.rm(dir, { recursive: true, force: true }).catch(() => undefined));
    state.captionTexts.set(`${wanted.kind}:${wanted.lang}`, work);
  }
  if (statuses.length > 0) state.job = { ...state.job, captions: statuses };
}

function updateCaption(state: JobState, which: BridgeCaptionRequest, patch: Partial<BridgeCaptionStatus>): void {
  state.job = { ...state.job, captions: (state.job.captions ?? []).map((entry) => (entry.lang === which.lang && entry.kind === which.kind ? { ...entry, ...patch } : entry)) };
}

/** Proxy height: light enough for any laptop to scrub smoothly, sharp enough to judge framing. */
const PROXY_HEIGHT = 720;

/**
 * The editing copy, made after the original is complete so the import
 * itself never waits for it. The browser collects it when it is ready; the
 * preview uses it (picture and sound), the export keeps using the original.
 */
async function makeProxy(state: JobState, source: string, duration: number | null): Promise<void> {
  const output = path.join(state.workspace, 'proxy.mp4');
  state.job = { ...state.job, proxy: { status: 'working', progress: 0 } };
  try {
    await transcodeToEditable({
      ...proxyTranscodeOptions(source, output, duration, PROXY_HEIGHT),
      signal: state.abort.signal,
      onProgress: (fraction) => {
        state.job = { ...state.job, proxy: { status: 'working', progress: fraction } };
      },
    });
    const stat = await fs.stat(output);
    state.proxyFile = output;
    state.job = { ...state.job, proxy: { status: 'ready', progress: 1, bytes: stat.size, height: PROXY_HEIGHT } };
  } catch {
    await fs.rm(output, { force: true }).catch(() => undefined);
    state.job = { ...state.job, proxy: { status: 'failed', message: 'The editing copy could not be made; the original is used for editing.' } };
    // The original may have been collected already; then nothing needs the workspace any more.
    if (state.collected) await removeWorkspace(state);
  }
}

async function removeWorkspace(state: JobState): Promise<void> {
  state.file = null;
  await fs.rm(state.workspace, { recursive: true, force: true }).catch(() => undefined);
}

function ensureSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => void sweep(), 60_000);
  sweeper.unref();
}

/** Uncollected results and old jobs go; nothing large stays on disk for long. */
async function sweep(now = Date.now()): Promise<void> {
  await sweepPlugins();
  for (const [id, state] of jobs) {
    const done = state.job.completedAt ?? null;
    if (state.job.status === 'complete' && done !== null && now - done > RESULT_TTL_MS && state.file) await removeWorkspace(state);
    if (done !== null && now - done > JOB_TTL_MS) {
      await removeWorkspace(state);
      jobs.delete(id);
    }
  }
}

/** At start: whatever a previous Bridge left behind is deleted. */
export async function cleanWorkspace(): Promise<void> {
  await fs.rm(WORKSPACE_ROOT, { recursive: true, force: true }).catch(() => undefined);
  await fs.mkdir(WORKSPACE_ROOT, { recursive: true }).catch(() => undefined);
}

/**
 * For tests: a job in a given state with a given plan, writing to `file`,
 * without yt-dlp - so the stream route's guarantees (only bytes on disk,
 * abort on a shrinking or different file, abort on cancel) can be tested.
 * Returns controls to move it along.
 */
export function _testJob(file: string, plan: ImportPlan): { id: string; complete: (finalFile?: string) => Promise<void>; cancel: () => void } {
  const id = randomUUID();
  const state: JobState = {
    job: { id, status: 'downloading', sourceUrl: 'https://www.youtube.com/watch?v=test', platform: 'youtube', createdAt: Date.now(), plan },
    workspace: path.dirname(file),
    abort: new AbortController(),
    file: null,
    clock: { start: Date.now(), resolved: Date.now(), merging: null },
    transferred: { done: 0, current: 0 },
    streamPath: plan.delivery === 'stream' ? file : null,
    request: { quality: null, captions: [], proxy: false },
    captionTexts: new Map(),
    proxyFile: null,
    collected: false,
  };
  jobs.set(id, state);
  return {
    id,
    complete: async (finalFile = file) => {
      const stat = await fs.stat(finalFile);
      state.file = finalFile;
      set(state, 'complete', { result: { filename: 'test.mp4', mimeType: 'video/mp4', bytes: stat.size }, completedAt: Date.now() });
    },
    cancel: () => {
      set(state, 'cancelled', { completedAt: Date.now() });
    },
  };
}

/** For tests: the sweep, on demand. */
export const _sweep = sweep;
export const _workspaceRoot = WORKSPACE_ROOT;
usePluginWorkspace(WORKSPACE_ROOT);
useEngineWorkspace(WORKSPACE_ROOT);

/** The Windows tray program beside this executable, which has the uninstall window. */
export function trayProgram(): string | null {
  if (process.platform !== 'win32') return null;
  const tray = path.join(path.dirname(process.execPath), 'FramelyBridgeTray.exe');
  return existsSync(tray) ? tray : null;
}

function uninstallWindowAvailable(packaged: boolean): boolean {
  return packaged && trayProgram() !== null;
}
