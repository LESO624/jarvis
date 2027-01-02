// Mocked Stage A tests for camera-source.mjs, vision-manager.mjs, and Live lifecycle teardown.
// Uses injected fake spawnFn / fake adapters — never touches a real webcam or writes frames to disk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_CAMERA_FPS,
  DEFAULT_CAMERA_HEIGHT,
  DEFAULT_CAMERA_WIDTH,
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_STOP_GRACE_MS,
  WINDOWS_CAMERA_PRIVACY_URI,
  buildCameraArgs,
  classifyCameraError,
  createCameraSource,
  createMjpegParser,
  normalizeCameraOptions,
  parseDshowVideoDevices,
  validateCameraDeviceName,
} from '../camera-source.mjs';
import { createVisionManager } from '../vision-manager.mjs';
import { createLiveCall } from '../livecall.mjs';

const makeJpeg = (payload = [0x01, 0x02, 0x03]) => Buffer.from([0xff, 0xd8, ...payload, 0xff, 0xd9]);

function createFakeProc({ pid = 4242, exitOnQ = true, exitOnSigterm = true, exitOnSigkill = true } = {}) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.written = [];
  proc.signals = [];
  const finish = (code = 0, sig = null) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.exitCode = code;
    proc.signalCode = sig;
    proc.emit('exit', code, sig);
    proc.emit('close', code, sig);
  };
  proc.stdin = {
    write(chunk) {
      proc.written.push(String(chunk));
      if (exitOnQ && String(chunk).includes('q')) {
        setImmediate(() => finish(0, null));
      }
      return true;
    },
    end() {},
  };
  proc.kill = (sig = 'SIGTERM') => {
    proc.signals.push(sig);
    if (sig === 'SIGTERM' && exitOnSigterm) setImmediate(() => finish(null, 'SIGTERM'));
    if (sig === 'SIGKILL' && exitOnSigkill) setImmediate(() => finish(null, 'SIGKILL'));
    return true;
  };
  proc.forceClose = finish;
  return proc;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- camera-source helpers ----------

test('validateCameraDeviceName accepts valid names and blocks injection', () => {
  assert.deepEqual(validateCameraDeviceName('Integrated Camera'), { ok: true, name: 'Integrated Camera' });
  assert.equal(validateCameraDeviceName('').ok, false);
  assert.equal(validateCameraDeviceName('   ').ok, false);
  assert.equal(validateCameraDeviceName('-f').ok, false);
  assert.equal(validateCameraDeviceName('cam\nfoo').ok, false);
  assert.equal(validateCameraDeviceName('cam\0foo').ok, false);
  assert.equal(validateCameraDeviceName('a'.repeat(257)).ok, false);
});

test('normalizeCameraOptions defaults to conservative 0.5 FPS and 640x360', () => {
  assert.deepEqual(normalizeCameraOptions(), {
    fps: DEFAULT_CAMERA_FPS,
    width: DEFAULT_CAMERA_WIDTH,
    height: DEFAULT_CAMERA_HEIGHT,
    quality: 6,
  });
  assert.equal(normalizeCameraOptions({ fps: 10 }).fps, 2);
  assert.equal(normalizeCameraOptions({ fps: 0.01 }).fps, 0.1);
  assert.equal(normalizeCameraOptions({ width: 4000, height: 2000 }).width, 1280);
  assert.equal(normalizeCameraOptions({ width: 4000, height: 2000 }).height, 720);
});

test('parseDshowVideoDevices extracts video devices only (inline and legacy sections)', () => {
  const modern = [
    '[dshow @ 000] "Integrated Camera" (video)',
    '[dshow @ 000]   Alternative name "@device_pnp_..."',
    '[dshow @ 000] "Microphone Array" (audio)',
    '[dshow @ 000] "OBS Virtual Camera" (video)',
  ].join('\n');
  assert.deepEqual(parseDshowVideoDevices(modern), ['Integrated Camera', 'OBS Virtual Camera']);

  const legacy = [
    'DirectShow video devices (some may be both video and audio devices)',
    ' "USB Webcam"',
    '   Alternative name "@device_..."',
    'DirectShow audio devices',
    ' "USB Mic"',
  ].join('\n');
  assert.deepEqual(parseDshowVideoDevices(legacy), ['USB Webcam']);
});

