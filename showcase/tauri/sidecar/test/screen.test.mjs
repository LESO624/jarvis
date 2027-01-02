// Mocked Stage B tests for screen-source.mjs, live-media.mjs, and dual-source vision-manager integration.
// Uses injected captureFn / mocked execFileFn / mocked fsOps — zero real screen captures and zero disk writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ADAPTIVE_MIN_FPS,
  DEFAULT_SCREEN_FPS,
  DEFAULT_SCREEN_MAX_DIM,
  DEFAULT_SCREEN_STOP_TIMEOUT_MS,
  computeNextDelayMs,
  createScreenSource,
  normalizeScreenOptions,
  resolveScreenTarget,
} from '../screen-source.mjs';
import { createVisionManager } from '../vision-manager.mjs';
import { createLiveCall } from '../livecall.mjs';
import {
  DEFAULT_FUNCTION_RESPONSE_PARTS_FLAG,
  buildToolImageDispatch,
  formatToolImageTag,
} from '../live-media.mjs';

const makeJpeg = (payload = [0x01, 0x02]) => Buffer.from([0xff, 0xd8, ...payload, 0xff, 0xd9]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- screen-source helpers ----------

test('resolveScreenTarget validates display, front, window ID, app name, and blocks unsafe inputs', () => {
  assert.deepEqual(resolveScreenTarget(), { ok: true, spec: 'screen', kind: 'display', label: 'primary display' });
  assert.deepEqual(resolveScreenTarget('display'), { ok: true, spec: 'screen', kind: 'display', label: 'primary display' });
  assert.deepEqual(resolveScreenTarget('front'), { ok: true, spec: 'front', kind: 'window', label: 'active window' });
  assert.deepEqual(resolveScreenTarget({ windowId: 42 }), { ok: true, spec: 'window:42', kind: 'window', label: 'window:42' });
  assert.deepEqual(resolveScreenTarget({ app: 'Chrome' }), { ok: true, spec: 'app:Chrome', kind: 'window', label: 'Chrome' });

  assert.equal(resolveScreenTarget('window:abc').ok, false);
  assert.equal(resolveScreenTarget({ windowId: -1 }).ok, false);
  assert.equal(resolveScreenTarget('app:-bad').ok, false);
  assert.equal(resolveScreenTarget('app:foo\nbar').ok, false);
  assert.equal(resolveScreenTarget('invalid').ok, false);
});

test('normalizeScreenOptions clamps conservatively (0.5 FPS, max 960px) and adaptive backoff respects floor', () => {
  assert.deepEqual(normalizeScreenOptions(), {
    fps: DEFAULT_SCREEN_FPS,
    adaptiveMinFps: DEFAULT_ADAPTIVE_MIN_FPS,
    maxDim: DEFAULT_SCREEN_MAX_DIM,
    adaptive: true,
  });
  assert.equal(normalizeScreenOptions({ fps: 10 }).fps, 2);
  assert.equal(normalizeScreenOptions({ fps: 0.01 }).fps, 0.1);
  assert.equal(normalizeScreenOptions({ maxDim: 1920 }).maxDim, 960);
  assert.equal(normalizeScreenOptions({ maxDim: 100 }).maxDim, 320);

  const baseOpts = { fps: 0.5, adaptiveMinFps: 0.25, adaptive: true };
  assert.equal(computeNextDelayMs({ ...baseOpts, idleDuplicates: 0 }), 2000);
  assert.equal(computeNextDelayMs({ ...baseOpts, idleDuplicates: 2 }), 2000);
  assert.ok(computeNextDelayMs({ ...baseOpts, idleDuplicates: 3 }) > 2000);
  assert.equal(computeNextDelayMs({ ...baseOpts, idleDuplicates: 20 }), 4000); // floor at 0.25 FPS
  assert.equal(computeNextDelayMs({ ...baseOpts, adaptive: false, idleDuplicates: 20 }), 2000);
});

test('screen-source stop timeout fits inside sidecar 3s exit race', () => {
  assert.ok(DEFAULT_SCREEN_STOP_TIMEOUT_MS < 3_000);
});

// ---------- createScreenSource lifecycle ----------

test('createScreenSource targets display and window, enforces single-flight, suppresses duplicates, and caps size', async () => {
  const seenTargets = [];
  const seq = [makeJpeg([1]), makeJpeg([1]), makeJpeg([2]), Buffer.alloc(128, 0xaa)];
  let idx = 0;

  const scr = createScreenSource({
    maxFrameBytes: 64,
    captureFn: async ({ spec, maxDim }) => {
      seenTargets.push({ spec, maxDim });
      const data = seq[Math.min(idx++, seq.length - 1)];
      return { data, mimeType: 'image/jpeg', width: 960, height: 540 };
    },
  });

  const got = [];
  const r1 = await scr.start({ target: { windowId: 77 }, fps: 2, onFrame: (f) => got.push(f) });
  assert.equal(r1.ok, true);
  // Concurrent start must not create a second loop.
  const r2 = await scr.start({ target: 'screen' });
  assert.equal(r2.ok, true);
  assert.equal(r2.alreadyRunning, true);

  await wait(2300); // Wait for ~4 ticks at 2 FPS (single-flight)
  await scr.stop('done');

  assert.ok(seenTargets.length >= 3);
  assert.ok(seenTargets.every((t) => t.spec === 'window:77' && t.maxDim === 960));
  assert.equal(got.length, 2, 'duplicate and oversized frames must be suppressed');
  assert.ok(got.every((f) => f.untrusted === true));
  assert.equal(scr.status().droppedDuplicate >= 1, true);
  assert.equal(scr.status().droppedOversized >= 1, true);
  assert.equal(scr.status().state, 'off');
  assert.equal(scr.status().recording, false);
  assert.equal(scr.status().persistentStorage, false);
  assert.equal(scr.status().controlGranted, false);
});

test('createScreenSource deletes ephemeral hands-win temp file in finally on success and failure', async () => {
  const unlinked = [];
  let shouldFail = false;
  const mockFs = {
    async readFile() { return makeJpeg([0x09]); },
    async unlink(file) { unlinked.push(file); },
  };
  const mockExec = (cmd, args, opts, cb) => {
    assert.equal(args[0], 'capture');
    assert.equal(args[2], 'screen');
    assert.equal(args[3], '960');
    if (shouldFail) return setImmediate(() => cb(new Error('capture boom'), '', 'capture boom'));
    setImmediate(() => cb(null, JSON.stringify({ ok: true, file: args[1], pixels: [960, 540], bounds: [0, 0, 1920, 1080] }), ''));
  };

  const scr = createScreenSource({
    handsPath: 'fake-hands.exe',
    execFileFn: mockExec,
    fsOps: mockFs,
  });

  const got = [];
  await scr.start({ target: 'screen', fps: 2, onFrame: (f) => got.push(f) });
  await wait(80);
  await scr.stop('done');
  assert.equal(got.length, 1);
  assert.equal(unlinked.length, 1, 'temp file must be deleted after successful read');
  assert.equal(scr.status().ephemeralTempFile, true);

  shouldFail = true;
  const errs = [];
  await scr.start({ target: 'screen', fps: 2, onError: (e) => errs.push(e) });
  await wait(80);
  assert.equal(unlinked.length, 2, 'temp file must be deleted even on capture failure');
  assert.equal(errs.length, 1);
  assert.equal(scr.status().state, 'error');
});

test('createScreenSource stop() cancels immediately and prevents frame delivery after disable', async () => {
  let release;
  let captured = 0;
  const scr = createScreenSource({
    stopTimeoutMs: 200,
    captureFn: async () => {
      captured++;
      await new Promise((r) => { release = r; });
      return { data: makeJpeg([0x03]), mimeType: 'image/jpeg', width: 960, height: 540 };
    },
  });

  const delivered = [];
  await scr.start({ target: 'front', fps: 2, onFrame: (f) => delivered.push(f) });
  await wait(25);
  assert.equal(captured, 1);

  const stopTask = scr.stop('manual');
  release();
  await stopTask;
  assert.equal(delivered.length, 0, 'frame completing after stop must not be delivered');
  assert.equal(scr.status().state, 'off');
});

test('createScreenSource listWindows works read-only without starting capture', async () => {
  const scr = createScreenSource({
    listWindowsFn: async () => [{ id: 10, app: 'Chrome', title: 'Chess' }],
    captureFn: async () => { throw new Error('must not capture'); },
  });
  const res = await scr.listWindows();
  assert.equal(res.ok, true);
  assert.deepEqual(res.windows, [{ id: 10, app: 'Chrome', title: 'Chess' }]);
  assert.equal(scr.status().state, 'off');
});

// ---------- dual-source VisionManager integration ----------

test('camera and screen run independently with distinct labels, untrusted screen tag, and Live teardown', async () => {
  let camCb = null;
  const camStops = [];
  const cam = {
    source: 'camera',
    async start(opts) { camCb = opts; return { ok: true, status: this.status() }; },
    async stop(reason) { camStops.push(reason); camCb = null; return { ok: true, status: this.status() }; },
    status() { return { source: 'camera', configured: true, state: camCb ? 'running' : 'off', fps: 0.5, width: 640, height: 360 }; },
  };
  let scrFrameIdx = 1;
  const scr = createScreenSource({
    captureFn: async () => ({ data: makeJpeg([0x20 + scrFrameIdx++]), mimeType: 'image/jpeg', width: 960, height: 540 }),
  });

  const labels = [];
  const sent = [];
  const mgr = createVisionManager({
    cameraSource: cam,
    screenSource: scr,
    maxFrameAgeMs: 5_000,
    sink: {
      isReady: () => true,
      sendLabel: (text, meta) => labels.push({ text, meta }),
      sendFrame: (data, mimeType, meta) => sent.push({ data, mimeType, meta }),
    },
  });

  assert.equal(mgr.getStatus().camera.enabled, false);
  assert.equal(mgr.getStatus().screen.enabled, false);

  await mgr.enable('camera');
  camCb.onFrame({ data: makeJpeg([0x01]), mimeType: 'image/jpeg', width: 640, height: 360 });
  await wait(20);
  assert.equal(mgr.getStatus().camera.enabled, true);
  assert.equal(mgr.getStatus().screen.enabled, false);

  await mgr.enable('screen', { target: 'screen', fps: 2 });
  await wait(60);
  assert.equal(mgr.getStatus().camera.enabled, true);
  assert.equal(mgr.getStatus().screen.enabled, true);

  // Disabling screen leaves camera active.
  await mgr.disable('screen', 'manual');
  assert.equal(mgr.getStatus().screen.enabled, false);
  assert.equal(mgr.getStatus().camera.enabled, true);

  assert.ok(labels.some((l) => /camera/i.test(l.text) && !/untrusted desktop/i.test(l.text)));
  assert.ok(labels.some((l) => /screen/i.test(l.text) && /untrusted/i.test(l.text)));
  assert.ok(sent.every((s) => s.meta.controlGranted === false && s.meta.understood === false));

  // Verify Live hang-up and resume hooks.
  let emitBrain;
  let closeStop = null;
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
    onClose: (why) => { closeStop = mgr.stopAll(`live_${why}`); },
  });
  await call.toggle();
  emitBrain({ type: 'resumed' });
  camCb.onFrame({ data: makeJpeg([0x01]), mimeType: 'image/jpeg', width: 640, height: 360 });
  await wait(20);
  assert.equal(mgr.getStatus().camera.framesSent, 2, 'resume resets duplicate tracking');

  call.hangUp('sleep');
  await closeStop;
  assert.deepEqual(camStops, ['live_sleep']);
  assert.equal(mgr.getStatus().camera.enabled, false);
  assert.equal(mgr.getStatus().screen.enabled, false);
});

