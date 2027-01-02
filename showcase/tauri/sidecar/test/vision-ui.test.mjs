// Mocked Stage F tests for vision-controller.mjs, wrapCameraForPreview(), and Vision Settings / PiP lifecycle.
// Zero real camera capture, zero real screen capture, zero disk writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVisionManager } from '../vision-manager.mjs';
import { createVisionController, wrapCameraForPreview } from '../vision-controller.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const makeJpeg = (payload = [0x01, 0x02]) => Buffer.from([0xff, 0xd8, ...payload, 0xff, 0xd9]);

function makeMockAdapter(source, { failStart = null } = {}) {
  let active = false;
  let cbs = {};
  let starts = 0;
  let stops = 0;
  let lastStopReason = null;
  let lastStartOpts = null;
  return {
    source,
    get starts() { return starts; },
    get stops() { return stops; },
    get active() { return active; },
    get lastStopReason() { return lastStopReason; },
    get lastStartOpts() { return lastStartOpts; },
    async start(opts) {
      starts++;
      lastStartOpts = opts;
      if (failStart) {
        return { ok: false, error: failStart, status: { source, configured: true, state: 'error', lastError: failStart } };
      }
      if (active) return { ok: true, alreadyRunning: true, status: this.status() };
      active = true;
      cbs = opts;
      return { ok: true, alreadyRunning: false, status: this.status() };
    },
    async stop(reason) {
      stops++;
      lastStopReason = reason;
      active = false;
      cbs = {};
      return { ok: true, reason, status: this.status() };
    },
    emitFrame(frame) { cbs.onFrame?.(frame); },
    status() {
      return {
        source,
        configured: true,
        state: active ? 'running' : 'off',
        pid: active ? 5555 : null,
        fps: 0.5,
        width: source === 'camera' ? 640 : 960,
        height: source === 'camera' ? 360 : 540,
        deviceName: source === 'camera' ? 'Integrated Camera' : null,
      };
    },
  };
}

function setupController({ camOpts, scrOpts } = {}) {
  const sent = [];
  const changes = [];
  const persisted = [];
  let clock = 1_000_000;
  const rawCam = makeMockAdapter('camera', camOpts);
  const rawScr = makeMockAdapter('screen', scrOpts);
  let ctrl = null;
  const vm = createVisionManager({
    cameraSource: wrapCameraForPreview(rawCam, {
      shouldPreview: () => Boolean(ctrl?.isPipOpen),
      onPreviewFrame: (f) => ctrl?.sendPreviewFrame(f),
    }),
    screenSource: rawScr,
    now: () => clock,
    sink: { isReady: () => false }, // Prove PiP preview works even when Live call is closed!
  });
  ctrl = createVisionController({
    visionManager: vm,
    send: (m) => sent.push(m),
    onChange: (st) => changes.push(st),
    onPersist: (p) => persisted.push(p),
    now: () => clock,
  });
  return { ctrl, vm, rawCam, rawScr, sent, changes, persisted, advanceClock: (ms) => { clock += ms; } };
}

test('both camera and screen default OFF with safe privacy flags', () => {
  const { ctrl } = setupController();
  const st = ctrl.getUiState();
  assert.equal(st.camera.enabled, false);
  assert.equal(st.screen.enabled, false);
  assert.equal(st.pip.open, false);
  assert.equal(st.pip.alwaysOnTop, true);
  assert.equal(st.controlGranted, false);
  assert.equal(st.recording, false);
  assert.equal(st.persistentStorage, false);
});

test('camera ON/OFF and screen ON/OFF are completely independent', async () => {
  const { ctrl, rawCam, rawScr } = setupController();

  await ctrl.setCamera(true);
  assert.equal(ctrl.getUiState().camera.enabled, true);
  assert.equal(ctrl.getUiState().screen.enabled, false);

  await ctrl.setScreen(true, { target: 'front' });
  assert.equal(ctrl.getUiState().camera.enabled, true);
  assert.equal(ctrl.getUiState().screen.enabled, true);
  assert.equal(rawScr.lastStartOpts.target, 'front');

  // Turning screen OFF MUST NOT stop camera.
  await ctrl.setScreen(false);
  assert.equal(ctrl.getUiState().screen.enabled, false);
  assert.equal(ctrl.getUiState().camera.enabled, true);
  assert.equal(rawCam.active, true);

  // Turning camera OFF MUST NOT stop screen when screen is active.
  await ctrl.setScreen(true, { target: 'screen' });
  await ctrl.setCamera(false);
  assert.equal(ctrl.getUiState().camera.enabled, false);
  assert.equal(ctrl.getUiState().screen.enabled, true);
  assert.equal(rawScr.active, true);

  await ctrl.shutdown('done');
});