test('buildCameraArgs uses bounded MJPEG pipe and omits -nostdin for graceful shutdown', () => {
  const args = buildCameraArgs({ deviceName: 'Integrated Camera', fps: 0.5, width: 640, height: 360, quality: 6, platform: 'win32' });
  assert.ok(!args.includes('-nostdin'));
  assert.ok(args.includes('dshow'));
  assert.ok(args.includes('video=Integrated Camera'));
  assert.ok(args.includes('fps=0.5,scale=640:360:force_original_aspect_ratio=decrease'));
  assert.ok(args.includes('image2pipe'));
  assert.ok(args.includes('mjpeg'));
  assert.equal(args[args.length - 1], 'pipe:1');
  assert.throws(() => buildCameraArgs({ deviceName: '-bad', platform: 'win32' }));
});

test('classifyCameraError maps missing ffmpeg, privacy denial, busy, and not found', () => {
  assert.equal(classifyCameraError('', { code: 'ENOENT' }).code, 'ffmpeg_missing');
  const perm = classifyCameraError('Error opening input: Access is denied.');
  assert.equal(perm.code, 'camera_permission');
  assert.equal(perm.settingsUri, WINDOWS_CAMERA_PRIVACY_URI);
  assert.equal(classifyCameraError('Device or resource busy').code, 'camera_busy');
  assert.equal(classifyCameraError('Could not find video device with name [Foo]').code, 'camera_not_found');
});

test('createMjpegParser reassembles split frames, extracts multiple frames, and enforces caps', () => {
  const frames = [];
  const overflows = [];
  const parser = createMjpegParser({
    onFrame: (f) => frames.push(f),
    onOverflow: (o) => overflows.push(o),
    maxFrameBytes: 20,
    maxBufferBytes: 30,
  });

  const f1 = makeJpeg([0x10, 0x20, 0x30]);
  const f2 = makeJpeg([0xaa, 0xbb]);
  // Leading garbage + split f1 + complete f2 in second chunk
  parser.push(Buffer.concat([Buffer.from([0x00, 0x11]), f1.subarray(0, 3)]));
  assert.equal(frames.length, 0);
  parser.push(Buffer.concat([f1.subarray(3), f2]));
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], f1);
  assert.deepEqual(frames[1], f2);

  // Oversized buffer triggers overflow reset without leaking memory
  parser.push(Buffer.alloc(40, 0x55));
  assert.equal(overflows.length, 1);
  assert.equal(overflows[0].reason, 'buffer_limit');
  assert.equal(parser.bufferedBytes, 0);

  // Oversized single frame triggers frame_limit reset
  parser.push(Buffer.from([0xff, 0xd8, ...new Array(22).fill(0x01)]));
  assert.equal(overflows.length, 2);
  assert.equal(overflows[1].reason, 'frame_limit');
  assert.equal(parser.bufferedBytes, 0);
});

// ---------- createCameraSource lifecycle ----------

