// Bounded single-process FFmpeg webcam capture adapter (Stage A — Option B).
// Runs at most one FFmpeg process while explicitly enabled, streams MJPEG frames
// strictly in memory (zero recording, zero disk writes), enforces frame/buffer/stderr
// caps, abort signals, start/frame timeouts, and guaranteed shutdown.
import { spawn } from 'node:child_process';

export const DEFAULT_CAMERA_FPS = 0.5;
export const MIN_CAMERA_FPS = 0.1;
export const MAX_CAMERA_FPS = 2;
export const DEFAULT_CAMERA_WIDTH = 640;
export const DEFAULT_CAMERA_HEIGHT = 360;
export const DEFAULT_JPEG_QUALITY = 6;
export const DEFAULT_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
export const DEFAULT_START_TIMEOUT_MS = 10_000;
export const DEFAULT_FRAME_TIMEOUT_MS = 15_000;
export const DEFAULT_STOP_GRACE_MS = 1_500;
export const DEFAULT_KILL_GRACE_MS = 500;
export const WINDOWS_CAMERA_PRIVACY_URI = 'ms-settings:privacy-webcam';

const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const clampInt = (value, min, max, fallback) => Math.round(clamp(value, min, max, fallback));

/** Validate a user- or discovery-supplied camera device name against flag/control injection. */
export function validateCameraDeviceName(name) {
  if (typeof name !== 'string') return { ok: false, reason: 'Camera device name must be a string.' };
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, reason: 'Camera device name cannot be empty.' };
  if (trimmed.length > 256) return { ok: false, reason: 'Camera device name is too long.' };
  if (trimmed.startsWith('-')) return { ok: false, reason: 'Camera device name cannot start with "-".' };
  if (/[\r\n\0]/.test(trimmed)) return { ok: false, reason: 'Camera device name contains invalid control characters.' };
  return { ok: true, name: trimmed };
}

/** Normalize conservative camera capture parameters. */
export function normalizeCameraOptions(opts = {}) {
  const fps = clamp(opts.fps, MIN_CAMERA_FPS, MAX_CAMERA_FPS, DEFAULT_CAMERA_FPS);
  const width = clampInt(opts.width, 160, 1280, DEFAULT_CAMERA_WIDTH);
  const height = clampInt(opts.height, 120, 720, DEFAULT_CAMERA_HEIGHT);
  const quality = clampInt(opts.quality, 2, 31, DEFAULT_JPEG_QUALITY);
  return { fps, width, height, quality };
}

/** Parse video device names from `ffmpeg -hide_banner -list_devices true -f dshow -i dummy`. */
export function parseDshowVideoDevices(stderrText = '') {
  const devices = [];
  const text = String(stderrText ?? '');
  let inVideoSection = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/DirectShow video devices/i.test(line)) { inVideoSection = true; continue; }
    if (/DirectShow audio devices/i.test(line)) { inVideoSection = false; continue; }
    // Modern FFmpeg marks each device inline with `(video)` / `(audio)`.
    const inlineMatch = line.match(/"([^"]+)"\s*\((video|audio)\)/i);
    if (inlineMatch) {
      if (inlineMatch[2].toLowerCase() === 'video') {
        const v = validateCameraDeviceName(inlineMatch[1]);
        if (v.ok && !devices.includes(v.name)) devices.push(v.name);
      }
      continue;
    }
    if (inVideoSection && !/Alternative name/i.test(line)) {
      const m = line.match(/"([^"]+)"/);
      if (m) {
        const v = validateCameraDeviceName(m[1]);
        if (v.ok && !devices.includes(v.name)) devices.push(v.name);
      }
    }
  }
  return devices;
}

/**
 * Build FFmpeg arguments for a single bounded MJPEG pipe capture.
 * Uses `-vf fps=<fps>` instead of forcing hardware `-framerate 0.5`, because most
 * Windows DirectShow webcams reject sub-5 FPS on the raw capture pin.
 * Deliberately omits `-nostdin` so shutdown can write `q\n` for clean device release.
 */