test('PiP open/close lifecycle stops ONLY camera and preserves active screen vision', async () => {
  const { ctrl, rawCam, rawScr, sent, advanceClock } = setupController();

  // Start screen vision first.
  await ctrl.setScreen(true, { target: 'screen' });
  assert.equal(rawScr.active, true);

  // Open PiP -> shows floating window and starts camera.
  await ctrl.openPip();
  assert.equal(ctrl.isPipOpen, true);
  assert.equal(rawCam.starts, 1);
  assert.ok(sent.some((m) => m.type === 'pip_show'));

  // Preview frame reaches PiP even though Live sink is NOT ready!
  advanceClock(500);
  rawCam.emitFrame({ data: makeJpeg([0x0a]), mimeType: 'image/jpeg', width: 640, height: 360 });
  const frameMsg = sent.find((m) => m.type === 'pip' && m.msg?.kind === 'frame');
  assert.ok(frameMsg, 'PiP should receive in-memory preview frame while open');

  // Reopening PiP while already open MUST NOT create a duplicate camera process.
  await ctrl.openPip();
  assert.equal(rawCam.starts, 1);

  // Closing PiP via OS window event stops ONLY camera; screen remains active!
  await ctrl.handleMessage({ type: 'pip_closed', why: 'window' });
  assert.equal(ctrl.isPipOpen, false);
  assert.equal(rawCam.active, false);
  assert.equal(rawCam.stops, 1);
  assert.equal(rawScr.active, true, 'screen vision must stay active when webcam PiP closes');

  // Frames arriving after close are never forwarded to PiP.
  const countBefore = sent.filter((m) => m.type === 'pip' && m.msg?.kind === 'frame').length;
  advanceClock(1000);
  rawCam.emitFrame({ data: makeJpeg([0x0b]), mimeType: 'image/jpeg', width: 640, height: 360 });
  assert.equal(sent.filter((m) => m.type === 'pip' && m.msg?.kind === 'frame').length, countBefore);

  // Close request from custom × button tells shell to hide window.
  await ctrl.openPip();
  await ctrl.handleMessage({ type: 'pip_close_request', why: 'button' });
  assert.ok(sent.some((m) => m.type === 'pip_hide'));
  assert.equal(rawCam.active, false);
  assert.equal(rawScr.active, true);

  await ctrl.shutdown('done');
});

test('always-on-top toggle persists preference and updates shell', async () => {
  const { ctrl, sent, persisted } = setupController();
  await ctrl.handleMessage({ type: 'panel_pip_top', on: false });
  assert.equal(ctrl.getUiState().pip.alwaysOnTop, false);
  assert.deepEqual(persisted.at(-1), { pipAlwaysOnTop: false });
  assert.deepEqual(sent.find((m) => m.type === 'pip_top'), { type: 'pip_top', on: false });
});

test('camera permission denial / startup failure reports error cleanly and keeps screen independent', async () => {
  const permErr = { code: 'camera_permission', message: 'Camera access was denied.', settingsUri: 'ms-settings:privacy-webcam' };
  const { ctrl, rawCam, rawScr } = setupController({ camOpts: { failStart: permErr } });

  await ctrl.setScreen(true, { target: 'screen' });
  const res = await ctrl.openPip();
  assert.equal(res.ok, false);
  assert.equal(ctrl.getUiState().camera.enabled, false);
  assert.equal(ctrl.getUiState().camera.state, 'error');
  assert.equal(ctrl.getUiState().camera.lastError?.code, 'camera_permission');
  assert.equal(rawCam.active, false);
  assert.equal(rawScr.active, true, 'camera startup failure must not affect screen vision');

  await ctrl.closePip('cleanup');
  assert.equal(ctrl.isPipOpen, false);
  assert.equal(rawScr.active, true);
  await ctrl.shutdown('done');
});

test('shutdown stops both camera and screen and hides PiP', async () => {
  const { ctrl, rawCam, rawScr, sent } = setupController();
  await ctrl.openPip();
  await ctrl.setScreen(true);
  await ctrl.shutdown('quit');
  assert.equal(ctrl.isPipOpen, false);
  assert.equal(rawCam.active, false);
  assert.equal(rawScr.active, false);
  assert.ok(sent.some((m) => m.type === 'pip_hide'));
});

test('Settings panel and PiP files exist and keep LED-panel theme without recording controls', async () => {
  const panelDir = path.resolve(HERE, '../../../panel');
  const html = await fs.readFile(path.join(panelDir, 'index.html'), 'utf8');
  const panelJs = await fs.readFile(path.join(panelDir, 'panel.js'), 'utf8');
  const pipHtml = await fs.readFile(path.join(panelDir, 'pip.html'), 'utf8');
  const pipJs = await fs.readFile(path.join(panelDir, 'pip.js'), 'utf8');

  assert.match(html, /id="nav-vision"/);
  assert.match(html, /id="pane-vision"/);
  assert.match(panelJs, /vision:\s*visionPage/);
  assert.match(panelJs, /panel_vision_camera/);
  assert.match(panelJs, /panel_vision_screen/);
  assert.match(panelJs, /panel_pip_toggle/);
  assert.match(pipHtml, /pip-toggle/);
  assert.match(pipHtml, /pip-top/);
  assert.match(pipHtml, /pip-close/);
  assert.match(pipJs, /pip_close_request/);
  assert.doesNotMatch(pipHtml, /<button[^>]*>[^<]*(record|download|save)/i);
  assert.doesNotMatch(pipHtml, /\bdownload=/i);
  assert.match(pipHtml, /Not recording/i);
});