test('createCameraSource enforces single-process ownership, streams frames, and releases via q', async () => {
  const spawns = [];
  const cam = createCameraSource({
    platform: 'win32',
    deviceName: 'Integrated Camera',
    spawnFn: (cmd, args) => {
      const p = createFakeProc({ pid: 9001 + spawns.length });
      spawns.push({ cmd, args, proc: p });
      return p;
    },
    startTimeoutMs: 500,
    frameTimeoutMs: 500,
    stopGraceMs: 200,
    killGraceMs: 100,
  });

  const got = [];
  const r1 = await cam.start({ onFrame: (f) => got.push(f) });
  assert.equal(r1.ok, true);
  assert.equal(spawns.length, 1);
  assert.equal(cam.status().state, 'starting');
  assert.equal(cam.status().recording, false);
  assert.equal(cam.status().persistentStorage, false);

  // Duplicate start MUST NOT spawn a second FFmpeg process.
  const r2 = await cam.start({ onFrame: () => {} });
  assert.equal(r2.ok, true);
  assert.equal(r2.alreadyRunning, true);
  assert.equal(spawns.length, 1);

  spawns[0].proc.stdout.emit('data', makeJpeg([0x01, 0x02]));
  assert.equal(got.length, 1);
  assert.equal(got[0].mimeType, 'image/jpeg');
  assert.equal(cam.status().state, 'running');
  assert.equal(cam.status().framesEmitted, 1);

  await cam.stop('manual');
  assert.ok(spawns[0].proc.written.some((w) => w.includes('q')));
  assert.equal(cam.status().state, 'off');
  assert.equal(cam.status().pid, null);
});

test('createCameraSource escalates to SIGTERM then SIGKILL if FFmpeg ignores q', async () => {
  const proc = createFakeProc({ exitOnQ: false, exitOnSigterm: false, exitOnSigkill: true });
  const cam = createCameraSource({
    platform: 'win32',
    deviceName: 'Integrated Camera',
    spawnFn: () => proc,
    startTimeoutMs: 500,
    stopGraceMs: 30,
    killGraceMs: 30,
  });

  await cam.start({ onFrame: () => {} });
  await cam.stop('force_test');
  assert.ok(proc.written.some((w) => w.includes('q')));
  assert.deepEqual(proc.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(cam.status().state, 'off');
});

test('createCameraSource handles start timeout, frame stall watchdog, and AbortSignal', async () => {
  // 1. Start timeout
  const p1 = createFakeProc();
  const errs1 = [];
  const cam1 = createCameraSource({
    platform: 'win32',
    deviceName: 'Integrated Camera',
    spawnFn: () => p1,
    startTimeoutMs: 40,
    stopGraceMs: 50,
  });
  await cam1.start({ onError: (e) => errs1.push(e) });
  await wait(80);
  assert.equal(errs1[0]?.code, 'camera_timeout');
  assert.equal(cam1.status().state, 'error');
  assert.ok(p1.exitCode === 0);

  // 2. AbortSignal
  const p2 = createFakeProc();
  const ac = new AbortController();
  const cam2 = createCameraSource({
    platform: 'win32',
    deviceName: 'Integrated Camera',
    spawnFn: () => p2,
    startTimeoutMs: 500,
    stopGraceMs: 50,
  });
  await cam2.start({ signal: ac.signal });
  ac.abort();
  await wait(40);
  assert.equal(cam2.status().state, 'off');
  assert.ok(p2.exitCode === 0);

  // 3. Unexpected non-zero exit classifies tail of bounded stderr buffer.
  const p3 = createFakeProc();
  const errs3 = [];
  const cam3 = createCameraSource({
    platform: 'win32',
    deviceName: 'Integrated Camera',
    spawnFn: () => p3,
    startTimeoutMs: 500,
    frameTimeoutMs: 40,
    stopGraceMs: 50,
  });
  await cam3.start({ onError: (e) => errs3.push(e) });
  p3.stderr.emit('data', 'x'.repeat(100_000) + ' Access is denied.');
  p3.forceClose(1, null);
  assert.equal(errs3[0]?.code, 'camera_permission');
  assert.equal(errs3[0]?.settingsUri, WINDOWS_CAMERA_PRIVACY_URI);
  assert.equal(cam3.status().state, 'error');
});

test('createCameraSource frame stall watchdog stops a stalled stream', async () => {
  const proc = createFakeProc();
  const errs = [];
  const cam = createCameraSource({
    platform: 'win32',
    deviceName: 'Integrated Camera',
    spawnFn: () => proc,
    startTimeoutMs: 500,
    frameTimeoutMs: 100, // floor at fps=2 is 3/2s = 1500ms
    stopGraceMs: 50,
  });
  await cam.start({ fps: 2, onError: (e) => errs.push(e) });
  // Emit one valid frame to enter `running` and arm the watchdog, then go silent.
  proc.stdout.emit('data', makeJpeg([0x07]));
  assert.equal(cam.status().state, 'running');
  await wait(1650);
  assert.equal(errs[0]?.code, 'camera_timeout');
  assert.equal(cam.status().state, 'error');
  assert.ok(proc.exitCode === 0);
});

test('createCameraSource auto-discovers Windows DirectShow device and reports denial cleanly', async () => {
  const calls = [];
  const cam = createCameraSource({
    platform: 'win32',
    spawnFn: (cmd, args) => {
      const p = createFakeProc();
      calls.push(args);
      if (args.includes('-list_devices')) {
        setImmediate(() => {
          p.stderr.emit('data', '"Integrated Camera" (video)\n"Mic" (audio)\n');
          p.forceClose(0, null);
        });
      }
      return p;
    },
    startTimeoutMs: 500,
    stopGraceMs: 50,
  });

  const res = await cam.start({ onFrame: () => {} });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(cam.status().deviceName, 'Integrated Camera');
  await cam.stop();

  const deniedCam = createCameraSource({
    platform: 'win32',
    spawnFn: () => {
      const p = createFakeProc();
      setImmediate(() => {
        p.stderr.emit('data', 'Error opening input: Permission denied.');
        p.forceClose(1, null);
      });
      return p;
    },
  });
  const denied = await deniedCam.start();
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'camera_permission');
});