export function buildCameraArgs({ deviceName, fps, width, height, quality, platform = process.platform }) {
  const check = validateCameraDeviceName(deviceName);
  if (!check.ok) throw new Error(check.reason);
  const norm = normalizeCameraOptions({ fps, width, height, quality });
  const vf = `fps=${norm.fps},scale=${norm.width}:${norm.height}:force_original_aspect_ratio=decrease`;
  if (platform === 'win32') {
    return [
      '-hide_banner',
      '-loglevel', 'warning',
      '-f', 'dshow',
      '-video_size', `${norm.width}x${norm.height}`,
      '-i', `video=${check.name}`,
      '-vf', vf,
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-q:v', String(norm.quality),
      'pipe:1',
    ];
  }
  if (platform === 'darwin') {
    return [
      '-hide_banner',
      '-loglevel', 'warning',
      '-f', 'avfoundation',
      '-video_size', `${norm.width}x${norm.height}`,
      '-i', check.name,
      '-vf', vf,
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-q:v', String(norm.quality),
      'pipe:1',
    ];
  }
  return [
    '-hide_banner',
    '-loglevel', 'warning',
    '-f', 'v4l2',
    '-video_size', `${norm.width}x${norm.height}`,
    '-i', check.name,
    '-vf', vf,
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-q:v', String(norm.quality),
    'pipe:1',
  ];
}

/** Sanitize and classify camera errors without leaking paths or raw binary output. */
export function classifyCameraError(stderrText = '', err = null) {
  const raw = String(stderrText ?? '') || String(err?.message ?? '');
  const normalized = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  const clean = normalized.slice(0, 240);
  const tail = normalized.length > 240 ? normalized.slice(-240) : clean;
  if (err?.code === 'ENOENT') {
    return {
      code: 'ffmpeg_missing',
      message: 'FFmpeg is not installed or not on PATH, so Camera Vision cannot start.',
    };
  }
  if (/(access is denied|permission denied|not permitted|privacy|unauthorized|error opening input)/i.test(normalized)
    && /(denied|permission|privacy|unauthorized)/i.test(normalized)) {
    return {
      code: 'camera_permission',
      message: 'Camera access was denied. Allow desktop apps to access the camera in Windows Privacy settings.',
      settingsUri: WINDOWS_CAMERA_PRIVACY_URI,
    };
  }
  if (/(already in use|busy|device or resource busy|cannot open.*in use|could not run graph)/i.test(normalized)) {
    return {
      code: 'camera_busy',
      message: 'The camera appears to be in use by another app. Close it and try again.',
    };
  }
  if (/(could not find video device|no such file or directory|cannot find|no video devices)/i.test(normalized)) {
    return {
      code: 'camera_not_found',
      message: 'The selected camera device was not found.',
    };
  }
  return {
    code: 'camera_error',
    message: tail || 'Camera capture failed unexpectedly.',
  };
}

/**
 * Streaming MJPEG frame extractor with hard memory caps.
 * Never accumulates unbounded buffers and copies emitted frames out of the parser buffer
 * so old chunks are immediately eligible for GC.
 */
export function createMjpegParser({
  onFrame,
  onOverflow = () => {},
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
  maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES,
} = {}) {
  let buf = Buffer.alloc(0);
  let overflowCount = 0;

  function push(chunk) {
    if (!chunk || !chunk.length) return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length + incoming.length > maxBufferBytes) {
      overflowCount++;
      buf = Buffer.alloc(0);
      onOverflow({ reason: 'buffer_limit', maxBufferBytes, count: overflowCount });
      // If the incoming chunk alone contains a complete small frame, don't drop it silently?
      // Safer to drop the whole burst under overflow so memory stays strictly bounded.
      return;
    }
    buf = buf.length ? Buffer.concat([buf, incoming]) : Buffer.from(incoming);

    while (buf.length >= 4) {
      const start = buf.indexOf(JPEG_SOI);
      if (start === -1) {
        // Keep at most the trailing byte in case SOI spans chunk boundaries.
        buf = buf[buf.length - 1] === 0xff ? Buffer.from([0xff]) : Buffer.alloc(0);
        return;
      }
      if (start > 0) buf = buf.subarray(start);
      if (buf.length < 4) return;
      if (buf.length > maxFrameBytes) {
        overflowCount++;
        buf = Buffer.alloc(0);
        onOverflow({ reason: 'frame_limit', maxFrameBytes, count: overflowCount });
        return;
      }
      const end = buf.indexOf(JPEG_EOI, 2);
      if (end === -1) return;
      const frameEnd = end + 2;
      const frame = Buffer.from(buf.subarray(0, frameEnd));
      buf = buf.length > frameEnd ? Buffer.from(buf.subarray(frameEnd)) : Buffer.alloc(0);
      onFrame(frame);
    }
  }

  function reset() {
    buf = Buffer.alloc(0);
  }

  return {
    push,
    reset,
    get bufferedBytes() { return buf.length; },
    get overflowCount() { return overflowCount; },
  };
}

