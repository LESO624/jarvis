// Stage F Vision Settings & Webcam PiP lifecycle controller.
// Coordinates independent Camera Vision, Screen Vision, and the floating Webcam PiP window
// on top of the existing Vision Manager without creating duplicate FFmpeg processes.
// Both Camera and Screen remain OFF by default; zero screenshots or recordings are stored.

export const DEFAULT_SCREEN_TARGET = 'screen';
const VALID_SCREEN_TARGETS = new Set(['screen', 'front']);

/**
 * Wrap a camera source so live MJPEG frames are tapped for Webcam PiP preview ONLY while
 * `shouldPreview()` is true — without spawning a second FFmpeg process or modifying
 * `camera-source.mjs` / `vision-manager.mjs`.
 */
export function wrapCameraForPreview(cameraSource, { onPreviewFrame, shouldPreview } = {}) {
  if (!cameraSource) return null;
  return {
    source: 'camera',
    start(opts = {}) {
      const innerOnFrame = opts.onFrame;
      return cameraSource.start({
        ...opts,
        onFrame: (frame) => {
          if (shouldPreview?.()) {
            try { onPreviewFrame?.(frame); } catch {}
          }
          innerOnFrame?.(frame);
        },
      });
    },
    stop: (reason) => cameraSource.stop(reason),
    listDevices: (opts) => cameraSource.listDevices?.(opts),
    status: () => cameraSource.status(),
  };
}

/**
 * Create the Stage F Vision Controller.
 *
 * Dependencies:
 *   - `visionManager`: existing `createVisionManager(...)` instance.
 *   - `send`: shell IPC sender (`{ type: 'pip_show' | 'pip_hide' | 'pip_top' | 'pip', ... }`).
 *   - `onChange`: notified whenever Vision/PiP UI state changes (e.g. to refresh `panel()`).
 *   - `getPipAlwaysOnTop` / `setPipAlwaysOnTop`: optional persistence hooks.
 */
