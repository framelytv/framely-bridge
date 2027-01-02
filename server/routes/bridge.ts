/**
 * Framely Bridge: the localhost API.
 *
 *   GET  /bridge/health
 *   GET  /bridge/capabilities         what this Bridge is and can do
 *   POST /bridge/probe   { url }      what a link offers: qualities, sizes, caption tracks
 *   POST /bridge/import  { url, quality?, captions?, proxy? }   start an import job
 *   GET  /bridge/jobs/:id/proxy       the editing copy of a large import, once made
 *   POST /bridge/captions { url, lang, kind }   one caption track of a supported link
 *   GET  /bridge/jobs/:id             the job, with progress
 *   POST /bridge/jobs/:id/cancel
 *   GET  /bridge/jobs/:id/result      the produced file, once; then the workspace is cleaned
 *   GET  /bridge/jobs/:id/stream      the same file while it is still being written - direct plans only
 *   GET  /bridge/status               for local programs (the Windows tray) only: refused to any web page
 *   GET  /bridge/jobs/:id/captions    ?lang=&kind=  a caption track (WebVTT, SRT, TTML or json3; X-Caption-Format says)
 *   POST /bridge/encode/mp3           ?bitrate=  WAV in, MP3 out (audio the page mixed), when FFmpeg has an MP3 encoder
 *   GET  /bridge/speech               speech-to-text: the models and whether one is being added (feature `speech`)
 *   POST /bridge/speech/install  { model }   add a model: a download the person asked for, verified (…/cancel to stop)
 *   POST /bridge/speech/remove   { model }
 *   POST /bridge/transcribe           ?model=&lang=  16 kHz mono WAV in; a transcription job out
 *   GET  /bridge/transcribe/:id       the job; …/result its captions; POST …/cancel
 *   GET  /bridge/workspaces           workspace folders approved on this computer (ids and names only)
 *   POST /bridge/workspaces/pick { create? }   this computer's folder dialog: the person approves a folder
 *   POST /bridge/workspaces/:id/forget
 *   GET  /bridge/workspaces/:id/list ?dir=   …/stat ?path=   …/file ?path= (Range)
 *   POST /bridge/workspaces/:id/write ?path=  (body: the file)   …/remove ?path=   …/token
 *   GET  /bridge/workspaces/:id/media ?path=&t=   a file for a video element, with a token (Range)
 *   GET  /bridge/reviews              Review Hosting: whether it is on, and what is kept (feature `keep-reviews`)
 *   POST /bridge/reviews/hosting      { on }: all of it on, or off
 *   POST /bridge/reviews              keep one copy of a review available from this computer
 *   GET  /bridge/reviews/:id          how it is; POST …/copy (its bytes), …/pause, …/resume, …/again { again }, …/stop
 *   …    /bridge/plugins, /bridge/engines   VST 3 plugins and local sound engines (routes/bridgeSound.ts)
 *   (paths: relative to the folder, checked and kept inside it - server/services/bridgeWorkspaces.ts)
 *
 * Nothing general: no command, no path, no argument crosses this API.
 * Who may call it is decided by origin. The Bridge listens on the loopback
 * interface only; browsers say where a page comes from (Origin) and send
 * the product's custom header only after a preflight this router answers
 * for allowed origins alone. A page from anywhere else gets no CORS
 * answer, so its request never reaches the handlers, and a request that
 * declares a foreign origin is refused outright. Requests without an
 * Origin are not a browser's: they come from the user's own machine.
 */