function appendBoundedStderr(current, chunk, maxBytes) {
  const next = current + String(chunk ?? '');
  return next.length > maxBytes ? next.slice(next.length - maxBytes) : next;
}

/**
 * Create a single-owner Camera capture source backed by one bounded FFmpeg process.
 * Zero disk writes, zero audio, zero automatic startup.
 */
export function createCameraSource({
  ffmpegPath = 'ffmpeg',
  platform = process.platform,
  deviceName = null,
  spawnFn = spawn,
  now = Date.now,
  startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  frameTimeoutMs = DEFAULT_FRAME_TIMEOUT_MS,
  stopGraceMs = DEFAULT_STOP_GRACE_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
  maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES,
  maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
} = {}) {
  let state = 'off'; // off | starting | running | stopping | error
  let child = null;
  let gen = 0;
  let stopPromise = null;
  let activeConfig = null;
  let activeSignal = null;
  let abortHandler = null;
  let discoveryController = null;
  let startTimer = null;
  let frameTimer = null;
  let stderrBuf = '';
  let framesEmitted = 0;
  let droppedOverflow = 0;
  let lastFrameAt = null;
  let lastError = null;
  let parser = null;
  let onFrameCb = null;
  let onErrorCb = null;
  let onStateCb = null;

  const emitState = (next) => {
    state = next;
    try { onStateCb?.(status()); } catch {}
  };

  const clearTimers = () => {
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    if (frameTimer) { clearTimeout(frameTimer); frameTimer = null; }
  };

  const detachAbort = () => {
    if (activeSignal && abortHandler) {
      try { activeSignal.removeEventListener('abort', abortHandler); } catch {}
    }
    activeSignal = null;
    abortHandler = null;
  };

  function status() {
    return {
      source: 'camera',
      configured: true,
      state,
      running: state === 'starting' || state === 'running',
      pid: child?.pid ?? null,
      deviceName: activeConfig?.deviceName ?? deviceName ?? null,
      fps: activeConfig?.fps ?? DEFAULT_CAMERA_FPS,
      width: activeConfig?.width ?? DEFAULT_CAMERA_WIDTH,
      height: activeConfig?.height ?? DEFAULT_CAMERA_HEIGHT,
      framesEmitted,
      droppedOverflow,
      lastFrameAt,
      lastError,
      recording: false,
      persistentStorage: false,
    };
  }

  function failAndStop(errInfo, expectedGen) {
    if (expectedGen !== gen) return;
    lastError = errInfo;
    try { onErrorCb?.(errInfo); } catch {}
    stop(errInfo.code || 'error', true).catch(() => {});
  }

  function armFrameWatchdog(expectedGen, fps) {
    if (frameTimer) { clearTimeout(frameTimer); frameTimer = null; }
    const effectiveTimeout = Math.max(frameTimeoutMs, Math.ceil((3 / fps) * 1000));
    frameTimer = setTimeout(() => {
      if (expectedGen !== gen) return;
      failAndStop({
        code: 'camera_timeout',
        message: `Camera stream stalled for ${Math.round(effectiveTimeout / 1000)}s and was stopped.`,
      }, expectedGen);
    }, effectiveTimeout);
  }

  async function terminateChild(proc) {
    if (!proc) return;
    const waitExit = (ms) => new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve(true);
      let settled = false;
      const done = (exited) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        proc.removeListener?.('exit', onExit);
        proc.removeListener?.('close', onClose);
        resolve(exited);
      };
      const onExit = () => done(true);
      const onClose = () => done(true);
      const t = setTimeout(() => done(false), ms);
      proc.once?.('exit', onExit);
      proc.once?.('close', onClose);
    });

    try { proc.stdin?.write?.('q\n'); } catch {}
    try { proc.stdin?.end?.(); } catch {}
    if (await waitExit(stopGraceMs)) return;

    try { proc.kill?.('SIGTERM'); } catch {}
    if (await waitExit(killGraceMs)) return;

    try { proc.kill?.('SIGKILL'); } catch {}
    await waitExit(killGraceMs);
  }

  /** Discover available video device names without starting continuous capture. */
  async function listDevices({ signal, timeoutMs = 8_000 } = {}) {
    if (platform !== 'win32') return { ok: true, devices: [], note: 'Automatic listing is implemented for Windows DirectShow.' };
    if (signal?.aborted) return { ok: false, devices: [], error: { code: 'aborted', message: 'Device listing aborted.' } };
    return new Promise((resolve) => {
      let settled = false;
      let errText = '';
      let proc;
      let timer;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} }
        resolve(result);
      };
      const onAbort = () => {
        try { proc?.kill?.('SIGKILL'); } catch {}
        finish({ ok: false, devices: [], error: { code: 'aborted', message: 'Device listing aborted.' } });
      };
      try {
        proc = spawnFn(ffmpegPath, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
      } catch (err) {
        return finish({ ok: false, devices: [], error: classifyCameraError('', err) });
      }
      timer = setTimeout(() => {
        try { proc?.kill?.('SIGKILL'); } catch {}
        finish({ ok: false, devices: [], error: { code: 'camera_timeout', message: 'Timed out listing camera devices.' } });
      }, timeoutMs);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      proc.stderr?.on?.('data', (d) => { errText = appendBoundedStderr(errText, d, maxStderrBytes); });
      proc.once?.('error', (err) => finish({ ok: false, devices: [], error: classifyCameraError(errText, err) }));
      proc.once?.('close', () => {
        const devices = parseDshowVideoDevices(errText);
        if (!devices.length && /permission denied|access is denied/i.test(errText)) {
          return finish({ ok: false, devices: [], error: classifyCameraError(errText) });
        }
        finish({ ok: true, devices });
      });
    });
  }

  /**
   * Start the single bounded FFmpeg capture process.
   * Synchronously reserves `starting` state and generation before any await (including
   * `listDevices()`), so concurrent `start()` calls can never spawn duplicate processes
   * and `stop()` during discovery guarantees FFmpeg is never spawned afterward.
   */
  async function start(opts = {}) {
    if (stopPromise) await stopPromise;
    if (child || state === 'starting' || state === 'running') {
      return { ok: true, alreadyRunning: true, status: status() };
    }
    if (opts.signal?.aborted) {
      return { ok: false, error: { code: 'aborted', message: 'Camera start aborted before launch.' }, status: status() };
    }

    const myGen = ++gen;
    const localDiscovery = new AbortController();
    discoveryController = localDiscovery;
    const onExternalAbort = () => { stop('aborted').catch(() => {}); };
    if (opts.signal) {
      activeSignal = opts.signal;
      abortHandler = onExternalAbort;
      opts.signal.addEventListener('abort', abortHandler, { once: true });
    }

    activeConfig = null;
    stderrBuf = '';
    framesEmitted = 0;
    droppedOverflow = 0;
    lastFrameAt = null;
    lastError = null;
    onFrameCb = opts.onFrame ?? null;
    onErrorCb = opts.onError ?? null;
    onStateCb = opts.onState ?? null;
    emitState('starting');

    const failStart = (error) => {
      if (myGen !== gen) {
        return { ok: false, error: { code: 'aborted', message: 'Camera start was cancelled.' }, status: status() };
      }
      clearTimers();
      detachAbort();
      discoveryController = null;
      parser?.reset();
      lastError = error;
      emitState('error');
      return { ok: false, error, status: status() };
    };

    let chosenDevice = opts.deviceName ?? deviceName;
    if (!chosenDevice && platform === 'win32') {
      const found = await listDevices({ signal: localDiscovery.signal, timeoutMs: Math.min(startTimeoutMs, 8_000) });
      if (myGen !== gen || localDiscovery.signal.aborted) {
        if (myGen === gen) {
          clearTimers();
          detachAbort();
          discoveryController = null;
          emitState('off');
        }
        return { ok: false, error: { code: 'aborted', message: 'Camera start was cancelled.' }, status: status() };
      }
      if (!found.ok) return failStart(found.error);
      chosenDevice = found.devices[0] ?? null;
    }
    discoveryController = null;

    if (myGen !== gen || opts.signal?.aborted) {
      if (myGen === gen) {
        clearTimers();
        detachAbort();
        emitState('off');
      }
      return { ok: false, error: { code: 'aborted', message: 'Camera start was cancelled.' }, status: status() };
    }

    const devCheck = validateCameraDeviceName(chosenDevice);
    if (!devCheck.ok) return failStart({ code: 'camera_not_found', message: devCheck.reason });

    const norm = normalizeCameraOptions(opts);
    const args = buildCameraArgs({ deviceName: devCheck.name, ...norm, platform });
    activeConfig = { deviceName: devCheck.name, ...norm };

    parser = createMjpegParser({
      maxFrameBytes,
      maxBufferBytes,
      onOverflow: () => {
        if (myGen !== gen) return;
        droppedOverflow++;
      },
      onFrame: (jpegBuf) => {
        if (myGen !== gen) return;
        if (startTimer) { clearTimeout(startTimer); startTimer = null; }
        lastFrameAt = now();
        framesEmitted++;
        if (state === 'starting') emitState('running');
        armFrameWatchdog(myGen, norm.fps);
        try {
          onFrameCb?.({
            data: jpegBuf,
            mimeType: 'image/jpeg',
            width: norm.width,
            height: norm.height,
            capturedAt: lastFrameAt,
          });
        } catch {}
      },
    });

    if (myGen !== gen) {
      parser.reset();
      return { ok: false, error: { code: 'aborted', message: 'Camera start was cancelled.' }, status: status() };
    }

    let proc;
    try {
      proc = spawnFn(ffmpegPath, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return failStart(classifyCameraError('', err));
    }

    child = proc;

    startTimer = setTimeout(() => {
      if (myGen !== gen) return;
      failAndStop({
        code: 'camera_timeout',
        message: `Camera did not produce a frame within ${Math.round(startTimeoutMs / 1000)}s.`,
      }, myGen);
    }, startTimeoutMs);

    proc.stdout?.on?.('data', (chunk) => {
      if (myGen !== gen) return;
      parser?.push(chunk);
    });
    proc.stderr?.on?.('data', (chunk) => {
      if (myGen !== gen) return;
      stderrBuf = appendBoundedStderr(stderrBuf, chunk, maxStderrBytes);
    });
    proc.once?.('error', (err) => {
      if (myGen !== gen) return;
      failAndStop(classifyCameraError(stderrBuf, err), myGen);
    });
    proc.once?.('close', (code) => {
      if (myGen !== gen) return;
      clearTimers();
      detachAbort();
      parser?.reset();
      child = null;
      if (code !== 0 && state !== 'stopping') {
        lastError = classifyCameraError(stderrBuf);
        try { onErrorCb?.(lastError); } catch {}
        emitState('error');
      } else {
        emitState('off');
      }
    });

    return { ok: true, alreadyRunning: false, status: status() };
  }

  /** Idempotent shutdown guaranteeing the FFmpeg process is stopped and discovery is cancelled. */
  async function stop(reason = 'manual', fromError = false) {
    if (stopPromise) return stopPromise;
    const proc = child;
    const dc = discoveryController;
    discoveryController = null;
    if (!proc && !dc && state !== 'starting' && state !== 'running') {
      clearTimers();
      detachAbort();
      parser?.reset();
      if (!fromError && state !== 'error') emitState('off');
      return { ok: true, reason, status: status() };
    }

    const dyingGen = ++gen;
    clearTimers();
    detachAbort();
    parser?.reset();
    child = null;
    try { dc?.abort(); } catch {}
    if (!fromError) emitState('stopping');

    if (!proc) {
      emitState(fromError ? 'error' : 'off');
      return { ok: true, reason, status: status() };
    }

    stopPromise = (async () => {
      try {
        await terminateChild(proc);
      } finally {
        stopPromise = null;
        if (dyingGen === gen) {
          emitState(fromError ? 'error' : 'off');
        }
      }
      return { ok: true, reason, status: status() };
    })();

    return stopPromise;
  }

  return {
    source: 'camera',
    start,
    stop,
    listDevices,
    status,
  };
}