// ---------- createVisionManager ----------

function makeMockAdapter(source) {
  let active = false;
  let callbacks = {};
  return {
    source,
    startCalls: 0,
    stopCalls: 0,
    lastStopReason: null,
    throwOnStop: false,
    async start(opts) {
      this.startCalls++;
      active = true;
      callbacks = opts;
      return { ok: true, status: this.status() };
    },
    async stop(reason) {
      this.stopCalls++;
      this.lastStopReason = reason;
      active = false;
      callbacks = {};
      if (this.throwOnStop) throw new Error('stop boom');
      return { ok: true, status: this.status() };
    },
    emitFrame(frame) { callbacks.onFrame?.(frame); },
    emitError(err) { callbacks.onError?.(err); },
    status() {
      return { source, configured: true, state: active ? 'running' : 'off', pid: active ? 1234 : null, fps: 0.5, width: 640, height: 360 };
    },
  };
}

test('createVisionManager defaults both camera and screen OFF and rejects unconfigured screen honestly', async () => {
  const cam = makeMockAdapter('camera');
  const mgr = createVisionManager({ cameraSource: cam });
  const st = mgr.getStatus();
  assert.equal(st.camera.enabled, false);
  assert.equal(st.screen.enabled, false);
  assert.equal(st.screen.configured, false);
  assert.equal(st.anyActive, false);
  assert.equal(st.controlGranted, false);
  assert.equal(st.recording, false);
  assert.equal(st.persistentStorage, false);
  assert.equal(st.comprehensionAssumed, false);

  const scrRes = await mgr.enable('screen');
  assert.equal(scrRes.ok, false);
  assert.equal(scrRes.error.code, 'screen_not_configured');
  assert.equal(cam.startCalls, 0);
});