import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { BRIDGE_REQUEST_HEADER, BRIDGE_ROUTES, MAX_IMPORT_CAPTIONS, MAX_MP3_INPUT_BYTES, type BridgeCaptionRequest } from '../../shared/bridge.js';
import { encodeMp3 } from '../services/mp3.js';
import { addAssistantRoutes } from './bridgeAssistant.js';
import { addSoundRoutes } from './bridgeSound.js';
import { cancelModelInstall, cancelTranscription, installModel, removeModel, speechStatus, startTranscription, transcriptionJob, transcriptionResult } from '../services/speech.js';
import { isQualityChoice } from '../../shared/importQuality.js';
import { loadBaseConfig } from '../lib/baseConfig.js';
import { AppError } from '../lib/errors.js';
import { asyncHandler, sendCaptions } from '../lib/handlers.js';
import { createMemoryRateLimiter } from '../lib/memoryRateLimit.js';
import { CAPTION_LANG_RE } from '../../shared/timeline/captionFormats.js';
import { installState, instanceId, readInstallManifest } from '../bridge/install.js';
import { approvedWorkspaces, forgetWorkspace, listFolder, mediaToken, pickWorkspace, publicWorkspace, readFile, removeFile, statFile, tokenAllows, workspaceById, writeFile } from '../services/bridgeWorkspaces.js';
import { canKeepReviews, hostingNow, keptReview, offerReview, orderOf, pauseReview, resumeReview, setAgain, setHosting, stopReview, takeCopy } from '../services/reviewKeeping.js';
import {
  acceptedLink,
  bridgeCapabilities,
  cancelJob,
  getJob,
  jobCaptions,
  linkCaptions,
  listJobs,
  probeLink,
  proxyCollected,
  proxyResult,
  resultCollected,
  resultFile,
  startImport,
  streamSource,
  type ImportRequest,
  trayProgram,
  _workspaceRoot,
} from '../services/bridge.js';

export const bridgeRouter = Router();

/** When a page from the product's own origin last spoke to this Bridge: the tray's honest "connected". */
let lastAppRequestAt: number | null = null;

/** A person pastes a few links a minute; a page in a loop does not get to. */
const importLimiter = createMemoryRateLimiter({ name: 'bridge-import', limit: 12, windowMs: 60_000, keyBy: () => 'bridge' });
/** Probing is cheaper and happens once per pasted link, caption fetches a few per project. */
const probeLimiter = createMemoryRateLimiter({ name: 'bridge-probe', limit: 30, windowMs: 60_000, keyBy: () => 'bridge' });
/** An MP3 per export, or per file of a batch. */
const encodeLimiter = createMemoryRateLimiter({ name: 'bridge-encode', limit: 30, windowMs: 60_000, keyBy: () => 'bridge' });

const LANG_RE = CAPTION_LANG_RE;
/** Speech-to-text: a status poll every second or two while working, and a handful of transcriptions. */
const speechLimiter = createMemoryRateLimiter({ name: 'bridge-speech', limit: 240, windowMs: 60_000, keyBy: () => 'bridge' });
/** Caption tracks fetched on demand from a link; separate from probing, so picking several tracks does not use up imports. */
const captionLimiter = createMemoryRateLimiter({ name: 'bridge-captions', limit: 60, windowMs: 60_000, keyBy: () => 'bridge' });
/** Workspace folders: a save writes a few files, playback reads in ranges - generous, but a loop is stopped. */
const workspaceLimiter = createMemoryRateLimiter({ name: 'bridge-workspaces', limit: 3000, windowMs: 60_000, keyBy: () => 'bridge' });
/** The folder dialog: a person picks a folder now and then. */
const pickLimiter = createMemoryRateLimiter({ name: 'bridge-workspace-pick', limit: 6, windowMs: 60_000, keyBy: () => 'bridge' });
/** A video element's request for a workspace file, with the token it was given: it cannot send the product's header. */
const MEDIA_PATH = /^\/bridge\/workspaces\/bw_[0-9a-f]{32}\/media$/;

/** The optional parts of an import request, checked field by field; anything else is refused, not ignored. */
export function importRequestOf(body: Record<string, unknown>): ImportRequest {
  const quality = body.quality === undefined || body.quality === null ? null : body.quality;
  if (quality !== null && !isQualityChoice(quality)) throw new AppError('That import quality is not one this Bridge knows.', { code: 'invalid-request', status: 400 });
  const rawCaptions = body.captions === undefined ? [] : body.captions;
  if (!Array.isArray(rawCaptions) || rawCaptions.length > MAX_IMPORT_CAPTIONS) throw new AppError(`Choose at most ${MAX_IMPORT_CAPTIONS} caption tracks.`, { code: 'invalid-request', status: 400 });
  const captions: BridgeCaptionRequest[] = [];
  for (const entry of rawCaptions) {
    const lang = (entry as { lang?: unknown } | null)?.lang;
    const kind = (entry as { kind?: unknown } | null)?.kind;
    if (typeof lang !== 'string' || !LANG_RE.test(lang) || (kind !== 'manual' && kind !== 'auto')) throw new AppError('A caption track needs a language and a kind.', { code: 'invalid-request', status: 400 });
    if (!captions.some((existing) => existing.lang === lang && existing.kind === kind)) captions.push({ lang, kind });
  }
  if (body.proxy !== undefined && typeof body.proxy !== 'boolean') throw new AppError('`proxy` is true or false.', { code: 'invalid-request', status: 400 });
  return { quality, captions, proxy: body.proxy === true };
}