export function createVisionController({
  visionManager,
  send = () => {},
  onChange = () => {},
  initialPipAlwaysOnTop = true,
  initialScreenTarget = DEFAULT_SCREEN_TARGET,
  onPersist = () => {},
  now = Date.now,
} = {}) {
  let pipOpen = false;
  let pipAlwaysOnTop = Boolean(initialPipAlwaysOnTop);
  let screenTarget = VALID_SCREEN_TARGETS.has(initialScreenTarget) ? initialScreenTarget : DEFAULT_SCREEN_TARGET;
  let lastPreviewAt = 0;

  const getUiState = () => {
    const st = visionManager.getStatus();
    return {
      camera: {
        configured: st.camera.configured,
        enabled: st.camera.enabled,
        state: st.camera.state,
        pid: st.camera.pid,
        deviceName: st.camera.deviceName,
        fps: st.camera.fps,
        width: st.camera.width,
        height: st.camera.height,
        framesSent: st.camera.framesSent,
        droppedDuplicate: st.camera.droppedDuplicate,
        droppedBackpressure: st.camera.droppedBackpressure,
        lastError: st.camera.lastError,
      },
      screen: {
        configured: st.screen.configured,
        enabled: st.screen.enabled,
        state: st.screen.state,
        target: screenTarget,
        fps: st.screen.fps,
        maxDim: st.screen.width ? Math.max(st.screen.width, st.screen.height ?? 0) : 960,
        framesSent: st.screen.framesSent,
        droppedDuplicate: st.screen.droppedDuplicate,
        droppedBackpressure: st.screen.droppedBackpressure,
        lastError: st.screen.lastError,
      },
      pip: {
        open: pipOpen,
        alwaysOnTop: pipAlwaysOnTop,
      },
      controlGranted: false,
      recording: false,
      persistentStorage: false,
    };
  };

  const pushPip = (msg) => {
    if (!pipOpen) return;
    try { send({ type: 'pip', msg }); } catch {}
  };

  const notify = () => {
    const state = getUiState();
    pushPip({ kind: 'state', state });
    try { onChange(state); } catch {}
    return state;
  };

  /** Forward one in-memory JPEG frame to the open PiP window (zero disk writes, never saved). */
  function sendPreviewFrame(frame) {
    if (!pipOpen || !frame?.data) return false;
    const t = now();
    // Cap preview push conservatively (~2 Hz max) so UI stays lightweight.
    if (t - lastPreviewAt < 400) return false;
    lastPreviewAt = t;
    const buf = Buffer.isBuffer(frame.data) ? frame.data : Buffer.from(frame.data);
    if (!buf.length) return false;
    pushPip({
      kind: 'frame',
      mimeType: frame.mimeType || 'image/jpeg',
      data: buf.toString('base64'),
      width: frame.width ?? null,
      height: frame.height ?? null,
      capturedAt: frame.capturedAt ?? t,
    });
    return true;
  }

  /** Independently enable or disable Camera Vision (never affects Screen Vision). */
  async function setCamera(on, opts = {}) {
    const want = Boolean(on);
    let result;
    if (want) {
      result = await visionManager.enable('camera', opts);
    } else {
      result = await visionManager.disable('camera', opts.reason || 'manual');
    }
    const state = notify();
    return { ...result, ui: state };
  }

  /** Independently enable or disable Screen Vision (never affects Camera Vision or PiP). */
  async function setScreen(on, opts = {}) {
    const want = Boolean(on);
    let result;
    if (want) {
      const target = VALID_SCREEN_TARGETS.has(opts.target) ? opts.target : screenTarget;
      screenTarget = target;
      result = await visionManager.enable('screen', { ...opts, target });
    } else {
      result = await visionManager.disable('screen', opts.reason || 'manual');
    }
    const state = notify();
    return { ...result, ui: state };
  }

  /** Update preferred Screen Vision target (`screen` or `front`). */
  async function setScreenTarget(target) {
    const next = VALID_SCREEN_TARGETS.has(target) ? target : DEFAULT_SCREEN_TARGET;
    const changed = next !== screenTarget;
    screenTarget = next;
    try { onPersist({ screenTarget: next }); } catch {}
    if (changed && visionManager.getStatus().screen.enabled) {
      await visionManager.disable('screen', 'target_switch');
      await visionManager.enable('screen', { target: next });
    }
    return notify();
  }

  /**
   * Open the floating Webcam PiP window.
   * Reopening while open never spawns a duplicate FFmpeg process.
   * Starts the camera only when explicitly requested (or default `startCamera: true`).
   */
  async function openPip({ startCamera = true, cameraOpts = {} } = {}) {
    const wasOpen = pipOpen;
    pipOpen = true;
    try { send({ type: 'pip_show', alwaysOnTop: pipAlwaysOnTop }); } catch {}
    let camResult = null;
    if (startCamera) {
      // visionManager.enable('camera') is idempotent — never creates duplicate FFmpeg processes.
      camResult = await visionManager.enable('camera', cameraOpts);
    }
    const state = notify();
    return { ok: camResult ? camResult.ok : true, alreadyOpen: wasOpen, cameraResult: camResult, ui: state };
  }

  /**
   * Close the Webcam PiP window.
   * Always stops the camera and releases its FFmpeg resources, while leaving Screen Vision untouched.
   */
  async function closePip(reason = 'pip_closed', { notifyShell = true } = {}) {
    const wasOpen = pipOpen;
    pipOpen = false;
    lastPreviewAt = 0;
    if (notifyShell) {
      try { send({ type: 'pip_hide' }); } catch {}
    }
    const camStop = await visionManager.disable('camera', reason);
    const state = notify();
    return { ok: true, wasOpen, reason, cameraStop: camStop, ui: state };
  }

  /** Toggle Always-on-top for the floating Webcam PiP window. */
  function setPipAlwaysOnTop(on) {
    pipAlwaysOnTop = Boolean(on);
    try { onPersist({ pipAlwaysOnTop }); } catch {}
    try { send({ type: 'pip_top', on: pipAlwaysOnTop }); } catch {}
    return notify();
  }

  /** Handle panel / PiP IPC messages cleanly in one place. */
  async function handleMessage(m) {
    if (!m || typeof m !== 'object') return false;
    switch (m.type) {
      case 'panel_vision_camera':
        await setCamera(Boolean(m.on), { reason: m.on ? 'panel' : 'panel_off' });
        return true;
      case 'panel_vision_screen':
        await setScreen(Boolean(m.on), { target: m.target, reason: m.on ? 'panel' : 'panel_off' });
        return true;
      case 'panel_vision_screen_target':
        await setScreenTarget(m.target);
        return true;
      case 'panel_pip_toggle':
        if (pipOpen) await closePip('panel_toggle');
        else await openPip({ startCamera: m.startCamera !== false });
        return true;
      case 'panel_pip_top':
        setPipAlwaysOnTop(Boolean(m.on));
        return true;
      case 'pip_ready':
        pushPip({ kind: 'state', state: getUiState() });
        return true;
      case 'pip_camera':
        await setCamera(Boolean(m.on), { reason: m.on ? 'pip' : 'pip_off' });
        return true;
      case 'pip_top':
        setPipAlwaysOnTop(Boolean(m.on));
        return true;
      case 'pip_close_request':
        await closePip(String(m.why || 'button'), { notifyShell: true });
        return true;
      case 'pip_closed':
        // Shell window already closed — stop ONLY camera, leave Screen Vision running.
        await closePip(String(m.why || 'window_closed'), { notifyShell: false });
        return true;
      default:
        return false;
    }
  }

  /** Stop both sources and close PiP cleanly (used on quit / sleep). */
  async function shutdown(reason = 'shutdown') {
    pipOpen = false;
    lastPreviewAt = 0;
    try { send({ type: 'pip_hide' }); } catch {}
    const res = await visionManager.stopAll(reason);
    const state = notify();
    return { ...res, ui: state };
  }

  return {
    get isPipOpen() { return pipOpen; },
    getUiState,
    sendPreviewFrame,
    setCamera,
    setScreen,
    setScreenTarget,
    openPip,
    closePip,
    setPipAlwaysOnTop,
    handleMessage,
    shutdown,
  };
}