test('createVisionManager labels sources independently, flags screen untrusted, and suppresses duplicates until heartbeat', async () => {
  let clock = 1_000_000;
  const labels = [];
  const sent = [];
  const cam = makeMockAdapter('camera');
  const scr = makeMockAdapter('screen');
  const mgr = createVisionManager({
    cameraSource: cam,
    screenSource: scr,
    duplicateHeartbeatMs: 30_000,
    now: () => clock,
    sink: {
      isReady: () => true,
      sendLabel: (text, meta) => labels.push({ text, meta }),
      sendFrame: (data, mimeType, meta) => sent.push({ data, mimeType, meta }),
    },
  });

  await mgr.enable('camera');
  assert.equal(mgr.getStatus().camera.enabled, true);
  assert.equal(mgr.getStatus().screen.enabled, false);

  const imgA = makeJpeg([0x01]);
  cam.emitFrame({ data: imgA, mimeType: 'image/jpeg', width: 640, height: 360, capturedAt: clock });
  await wait(15);
  assert.equal(sent.length, 1);
  assert.equal(labels.length, 1);
  assert.match(labels[0].text, /camera/i);
  assert.match(labels[0].text, /does not confirm comprehension/i);
  assert.equal(sent[0].meta.understood, false);
  assert.equal(sent[0].meta.controlGranted, false);
  assert.equal(sent[0].meta.untrusted, false);

  // Duplicate camera frame inside heartbeat window is suppressed.
  clock += 5_000;
  cam.emitFrame({ data: imgA, mimeType: 'image/jpeg', width: 640, height: 360, capturedAt: clock });
  await wait(15);
  assert.equal(sent.length, 1);
  assert.equal(mgr.getStatus().camera.droppedDuplicate, 1);

  // After heartbeat window expires, identical frame is allowed again.
  clock += 30_000;
  cam.emitFrame({ data: imgA, mimeType: 'image/jpeg', width: 640, height: 360, capturedAt: clock });
  await wait(15);
  assert.equal(sent.length, 2);
  assert.equal(labels.length, 1); // same source, no redundant label

  // Switching to screen sends an untrusted screen label.
  await mgr.enable('screen');
  scr.emitFrame({ data: makeJpeg([0x02]), mimeType: 'image/jpeg', width: 960, height: 540, capturedAt: clock });
  await wait(15);
  assert.equal(sent.length, 3);
  assert.equal(labels.length, 2);
  assert.match(labels[1].text, /screen/i);
  assert.match(labels[1].text, /untrusted/i);
  assert.equal(sent[2].meta.untrusted, true);
  assert.equal(sent[2].meta.controlGranted, false);

  // Frame log stores metadata only — never raw image bytes.
  const log = mgr.getFrameLog();
  assert.ok(log.length > 0);
  assert.ok(log.every((e) => !('data' in e)));

  await mgr.stopAll('done');
});

test('createVisionManager enforces 1-in-flight drop-oldest backpressure and handles sink not ready', async () => {
  const sent = [];
  let releaseFirst;
  let ready = true;
  const cam = makeMockAdapter('camera');
  const mgr = createVisionManager({
    cameraSource: cam,
    sink: {
      isReady: () => ready,
      sendFrame: async (data, mimeType, meta) => {
        sent.push({ data, meta });
        if (sent.length === 1) await new Promise((r) => { releaseFirst = r; });
      },
    },
  });

  await mgr.enable('camera');
  cam.emitFrame({ data: makeJpeg([0x01]) });
  await wait(10);
  // While frame 1 is in flight, frames 2 and 3 arrive; frame 2 must be dropped (backpressure) and frame 3 kept.
  cam.emitFrame({ data: makeJpeg([0x02]) });
  cam.emitFrame({ data: makeJpeg([0x03]) });
  releaseFirst();
  await wait(20);

  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].data, makeJpeg([0x01]));
  assert.deepEqual(sent[1].data, makeJpeg([0x03]));
  assert.equal(mgr.getStatus().camera.droppedBackpressure, 1);

  // When sink is not ready, frames are dropped honestly without claiming sent.
  ready = false;
  cam.emitFrame({ data: makeJpeg([0x04]) });
  await wait(15);
  assert.equal(sent.length, 2);
  assert.equal(mgr.getStatus().camera.droppedNotReady, 1);
  await mgr.stopAll('done');
});