function originGate(req: Request, res: Response, next: NextFunction): void {
  const config = loadBaseConfig();
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!config.bridgeOrigins.includes(origin)) {
      // No CORS headers: the browser will not show this page the reply. A plain refusal underneath.
      res.status(403).json({ error: { message: 'This Bridge does not answer that website.', code: 'origin-not-allowed' } });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method !== 'OPTIONS') lastAppRequestAt = Date.now();
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', `Content-Type, Range, ${BRIDGE_REQUEST_HEADER}`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Disposition, X-Caption-Format, Content-Range, Accept-Ranges, X-File-Modified');
    res.setHeader('Access-Control-Max-Age', '600');
    // Chrome asks a public page's leave to reach a local address; this says the Bridge expects it.
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Allow-Local-Network', 'true');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  // The product's own header, on every request from a page - but a video element playing a workspace file cannot send
  // it: that one request carries a token instead, checked by its handler (and good for one workspace only).
  const mediaRequest = req.method === 'GET' && MEDIA_PATH.test(`${req.baseUrl}${req.path}`) && typeof req.query.t === 'string';
  if (origin !== undefined && !mediaRequest && req.headers[BRIDGE_REQUEST_HEADER.toLowerCase()] === undefined) {
    res.status(403).json({ error: { message: 'Not a Framely request.', code: 'not-framely' } });
    return;
  }
  next();
}

bridgeRouter.use('/bridge', originGate);
addSoundRoutes(bridgeRouter);
addAssistantRoutes(bridgeRouter);

bridgeRouter.get('/bridge/health', (_req, res) => {
  const config = loadBaseConfig();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok', bridge: true, version: config.buildInfo.version });
});

/**
 * The Bridge's live state, for the Windows tray and nothing else. A browser
 * always names the page that is asking (Origin) on a request like this, so
 * any request that carries one is refused: the web app has
 * /bridge/capabilities, and no page gets the process id or when the Bridge
 * was last used. Everything here is a fact about the running process or the
 * installed components, and which program this is (a fingerprint of its
 * executable, so the tray and a second copy of the Bridge can tell *this*
 * installation from another Bridge on the same port) - no paths, no
 * settings, no environment, never a cookie or a proxy.
 */
bridgeRouter.get(
  '/bridge/status',
  asyncHandler(async (req, res) => {
    if (req.headers.origin !== undefined) throw new AppError('Not for web pages.', { code: 'local-only', status: 403 });
    const config = loadBaseConfig();
    const capabilities = await bridgeCapabilities();
    const { manifest } = await installState();
    const active = listJobs().filter((job) => !['complete', 'failed', 'cancelled'].includes(job.status)).length;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      name: 'Framely Bridge',
      version: config.buildInfo.version,
      build: config.buildInfo.build,
      pid: process.pid,
      // Which program this is (a hash of its path, not the path) and whether it is an installed build.
      instance: instanceId(),
      development: manifest === null,
      uptimeSec: Math.round(process.uptime()),
      startedAt: config.buildInfo.startedAt,
      // The address this request actually reached: the port in use, whatever was configured.
      host: req.socket.localAddress ?? '127.0.0.1',
      port: req.socket.localPort ?? config.port,
      lastAppRequestAt,
      activeImports: active,
      // Review Hosting, for the tray: whether it is on and what is hosted. Never a key, never a path.
      hosting: canKeepReviews() ? await hostingNow() : null,
      profile: capabilities.profile ?? null,
      tools: { ytDlp: capabilities.tools.ytDlp, ffmpeg: capabilities.tools.ffmpeg },
      transcode: capabilities.transcode ?? null,
      install: capabilities.install ?? null,
      components: (manifest?.components ?? []).map((component) => ({ id: component.id, version: component.version, licence: component.licence ?? null, source: component.source ?? null })),
    });
  }),
);

