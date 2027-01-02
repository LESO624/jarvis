// Continuous Screen Vision capture adapter (Stage B).
// Reuses the existing `hands-win` helper (`capture <tmp> <target> [max]`, `windows`)
// for active display (`screen`), foreground window (`front`), or explicitly selected
// window (`window:<id>` / `app:<name>`).
//
// Honest storage note: the current `hands-win` Rust CLI writes its JPEG output to a
// file path rather than stdout. This adapter uses a random ephemeral temp file inside
// `os.tmpdir()` and deletes it unconditionally in `finally` on success, error, timeout,
// and abort — zero persistent screenshots, zero recordings, zero frame archives.
// When `captureFn` is injected (tests or a future in-memory `hands-win` pipe mode),
// capture stays 100% in memory with zero temp-file I/O.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SCREEN_FPS = 0.5;
export const MIN_SCREEN_FPS = 0.1;
export const MAX_SCREEN_FPS = 2;
export const DEFAULT_ADAPTIVE_MIN_FPS = 0.25;
export const DEFAULT_SCREEN_MAX_DIM = 960; // 960x540 on 16:9 displays
export const MIN_SCREEN_MAX_DIM = 320;
export const MAX_SCREEN_MAX_DIM = 960;
export const DEFAULT_SCREEN_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CAPTURE_TIMEOUT_MS = 5_000;
export const DEFAULT_SCREEN_STOP_TIMEOUT_MS = 2_000;
export const DEFAULT_IDLE_DUPLICATES_TO_BACKOFF = 3;

const hashFrame = (data) => createHash('sha256').update(data).digest('hex');

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const clampInt = (value, min, max, fallback) => Math.round(clamp(value, min, max, fallback));

/** Validate and normalize a screen/window target for `hands-win`. */
export function resolveScreenTarget(target = 'screen') {
  if (target == null || target === '' || target === 'screen' || target === 'display') {
    return { ok: true, spec: 'screen', kind: 'display', label: 'primary display' };
  }
  if (target === 'front' || target === 'active') {
    return { ok: true, spec: 'front', kind: 'window', label: 'active window' };
  }
  if (typeof target === 'string') {
    const trimmed = target.trim();
    if (/^window:\d+$/.test(trimmed)) {
      return { ok: true, spec: trimmed, kind: 'window', label: trimmed };
    }
    if (trimmed.startsWith('app:')) {
      const app = trimmed.slice(4).trim();
      if (!app || app.length > 128 || app.startsWith('-') || /[\r\n\0]/.test(app)) {
        return { ok: false, reason: 'Invalid app target name.' };
      }
      return { ok: true, spec: `app:${app}`, kind: 'window', label: app };
    }
    return { ok: false, reason: `Invalid screen target "${trimmed}". Use "screen", "front", "window:<id>", or "app:<name>".` };
  }
  if (typeof target === 'object' && !Array.isArray(target)) {
    if (target.windowId != null) {
      const id = Number(target.windowId);
      if (!Number.isInteger(id) || id <= 0) {
        return { ok: false, reason: 'windowId must be a positive integer.' };
      }
      return { ok: true, spec: `window:${id}`, kind: 'window', label: `window:${id}` };
    }
    if (typeof target.app === 'string') {
      return resolveScreenTarget(`app:${target.app}`);
    }
    if (target.mode === 'display' || target.mode === 'screen') {
      return { ok: true, spec: 'screen', kind: 'display', label: 'primary display' };
    }
    if (target.mode === 'front' || target.mode === 'active') {
      return { ok: true, spec: 'front', kind: 'window', label: 'active window' };
    }
  }
  return { ok: false, reason: 'Unsupported screen target.' };
}

/** Normalize conservative adaptive Screen Vision parameters. */
export function normalizeScreenOptions(opts = {}) {
  const fps = clamp(opts.fps, MIN_SCREEN_FPS, MAX_SCREEN_FPS, DEFAULT_SCREEN_FPS);
  const adaptiveMinFps = Math.min(fps, clamp(opts.adaptiveMinFps, MIN_SCREEN_FPS, fps, DEFAULT_ADAPTIVE_MIN_FPS));
  const maxDim = clampInt(opts.maxDim, MIN_SCREEN_MAX_DIM, MAX_SCREEN_MAX_DIM, DEFAULT_SCREEN_MAX_DIM);
  const adaptive = opts.adaptive !== false;
  return { fps, adaptiveMinFps, maxDim, adaptive };
}