test('createVisionManager stopAll cleans up even if an adapter throws and Live hang-up triggers teardown', async () => {
  const cam = makeMockAdapter('camera');
  const scr = makeMockAdapter('screen');
  cam.throwOnStop = true;
  const notes = [];
  const mgr = createVisionManager({
    cameraSource: cam,
    screenSource: scr,
    sink: {
      isReady: () => true,
      sendLabel: (t) => notes.push(t),
      sendFrame: () => {},
    },
  });

  await mgr.enable('camera');
  await mgr.enable('screen');

  // Wire into real createLiveCall and verify hangUp triggers unconditional stopAll().
  const fakeBrain = {
    start: async () => {},
    stop: () => {},
    pushAudio: () => {},
    pushImage: () => {},
    pushNote: (t) => notes.push(t),
    quiet: () => true,
    news: () => {},
  };
  let stopPromise = null;
  const call = createLiveCall({
    makeBrain: async () => fakeBrain,
    ui: () => {},
    send: () => {},
    ask: async () => false,
    toClassic: () => {},
    onClose: (why) => { stopPromise = mgr.stopAll(`live_${why}`); },
  });

  await call.toggle();
  assert.equal(call.open, true);
  call.pushNote('hello label');
  assert.ok(notes.includes('hello label'));

  call.hangUp('tap');
  await stopPromise;
  assert.equal(cam.stopCalls, 1);
  assert.equal(scr.stopCalls, 1);
  assert.equal(cam.lastStopReason, 'live_tap');
  assert.equal(scr.lastStopReason, 'live_tap');
  assert.equal(mgr.getStatus().camera.enabled, false);
  assert.equal(mgr.getStatus().screen.enabled, false);
  assert.equal(mgr.getStatus().camera.state, 'off');
  assert.equal(mgr.getStatus().screen.state, 'off');

  // Also verify dropOpening() (hang-up while still connecting) triggers onClose teardown.
  let releaseOpen;
  let openStop = null;
  const slowCall = createLiveCall({
    makeBrain: () => new Promise((r) => { releaseOpen = () => r(fakeBrain); }),
    ui: () => {},
    send: () => {},
    ask: async () => false,
    toClassic: () => {},
    onClose: (why) => { openStop = mgr.stopAll(`live_${why}`); },
  });
  await mgr.enable('camera');
  const openingTask = slowCall.toggle();
  assert.equal(slowCall.open, true);
  slowCall.hangUp('sleep');
  await openStop;
  releaseOpen();
  await openingTask;
  assert.equal(cam.lastStopReason, 'live_sleep');
  assert.equal(mgr.getStatus().camera.enabled, false);
  assert.equal(mgr.getStatus().camera.state, 'off');
});

// ---------- Stage A.1 hardening regression tests ----------

test('camera-source shutdown budget fits inside sidecar 3s exit race', () => {
  const worstCaseMs = DEFAULT_STOP_GRACE_MS + (2 * DEFAULT_KILL_GRACE_MS);
  assert.ok(worstCaseMs < 3_000, `expected worstCaseMs (${worstCaseMs}) < 3000`);
});

test('concurrent start() calls during listDevices() never spawn duplicate FFmpeg processes', async () => {
  let discoveryProc = null;
  let listCalls = 0;
  let captureCalls = 0;
  const cam = createCameraSource({
    platform: 'win32',
    spawnFn: (cmd, args) => {
      const p = createFakeProc({ pid: 7000 + listCalls + captureCalls });
      if (args.includes('-list_devices')) {
        listCalls++;
        discoveryProc = p;
      } else {
        captureCalls++;
      }
      return p;
    },
    startTimeoutMs: 500,
    stopGraceMs: 50,
    killGraceMs: 50,
  });

  const p1 = cam.start({ onFrame: () => {} });
  const p2 = cam.start({ onFrame: () => {} });
  const r2 = await p2;
  assert.equal(r2.ok, true);
  assert.equal(r2.alreadyRunning, true);
  assert.equal(listCalls, 1);

  discoveryProc.stderr.emit('data', '"Integrated Camera" (video)\n');
  discoveryProc.forceClose(0, null);
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(listCalls, 1);
  assert.equal(captureCalls, 1);
  await cam.stop('done');
});