/**
 * Opens the uninstall window of this installation (Windows): the native
 * Framely Bridge window that lists what will be removed and asks. Nothing
 * is removed here, no argument is taken from the request, and only the
 * Framely page (origin-checked above) may ask.
 */
bridgeRouter.post(BRIDGE_ROUTES.uninstallWindow, (_req, res) => {
  const tray = trayProgram();
  if (!tray || !readInstallManifest()) throw new AppError('This Framely Bridge has no uninstall window (it is not an installed Windows copy).', { code: 'not-available', status: 404 });
  const child = spawn(tray, ['--uninstall'], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  res.setHeader('Cache-Control', 'no-store');
  res.status(202).json({ opened: true });
});

bridgeRouter.get(
  '/bridge/capabilities',
  asyncHandler(async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await bridgeCapabilities());
  }),
);

bridgeRouter.post(
  '/bridge/import',
  importLimiter.middleware,
  asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const link = acceptedLink(body.url);
    const job = startImport(link, importRequestOf(body));
    res.setHeader('Cache-Control', 'no-store');
    res.status(202).json({ job });
  }),
);

bridgeRouter.get('/bridge/jobs/:id', (req, res) => {
  const job = getJob(String(req.params.id));
  if (!job) throw new AppError('No such import.', { code: 'not-found', status: 404 });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ job });
});

bridgeRouter.post('/bridge/jobs/:id/cancel', (req, res) => {
  const job = cancelJob(String(req.params.id));
  if (!job) throw new AppError('No such import.', { code: 'not-found', status: 404 });
  res.json({ job });
});

bridgeRouter.get(
  '/bridge/jobs/:id/captions',
  asyncHandler(async (req, res) => {
    const lang = String(req.query.lang ?? '');
    const kind = req.query.kind === 'auto' ? 'auto' : 'manual';
    if (!LANG_RE.test(lang)) throw new AppError('A caption language is required.', { code: 'invalid-request', status: 400 });
    const { text, format } = await jobCaptions(String(req.params.id), kind, lang);
    sendCaptions(res, text, format);
  }),
);


bridgeRouter.post(
  '/bridge/probe',
  probeLimiter.middleware,
  asyncHandler(async (req, res) => {
    const link = acceptedLink((req.body as { url?: unknown } | undefined)?.url);
    const probe = await probeLink(link);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ probe });
  }),
);

bridgeRouter.post(
  '/bridge/captions',
  captionLimiter.middleware,
  asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as { url?: unknown; lang?: unknown; kind?: unknown };
    const link = acceptedLink(body.url);
    if (typeof body.lang !== 'string' || !LANG_RE.test(body.lang) || (body.kind !== 'manual' && body.kind !== 'auto')) {
      throw new AppError('A caption language and kind are required.', { code: 'invalid-request', status: 400 });
    }
    const { text, format } = await linkCaptions(link, body.kind, body.lang);
    sendCaptions(res, text, format);
  }),
);

/**
 * An MP3 of audio the page mixed: the WAV body goes into FFmpeg with fixed arguments and the MP3 comes back
 * (services/mp3.ts), sent from a temporary file that is removed afterwards. The bitrate, one of four, is all that is read from the request besides the audio itself.
 */
bridgeRouter.post(
  BRIDGE_ROUTES.encodeMp3,
  encodeLimiter.middleware,
  asyncHandler(async (req, res) => {
    if (!/^audio\/(wav|wave|x-wav)\b/i.test(String(req.headers['content-type'] ?? ''))) throw new AppError('Send the audio as a WAV file.', { code: 'unsupported-type', status: 415 });
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > MAX_MP3_INPUT_BYTES) throw new AppError('That audio is too long to make into one MP3 here.', { code: 'too-large', status: 413 });
    const mp3 = await encodeMp3(req, Number(req.query.bitrate ?? 192));
    try {
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Length', String(mp3.bytes));
      res.setHeader('Cache-Control', 'no-store');
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(mp3.path);
        stream.on('error', reject);
        res.on('close', resolve);
        stream.pipe(res).on('finish', resolve);
      });
    } finally {
      await mp3.dispose();
    }
  }),
);