/** Compute next capture interval (ms) with conservative adaptive backoff when static. */
export function computeNextDelayMs({ fps, adaptiveMinFps, adaptive, idleDuplicates }) {
  if (!adaptive || idleDuplicates < DEFAULT_IDLE_DUPLICATES_TO_BACKOFF) {
    return Math.ceil(1000 / fps);
  }
  const steps = Math.min(4, idleDuplicates - DEFAULT_IDLE_DUPLICATES_TO_BACKOFF + 1);
  const effectiveFps = Math.max(adaptiveMinFps, fps * (0.75 ** steps));
  return Math.ceil(1000 / effectiveFps);
}

/**
 * Default `hands-win` capture runner using a single ephemeral OS temp file deleted in `finally`.
 */
function createDefaultHandsRunner({ handsPath, execFileFn = execFile, fsOps = fs, tmpDir = os.tmpdir() }) {
  const runJson = (args, { signal, timeoutMs }) => new Promise((resolve, reject) => {
    if (!handsPath) return reject(Object.assign(new Error('Screen capture helper (hands-win) is not configured.'), { code: 'hands_missing' }));
    if (signal?.aborted) return reject(Object.assign(new Error('Screen capture aborted.'), { code: 'aborted' }));
    const isMjs = handsPath.endsWith('.mjs');
    const cmd = isMjs ? process.execPath : handsPath;
    const cmdArgs = isMjs ? [handsPath, ...args] : args;
    execFileFn(cmd, cmdArgs, {
      timeout: timeoutMs,
      signal,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        if (err.name === 'AbortError' || signal?.aborted) {
          return reject(Object.assign(new Error('Screen capture aborted.'), { code: 'aborted' }));
        }
        return reject(Object.assign(new Error(String(stderr || err.message || 'hands helper failed').trim().slice(0, 200)), { code: err.code || 'screen_capture_error' }));
      }
      const line = String(stdout ?? '').trim().split('\n').pop() || '{}';
      try {
        const parsed = JSON.parse(line);
        if (parsed.ok === false) {
          return reject(Object.assign(new Error(parsed.error || 'Screen capture failed.'), { code: 'screen_capture_error' }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON response from hands helper.'), { code: 'screen_capture_error' }));
      }
    });
  });

  async function capture({ spec, maxDim, signal, timeoutMs }) {
    const tmpFile = path.join(tmpDir, `nexus-screen-${randomUUID()}.jpg`);
    try {
      const res = await runJson(['capture', tmpFile, spec, String(maxDim)], { signal, timeoutMs });
      const data = await fsOps.readFile(tmpFile);
      const px = Array.isArray(res.pixels) && res.pixels.length === 2 ? res.pixels : [null, null];
      return {
        data,
        mimeType: 'image/jpeg',
        width: px[0],
        height: px[1],
        bounds: res.bounds ?? res.window?.bounds ?? null,
        window: res.window ?? null,
        ephemeralTempFile: true,
      };
    } finally {
      await fsOps.unlink(tmpFile).catch(() => {});
    }
  }

  async function listWindows({ signal, timeoutMs = 5_000 } = {}) {
    const res = await runJson(['windows'], { signal, timeoutMs });
    return Array.isArray(res.windows) ? res.windows : [];
  }

  return { capture, listWindows };
}

/**
 * Create a single-owner continuous Screen Vision adapter backed by `hands-win`
 * (or an injected in-memory `captureFn` for tests / future pipe-mode helpers).
 */
export function createScreenSource({
  handsPath = process.env.JARVIS_HANDS || '',
  captureFn = null,
  listWindowsFn = null,
  execFileFn = execFile,
  fsOps = fs,
  tmpDir = os.tmpdir(),
  captureTimeoutMs = DEFAULT_CAPTURE_TIMEOUT_MS,
  stopTimeoutMs = DEFAULT_SCREEN_STOP_TIMEOUT_MS,
  maxFrameBytes = DEFAULT_SCREEN_MAX_FRAME_BYTES,
  now = Date.now,
} = {}) {
  const defaultRunner = captureFn ? null : createDefaultHandsRunner({ handsPath, execFileFn, fsOps, tmpDir });
  const runCapture = captureFn ?? defaultRunner.capture;
  const runListWindows = listWindowsFn ?? defaultRunner?.listWindows ?? (async () => []);

  let state = 'off'; // off | starting | running | stopping | error
  let gen = 0;
  let timer = null;
  let activeConfig = null;
  let activeTarget = null;
  let activeController = null;
  let externalSignal = null;
  let externalAbortHandler = null;
  let inFlightCapture = null;
  let lastHash = null;
  let idleDuplicates = 0;
  let framesCaptured = 0;
  let framesEmitted = 0;
  let droppedDuplicate = 0;
  let droppedOversized = 0;
  let lastFrameAt = null;
  let lastError = null;
  let onFrameCb = null;
  let onErrorCb = null;
  let onStateCb = null;

  const emitState = (next) => {
    state = next;
    try { onStateCb?.(status()); } catch {}
  };

  const clearLoopTimer = () => {
    if (timer) { clearTimeout(timer); timer = null; }
  };

  const detachExternalAbort = () => {
    if (externalSignal && externalAbortHandler) {
      try { externalSignal.removeEventListener('abort', externalAbortHandler); } catch {}
    }
    externalSignal = null;
    externalAbortHandler = null;
  };

  function status() {
    return {
      source: 'screen',
      configured: true,
      state,
      running: state === 'starting' || state === 'running',
      target: activeTarget?.spec ?? null,
      targetKind: activeTarget?.kind ?? null,
      fps: activeConfig?.fps ?? DEFAULT_SCREEN_FPS,
      adaptiveMinFps: activeConfig?.adaptiveMinFps ?? DEFAULT_ADAPTIVE_MIN_FPS,
      maxDim: activeConfig?.maxDim ?? DEFAULT_SCREEN_MAX_DIM,
      idleDuplicates,
      framesCaptured,
      framesEmitted,
      droppedDuplicate,
      droppedOversized,
      lastFrameAt,
      lastError,
      untrusted: true,
      controlGranted: false,
      recording: false,
      persistentStorage: false,
      ephemeralTempFile: !captureFn,
    };
  }

  function scheduleNext(myGen) {
    if (myGen !== gen || (state !== 'starting' && state !== 'running')) return;
    clearLoopTimer();
    const delayMs = computeNextDelayMs({ ...activeConfig, idleDuplicates });
    timer = setTimeout(() => { tick(myGen); }, delayMs);
  }

  async function tick(myGen) {
    if (myGen !== gen || (state !== 'starting' && state !== 'running')) return;
    if (inFlightCapture) return; // single-flight: never overlap captures

    const ac = activeController;
    if (!ac || ac.signal.aborted) return;

    const capturePromise = (async () => {
      try {
        const shot = await runCapture({
          spec: activeTarget.spec,
          maxDim: activeConfig.maxDim,
          signal: ac.signal,
          timeoutMs: captureTimeoutMs,
        });
        if (myGen !== gen || ac.signal.aborted) return;
        const data = Buffer.isBuffer(shot?.data) ? shot.data : Buffer.from(shot?.data ?? []);
        if (!data.length) return;
        if (data.length > maxFrameBytes) {
          droppedOversized++;
          return;
        }
        framesCaptured++;
        const ts = shot.capturedAt ?? now();
        const hash = hashFrame(data);
        if (lastHash && hash === lastHash) {
          idleDuplicates++;
          droppedDuplicate++;
          return;
        }
        lastHash = hash;
        idleDuplicates = 0;
        lastFrameAt = ts;
        framesEmitted++;
        if (state === 'starting') emitState('running');
        try {
          onFrameCb?.({
            data,
            mimeType: shot.mimeType || 'image/jpeg',
            width: shot.width ?? null,
            height: shot.height ?? null,
            capturedAt: ts,
            hash,
            target: activeTarget.spec,
            bounds: shot.bounds ?? null,
            window: shot.window ?? null,
            untrusted: true,
          });
        } catch {}
      } catch (err) {
        if (myGen !== gen || ac.signal.aborted || err?.code === 'aborted') return;
        lastError = {
          code: err?.code || 'screen_capture_error',
          message: String(err?.message ?? err).slice(0, 200),
        };
        try { onErrorCb?.(lastError); } catch {}
        stop(lastError.code, true).catch(() => {});
      }
    })();

    inFlightCapture = capturePromise;
    try {
      await capturePromise;
    } finally {
      if (inFlightCapture === capturePromise) inFlightCapture = null;
      if (myGen === gen && (state === 'starting' || state === 'running')) {
        scheduleNext(myGen);
      }
    }
  }

  /** List visible windows for explicit targeting (read-only, no capture). */
  async function listWindows({ signal, timeoutMs = 5_000 } = {}) {
    try {
      const windows = await runListWindows({ signal, timeoutMs });
      return { ok: true, windows };
    } catch (err) {
      return {
        ok: false,
        windows: [],
        error: {
          code: err?.code || 'screen_list_error',
          message: String(err?.message ?? err).slice(0, 200),
        },
      };
    }
  }

  /** Explicitly start continuous Screen Vision capture. */
  async function start(opts = {}) {
    if (state === 'starting' || state === 'running' || inFlightCapture) {
      return { ok: true, alreadyRunning: true, status: status() };
    }
    if (opts.signal?.aborted) {
      return { ok: false, error: { code: 'aborted', message: 'Screen start aborted before launch.' }, status: status() };
    }

    const target = resolveScreenTarget(opts.target);
    if (!target.ok) {
      lastError = { code: 'invalid_target', message: target.reason };
      emitState('error');
      return { ok: false, error: lastError, status: status() };
    }
    if (!captureFn && !handsPath) {
      lastError = { code: 'hands_missing', message: 'Screen capture helper (hands-win) is not configured.' };
      emitState('error');
      return { ok: false, error: lastError, status: status() };
    }

    const myGen = ++gen;
    const ac = new AbortController();
    activeController = ac;
    activeConfig = normalizeScreenOptions(opts);
    activeTarget = target;
    lastHash = null;
    idleDuplicates = 0;
    framesCaptured = 0;
    framesEmitted = 0;
    droppedDuplicate = 0;
    droppedOversized = 0;
    lastFrameAt = null;
    lastError = null;
    onFrameCb = opts.onFrame ?? null;
    onErrorCb = opts.onError ?? null;
    onStateCb = opts.onState ?? null;

    if (opts.signal) {
      externalSignal = opts.signal;
      externalAbortHandler = () => { stop('aborted').catch(() => {}); };
      opts.signal.addEventListener('abort', externalAbortHandler, { once: true });
    }

    emitState('starting');
    // Kick off first capture asynchronously (single-flight) so start() returns cleanly.
    setImmediate(() => { tick(myGen); });
    return { ok: true, alreadyRunning: false, status: status() };
  }

  /** Idempotent shutdown: aborts active capture, clears timers, waits boundedly for cleanup. */
  async function stop(reason = 'manual', fromError = false) {
    const active = inFlightCapture;
    const ac = activeController;
    activeController = null;
    const dyingGen = ++gen;
    clearLoopTimer();
    detachExternalAbort();

    if (!active && !ac && state !== 'starting' && state !== 'running') {
      if (!fromError && state !== 'error') emitState('off');
      return { ok: true, reason, status: status() };
    }

    if (!fromError) emitState('stopping');
    try { ac?.abort(); } catch {}
    if (active) {
      let t;
      await Promise.race([
        active.catch(() => {}),
        new Promise((resolve) => { t = setTimeout(resolve, stopTimeoutMs); }),
      ]);
      clearTimeout(t);
    }
    if (dyingGen === gen) {
      emitState(fromError ? 'error' : 'off');
    }
    return { ok: true, reason, status: status() };
  }

  return {
    source: 'screen',
    start,
    stop,
    listWindows,
    status,
  };
}