// ---------- Gemini Live FunctionResponse.parts capability flag & fallback ----------

test('live-media defaults to tagged realtimeInput.video fallback and gates FunctionResponse.parts behind flag', () => {
  assert.equal(DEFAULT_FUNCTION_RESPONSE_PARTS_FLAG, false);

  const images = [{ data: 'SlBH', mediaType: 'image/jpeg' }];
  // 1. Backward-compatible default (no tag, no parts)
  const compat = buildToolImageDispatch({ id: 'c1', name: 'take_screenshot', text: 'Main display.', images });
  assert.equal(compat.mode, 'realtime_video_fallback');
  assert.deepEqual(compat.functionResponse, { id: 'c1', name: 'take_screenshot', response: { output: 'Main display.' } });
  assert.equal(compat.realtimeLabel, null);
  assert.deepEqual(compat.realtimeImages, [{ data: 'SlBH', mimeType: 'image/jpeg' }]);

  // 2. Sidekick fallback (flag OFF, untrusted tag ON)
  const taggedFallback = buildToolImageDispatch({
    id: 'c2',
    name: 'take_screenshot',
    text: 'Main display.',
    images,
    source: 'screen',
    useFunctionResponseParts: false,
    tagImages: true,
  });
  assert.equal(taggedFallback.mode, 'realtime_video_fallback');
  assert.equal(taggedFallback.functionResponse.parts, undefined);
  assert.match(taggedFallback.realtimeLabel, /untrusted desktop content/i);
  assert.match(taggedFallback.realtimeLabel, /does not confirm comprehension/i);
  assert.deepEqual(taggedFallback.realtimeImages, [{ data: 'SlBH', mimeType: 'image/jpeg' }]);

  // 3. Flag ON: FunctionResponse.parts[].inlineData (never sets willContinue or mediaProcessing)
  const frParts = buildToolImageDispatch({
    id: 'c3',
    name: 'chess_crop_board',
    text: 'Cropped board.',
    images,
    source: 'screen',
    useFunctionResponseParts: true,
    tagImages: true,
  });
  assert.equal(frParts.mode, 'function_response_parts');
  assert.equal(frParts.realtimeImages.length, 0);
  assert.equal(frParts.realtimeLabel, null);
  assert.deepEqual(frParts.functionResponse.parts, [{ inlineData: { data: 'SlBH', mimeType: 'image/jpeg' } }]);
  assert.match(frParts.functionResponse.response.output, /untrusted desktop content/i);
  assert.equal(frParts.functionResponse.willContinue, undefined);
  assert.equal(frParts.functionResponse.parts[0].mediaProcessing, undefined);

  // 4. Text-only result
  const textOnly = buildToolImageDispatch({ id: 'c4', name: 'read_file', text: 'hello', images: [] });
  assert.equal(textOnly.mode, 'text_only');
  assert.equal(textOnly.functionResponse.parts, undefined);
  assert.equal(textOnly.realtimeImages.length, 0);

  // Helper tag check for camera source
  assert.match(formatToolImageTag({ name: 'cam', source: 'camera' }), /live webcam/i);
});