/* ---------- Speech-to-text (optional; services/speech.ts) ---------- */

const modelOfBody = (body: unknown): string => {
  const model = (body as { model?: unknown } | null)?.model;
  if (typeof model !== 'string' || !/^[a-z]{2,12}$/.test(model)) throw new AppError('Say which speech model.', { code: 'invalid-request', status: 400 });
  return model;
};

bridgeRouter.get(BRIDGE_ROUTES.speech, speechLimiter.middleware, asyncHandler(async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await speechStatus());
}));

bridgeRouter.post(BRIDGE_ROUTES.speechInstall, speechLimiter.middleware, asyncHandler(async (req, res) => {
  await installModel(modelOfBody(req.body));
  res.status(202).json(await speechStatus());
}));

bridgeRouter.post(BRIDGE_ROUTES.speechInstallCancel, speechLimiter.middleware, asyncHandler(async (_req, res) => {
  cancelModelInstall();
  res.json({ ok: true });
}));

bridgeRouter.post(BRIDGE_ROUTES.speechRemove, speechLimiter.middleware, asyncHandler(async (req, res) => {
  await removeModel(modelOfBody(req.body));
  res.json(await speechStatus());
}));

/** The page's WAV is read in full before the answer (a browser reads a reply only after sending); Whisper then runs as a job. */
bridgeRouter.post(BRIDGE_ROUTES.transcribe, speechLimiter.middleware, asyncHandler(async (req, res) => {
  if (!/^audio\/(wav|wave|x-wav)\b/i.test(String(req.headers['content-type'] ?? ''))) throw new AppError('Send the sound as a WAV file.', { code: 'unsupported-type', status: 415 });
  const model = String(req.query.model ?? 'base');
  const language = String(req.query.lang ?? 'auto');
  const job = await startTranscription(req, { model, language, declaredBytes: Number(req.headers['content-length'] ?? 0), workspace: _workspaceRoot });
  res.status(202).json(job);
}));

bridgeRouter.get('/bridge/transcribe/:id', speechLimiter.middleware, asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(transcriptionJob(String(req.params.id)));
}));

bridgeRouter.get('/bridge/transcribe/:id/result', speechLimiter.middleware, asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(transcriptionResult(String(req.params.id)));
}));

bridgeRouter.post('/bridge/transcribe/:id/cancel', speechLimiter.middleware, asyncHandler(async (req, res) => {
  res.json(cancelTranscription(String(req.params.id)));
}));

bridgeRouter.get(
  '/bridge/jobs/:id/proxy',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const proxy = proxyResult(id);
    if (!proxy) throw new AppError('This import has no editing copy to collect.', { code: 'no-result', status: 404 });
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', String(proxy.bytes));
    res.setHeader('Cache-Control', 'no-store');
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(proxy.path);
      stream.on('error', reject);
      res.on('close', resolve);
      stream.pipe(res).on('finish', resolve);
    });
    await proxyCollected(id);
  }),
);

/**
 * A direct job's file, read as yt-dlp writes it: the page starts receiving
 * the video while it is still downloading, and has all of it the moment the
 * download ends. Only a job whose plan delivers by stream has one (no FFmpeg
 * ever writes this file - see shared/importPlan.ts), and the path is the
 * job's, never the request's.
 *
 * It only ever sends bytes that are already on disk, and it refuses to
 * finish unless the finished file is the one it was reading, at exactly the
 * length it sent. Anything else - the file shrinking under it, the job
 * failing or being cancelled, a different final file - aborts the
 * response, and the page falls back to `/result`, which the kept file still
 * answers. The workspace is cleaned only after a verified complete stream.
 */
const STREAM_CHUNK = 1024 * 1024;
const STREAM_POLL_MS = 100;