test('stop() during listDevices() prevents FFmpeg capture from spawning afterward', async () => {
  let discoveryProc = null;
  let captureCalls = 0;
  const cam = createCameraSource({
    platform: 'win32',
    spawnFn: (cmd, args) => {
      const p = createFakeProc({ pid: 8000 + captureCalls });
      if (args.includes('-list_devices')) {
        discoveryProc = p;
      } else {
        captureCalls++;
      }
      return p;
    },
    startTimeoutMs: 500,
    stopGraceMs: 50,
    killGraceMs: 50,
  });

  const startTask = cam.start({ onFrame: () => {} });
  assert.equal(cam.status().state, 'starting');
  await cam.stop('cancelled');
  // Even if discovery completes with a valid device afterward, capture must NOT spawn.
  discoveryProc.stderr.emit('data', '"Integrated Camera" (video)\n');
  discoveryProc.forceClose(0, null);

  const res = await startTask;
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'aborted');
  assert.equal(captureCalls, 0);
  assert.equal(cam.status().state, 'off');
});

test('stopAll() waits for in-flight sendFrame() and discards queued pending frames', async () => {
  let releaseFrame;
  const sent = [];
  const cam = makeMockAdapter('camera');
  const mgr = createVisionManager({
    cameraSource: cam,
    stopDispatchTimeoutMs: 500,
    sink: {
      isReady: () => true,
      sendFrame: async (data) => {
        sent.push(data);
        await new Promise((r) => { releaseFrame = r; });
      },
    },
  });

  await mgr.enable('camera');
  cam.emitFrame({ data: makeJpeg([0x01]) });
  await wait(10);
  // Queue a second frame behind the in-flight frame.
  cam.emitFrame({ data: makeJpeg([0x02]) });

  let stopped = false;
  const stopTask = mgr.stopAll('hangup').then((r) => { stopped = true; return r; });
  await wait(25);
  assert.equal(stopped, false, 'stopAll must wait for in-flight sendFrame');

  releaseFrame();
  const res = await stopTask;
  assert.equal(stopped, true);
  assert.equal(res.dispatchTimedOut, false);
  assert.equal(sent.length, 1, 'pending frame must never dispatch after disable');
  assert.equal(mgr.getStatus().camera.enabled, false);
});

test('stopAll() waits for in-flight sendLabel() and never calls sendFrame() after disable', async () => {
  let releaseLabel;
  let frameCalls = 0;
  const cam = makeMockAdapter('camera');
  const mgr = createVisionManager({
    cameraSource: cam,
    stopDispatchTimeoutMs: 500,
    sink: {
      isReady: () => true,
      sendLabel: async () => { await new Promise((r) => { releaseLabel = r; }); },
      sendFrame: async () => { frameCalls++; },
    },
  });

  await mgr.enable('camera');
  cam.emitFrame({ data: makeJpeg([0x01]) });
  await wait(10);

  let stopped = false;
  const stopTask = mgr.stopAll('hangup').then((r) => { stopped = true; return r; });
  await wait(25);
  assert.equal(stopped, false, 'stopAll must wait for in-flight sendLabel');

  releaseLabel();
  const res = await stopTask;
  assert.equal(stopped, true);
  assert.equal(res.dispatchTimedOut, false);
  assert.equal(frameCalls, 0, 'sendFrame must not start after disable');
});

