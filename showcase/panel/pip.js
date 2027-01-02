// Floating Webcam PiP frontend (Stage F).
// Displays live in-memory MJPEG preview frames only — zero screenshots, zero recording, zero disk writes.
(() => {
  const invoke = window.__TAURI__?.core?.invoke;
  const send = (msg) => {
    if (invoke) invoke('sidecar_send', { msg }).catch(() => {});
  };
  const $ = (id) => document.getElementById(id);

  let state = {
    camera: { enabled: false, state: 'off', fps: 0.5, width: 640, height: 360, lastError: null },
    pip: { open: true, alwaysOnTop: true },
  };
  let hasFrame = false;

  const stateLabel = (cam) => {
    if (cam.lastError?.code === 'camera_permission') return 'Permission denied';
    if (cam.lastError?.code === 'camera_not_found' || cam.lastError?.code === 'ffmpeg_missing') return 'Camera unavailable';
    if (cam.state === 'error') return 'Startup failed';
    if (cam.state === 'starting') return 'Starting camera…';
    if (cam.state === 'stopping') return 'Stopping…';
    if (cam.state === 'running' || cam.enabled) return 'Camera live';
    return 'Camera off';
  };

  function render() {
    const cam = state.camera ?? {};
    const pip = state.pip ?? {};
    const on = Boolean(cam.enabled);
    const err = cam.lastError;
    const led = $('pip-led');
    led.classList.toggle('on', on && cam.state === 'running');
    led.classList.toggle('err', cam.state === 'error' || Boolean(err));

    const showImg = on && hasFrame && cam.state !== 'error';
    $('pip-img').hidden = !showImg;
    $('pip-status').hidden = showImg;
    $('pip-state-text').textContent = stateLabel(cam);

    const detail = $('pip-detail');
    if (err?.message && !showImg) {
      detail.textContent = err.message;
      detail.classList.add('bad');
      detail.hidden = false;
    } else if (on && !hasFrame && cam.state !== 'error') {
      detail.textContent = 'Waiting for first frame…';
      detail.classList.remove('bad');
      detail.hidden = false;
    } else {
      detail.hidden = true;
    }

    const meta = cam.state === 'running'
      ? `LIVE · ${cam.fps ?? 0.5} FPS · ${cam.width ?? 640}×${cam.height ?? 360}`
      : err ? 'Error · Not recording' : 'OFF · Not recording';
    $('pip-meta').textContent = meta;

    const btn = $('pip-toggle');
    btn.textContent = on ? 'Turn off' : 'Turn on';
    btn.classList.toggle('primary', !on);

    $('pip-top').setAttribute('aria-pressed', pip.alwaysOnTop !== false ? 'true' : 'false');
  }

  $('pip-toggle').addEventListener('click', () => {
    const next = !state.camera?.enabled;
    if (!next) { hasFrame = false; $('pip-img').removeAttribute('src'); }
    send({ type: 'pip_camera', on: next });
  });

  $('pip-top').addEventListener('click', () => {
    send({ type: 'pip_top', on: !(state.pip?.alwaysOnTop !== false) });
  });

  $('pip-close').addEventListener('click', () => {
    hasFrame = false;
    $('pip-img').removeAttribute('src');
    send({ type: 'pip_close_request', why: 'button' });
  });

  $('pip-drag').addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    if (invoke) invoke('drag_window').catch(() => {});
  });

  window.__pip = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'state' && msg.state) {
      state = msg.state;
      if (!state.camera?.enabled) {
        hasFrame = false;
        $('pip-img').removeAttribute('src');
      }
      render();
      return;
    }
    if (msg.kind === 'frame' && msg.data && state.camera?.enabled) {
      const mime = msg.mimeType || 'image/jpeg';
      $('pip-img').src = `data:${mime};base64,${msg.data}`;
      hasFrame = true;
      render();
    }
  };

  render();
  send({ type: 'pip_ready' });
})();