bridgeRouter.get(
  '/bridge/jobs/:id/stream',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const source = streamSource(id);
    if (!source) throw new AppError('This import is not being streamed.', { code: 'no-stream', status: 404 });
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'no-store');
    let closed = false;
    req.on('close', () => {
      closed = true;
    });
    let position = 0;
    let handle: fs.FileHandle | null = null;
    const abort = (): void => {
      // No final chunk: the page's reader errors, and it falls back to /result.
      res.destroy();
    };
    try {
      for (;;) {
        if (closed) return;
        const job = source.job();
        if (!job || job.status === 'failed' || job.status === 'cancelled') return abort();
        handle ??= await fs.open(source.path, 'r').catch(() => null);
        if (handle) {
          const { size } = await handle.stat();
          // A file that got shorter was restarted or rewritten: what was sent is no longer it.
          if (size < position) return abort();
          if (size > position) {
            const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK, size - position));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
            if (bytesRead > 0) {
              position += bytesRead;
              if (!res.write(chunk.subarray(0, bytesRead))) await new Promise((resolve) => res.once('drain', resolve));
              continue;
            }
          }
        }
        if (job.status === 'complete') {
          const final = source.finalFile();
          const stat = final ? await fs.stat(final).catch(() => null) : null;
          if (!final || path.resolve(final) !== path.resolve(source.path) || !stat || stat.size !== position) return abort();
          res.end();
          await handle?.close();
          handle = null;
          // Collected, verified: the temporary file has done its job.
          await resultCollected(id);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, STREAM_POLL_MS));
      }
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }),
);

bridgeRouter.get(
  '/bridge/jobs/:id/result',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const result = resultFile(id);
    if (!result) throw new AppError('This import has no file to collect.', { code: 'no-result', status: 404 });
    res.setHeader('Content-Type', result.mimeType);
    res.setHeader('Content-Length', String(result.bytes));
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(result.filename)}"`);
    res.setHeader('Cache-Control', 'no-store');
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(result.path);
      stream.on('error', reject);
      res.on('close', resolve);
      stream.pipe(res).on('finish', resolve);
    });
    // Collected: the temporary file has done its job.
    await resultCollected(id);
  }),
);

/* ---------- Workspace folders (server/services/bridgeWorkspaces.ts) ---------- */

bridgeRouter.get(BRIDGE_ROUTES.workspaces, workspaceLimiter.middleware, asyncHandler(async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ workspaces: (await approvedWorkspaces()).map(publicWorkspace) });
}));

bridgeRouter.post(BRIDGE_ROUTES.workspacePick, pickLimiter.middleware, asyncHandler(async (req, res) => {
  const create = (req.body as { create?: unknown } | undefined)?.create;
  if (create !== undefined && create !== null && (typeof create !== 'string' || create.length > 120)) throw new AppError('`create` is a folder name.', { code: 'invalid-request', status: 400 });
  const workspace = await pickWorkspace({ create: typeof create === 'string' ? create : null });
  res.json({ workspace: workspace ? publicWorkspace(workspace) : null });
}));

bridgeRouter.post('/bridge/workspaces/:id/forget', workspaceLimiter.middleware, asyncHandler(async (req, res) => {
  res.json({ forgotten: await forgetWorkspace(String(req.params.id)) });
}));

bridgeRouter.get('/bridge/workspaces/:id/list', workspaceLimiter.middleware, asyncHandler(async (req, res) => {
  const workspace = await workspaceById(req.params.id);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ entries: await listFolder(workspace, typeof req.query.dir === 'string' ? req.query.dir : '') });
}));

bridgeRouter.get('/bridge/workspaces/:id/stat', workspaceLimiter.middleware, asyncHandler(async (req, res) => {
  const workspace = await workspaceById(req.params.id);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ file: await statFile(workspace, req.query.path) });
}));