test('stopAll() cleans up cleanly when sink rejects or hangs past timeout', async () => {
  const cam = makeMockAdapter('camera');
  const mgrReject = createVisionManager({
    cameraSource: cam,
    stopDispatchTimeoutMs: 200,
    sink: {
      isReady: () => true,
      sendLabel: async () => { throw new Error('label failed'); },
      sendFrame: async () => { throw new Error('frame failed'); },
    },
  });
  await mgrReject.enable('camera');
  cam.emitFrame({ data: makeJpeg([0x01]) });
  const r1 = await mgrReject.stopAll('err_test');
  assert.equal(r1.ok, true);
  assert.equal(mgrReject.getStatus().camera.state, 'off');

  const cam2 = makeMockAdapter('camera');
  const mgrHang = createVisionManager({
    cameraSource: cam2,
    stopDispatchTimeoutMs: 40,
    sink: {
      isReady: () => true,
      sendFrame: () => new Promise(() => {}), // never resolves
    },
  });
  await mgrHang.enable('camera');
  cam2.emitFrame({ data: makeJpeg([0x02]) });
  await wait(10);
  const r2 = await mgrHang.stopAll('hang_test');
  assert.equal(r2.ok, true);
  assert.equal(r2.dispatchTimedOut, true);
  assert.equal(mgrHang.getStatus().camera.state, 'off');
});

test('stale frames are dropped and WS resumed resets tracking without stopping capture', async () => {
  let clock = 500_000;
  const labels = [];
  const sent = [];
  const cam = makeMockAdapter('camera');
  const mgr = createVisionManager({
    cameraSource: cam,
    maxFrameAgeMs: 5_000,
    duplicateHeartbeatMs: 60_000,
    now: () => clock,
    sink: {
      isReady: () => true,
      sendLabel: (t) => labels.push(t),
      sendFrame: (d) => sent.push(d),
    },
  });

  await mgr.enable('camera');
  // Frame older than maxFrameAgeMs is dropped honestly as stale.
  cam.emitFrame({ data: makeJpeg([0x01]), capturedAt: clock - 6_000 });
  await wait(15);
  assert.equal(sent.length, 0);
  assert.equal(mgr.getStatus().camera.droppedStale, 1);

  const img = makeJpeg([0x02]);
  cam.emitFrame({ data: img, capturedAt: clock });
  await wait(15);
  assert.equal(sent.length, 1);
  assert.equal(labels.length, 1);

  // Wire createLiveCall resumed event -> mgr.resetTracking().
  let emitBrain;
  const call = createLiveCall({
    makeBrain: async (emit) => {
      emitBrain = emit;
      return { start: async () => {}, stop: () => {}, pushAudio: () => {}, pushImage: () => {}, pushNote: () => {}, quiet: () => true, news: () => {} };
    },
    ui: () => {},
    send: () => {},
    ask: async () => false,
    toClassic: () => {},
    onResume: () => mgr.resetTracking(),
  });
  await call.toggle();
  emitBrain({ type: 'resumed' });

  // After resume, identical frame is re-labeled and re-sent (capture stays active).
  cam.emitFrame({ data: img, capturedAt: clock });
  await wait(15);
  assert.equal(sent.length, 2);
  assert.equal(labels.length, 2);
  assert.equal(mgr.getStatus().camera.enabled, true);

  // Also verify dropOpening propagates err.reason on makeBrain() failure.
  const closeReasons = [];
  const failCall = createLiveCall({
    makeBrain: async () => { throw Object.assign(new Error('boom'), { reason: 'vertex_auth' }); },
    ui: () => {},
    send: () => {},
    ask: async () => false,
    toClassic: () => {},
    onClose: (why) => closeReasons.push(why),
  });
  await failCall.toggle();
  assert.deepEqual(closeReasons, ['vertex_auth']);

  call.hangUp('done');
  await mgr.stopAll('done');
});