async function sendWorkspaceFile(req: Request, res: Response, workspaceId: string): Promise<void> {
  const workspace = await workspaceById(workspaceId);
  const file = await readFile(workspace, req.query.path, typeof req.headers.range === 'string' ? req.headers.range : undefined);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-File-Modified', String(file.modified));
  res.setHeader('Content-Length', String(file.size === 0 ? 0 : file.end - file.start + 1));
  if (file.partial) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${file.start}-${file.end}/${file.size}`);
  }
  file.stream.on('error', () => res.destroy());
  res.on('close', () => file.stream.destroy());
  file.stream.pipe(res);
}

bridgeRouter.get('/bridge/workspaces/:id/file', workspaceLimiter.middleware, asyncHandler(async (req, res) => {
  await sendWorkspaceFile(req, res, String(req.params.id));
}));

bridgeRouter.get('/bridge/workspaces/:id/media', workspaceLimiter.middleware, asyncHandler(async (req, res) => {
  const id = String(req.params.id);
  if (!tokenAllows(req.query.t, id)) throw new AppError('That media link is not valid (any more). Open the workspace again.', { code: 'token-refused', status: 403 });
  await sendWorkspaceFile(req, res, id);
}));

bridgeRouter.post('/bridge/workspaces/:id/token', workspaceLimiter.middleware, asyncHandler(async (req, res) => {
  const workspace = await workspaceById(req.params.id);
  res.json({ token: mediaToken(workspace.id) });
}));

bridgeRouter.post('/bridge/workspaces/:id/write', workspaceLimiter.middleware, asyncHandler(async (req, res) => {
  const workspace = await workspaceById(req.params.id);
  const length = req.headers['content-length'];
  const declared = typeof length === 'string' && /^\d+$/.test(length) ? Number(length) : null;
  res.json({ file: await writeFile(workspace, req.query.path, req, declared) });
}));

bridgeRouter.post('/bridge/workspaces/:id/remove', workspaceLimiter.middleware, asyncHandler(async (req, res) => {
  const workspace = await workspaceById(req.params.id);
  await removeFile(workspace, req.query.path);
  res.json({ removed: true });
}));

/* ---------- Review Hosting: reviews kept available from this computer (services/reviewKeeping.ts) ---------- */

/** A page looks at one while its window is open; the tray, when it is used. */
const reviewLimiter = createMemoryRateLimiter({ name: 'bridge-reviews', limit: 120, windowMs: 60_000, keyBy: () => 'bridge' });
bridgeRouter.use(BRIDGE_ROUTES.reviews, reviewLimiter.middleware, (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
bridgeRouter.get(BRIDGE_ROUTES.reviews, asyncHandler(async (_req, res) => void res.json({ hosting: await hostingNow() })));
bridgeRouter.post(BRIDGE_ROUTES.hosting, asyncHandler(async (req, res) => {
  const { on } = (req.body ?? {}) as { on?: unknown };
  if (typeof on !== 'boolean') throw new AppError('Say on or off.', { code: 'invalid-request', status: 400 });
  res.json({ hosting: await setHosting(on) });
}));
bridgeRouter.post(BRIDGE_ROUTES.reviews, asyncHandler(async (req, res) => void res.status(201).json({ review: await offerReview(orderOf((req.body ?? {}) as Record<string, unknown>)) })));
bridgeRouter.get(`${BRIDGE_ROUTES.reviews}/:id`, asyncHandler(async (req, res) => void res.json({ review: await keptReview(String(req.params.id)) })));
bridgeRouter.post(`${BRIDGE_ROUTES.reviews}/:id/copy`, asyncHandler(async (req, res) => {
  if (!/^application\/octet-stream\b/i.test(String(req.headers['content-type'] ?? ''))) throw new AppError('Send the copy as it is.', { code: 'unsupported-type', status: 415 });
  res.json({ review: await takeCopy(String(req.params.id), req) });
}));
bridgeRouter.post(`${BRIDGE_ROUTES.reviews}/:id/pause`, asyncHandler(async (req, res) => void res.json({ review: await pauseReview(String(req.params.id)) })));
bridgeRouter.post(`${BRIDGE_ROUTES.reviews}/:id/resume`, asyncHandler(async (req, res) => void res.json({ review: await resumeReview(String(req.params.id)) })));
bridgeRouter.post(`${BRIDGE_ROUTES.reviews}/:id/again`, asyncHandler(async (req, res) => void res.json({ review: await setAgain(String(req.params.id), (req.body as { again?: unknown } | undefined)?.again === true) })));
bridgeRouter.post(`${BRIDGE_ROUTES.reviews}/:id/stop`, asyncHandler(async (req, res) => { await stopReview(String(req.params.id)); res.json({ stopped: true }); }));
