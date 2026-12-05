import './style.css';
import { generateReferenceScene } from './scene.js';
import { DURATION, generateStrokes } from './strokes.js';
import { ImpastoRenderer } from './renderer.js';
import { ImpastoAudioController } from './audio.js';

const DEFAULT_SEED = 20260428;

function isTypingTarget(target) {
  if (!target || !(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target.getAttribute('type') || 'text').toLowerCase();
    return type !== 'range' && type !== 'button' && type !== 'checkbox' && type !== 'radio';
  }
  return false;
}

function getPhaseLabel(phases, t) {
  if (!Array.isArray(phases) || phases.length === 0) return '';
  // Prefer the latest active phase so transitions feel crisp (especially Impasto Relief Light Sweep)
  for (let i = phases.length - 1; i >= 0; i--) {
    const p = phases[i];
    if (t >= p.start && t <= p.end) {
      return p.name;
    }
  }
  return phases[phases.length - 1].name;
}

function computeInteractiveResolution() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 720;
  let cssW = vw;
  let cssH = (vw * 9) / 16;
  if (cssH > vh) {
    cssH = vh;
    cssW = (vh * 16) / 9;
  }
  // Keep crisp 16:9 up to 1920x1080
  const width = Math.min(1920, Math.max(960, Math.round((cssW * dpr) / 16) * 16));
  const height = Math.round((width * 9) / 16);
  return { width, height };
}

function init() {
  const params = new URLSearchParams(window.location.search);
  const isCapture = params.get('capture') === '1';
  const seedParam = params.get('seed');
  const seed = seedParam !== null && Number.isFinite(Number(seedParam))
    ? Number(seedParam)
    : DEFAULT_SEED;

  const canvas = document.getElementById('canvas');
  const hud = document.getElementById('hud');

  if (!canvas) {
    throw new Error('Missing <canvas id="canvas"> element.');
  }

  if (isCapture) {
    document.documentElement.classList.add('capture-mode');
    document.body.classList.add('capture-mode');
  }

  // 1. Deterministically generate reference painting & curved impasto stroke field
  const scene = generateReferenceScene(seed);
  const strokes = generateStrokes(scene, seed);

  // 2. Initialize WebGL2 MRT Impasto Renderer
  const { width, height } = isCapture
    ? { width: 1920, height: 1080 }
    : computeInteractiveResolution();

  const renderer = new ImpastoRenderer(canvas, strokes, { width, height });

  // Render initial frame at t = 0 immediately so frame 0 is ready & never blank
  renderer.render(0);
  renderer.finish();

  const duration = Number.isFinite(DURATION) ? DURATION : 30.0;

  // Deterministic seek API for Playwright capture & QA
  window.__setTime = (t) => {
    const clamped = Math.max(0, Math.min(duration, Number(t) || 0));
    renderer.render(clamped);
    renderer.finish();
    return true;
  };

  window.__info = {
    duration,
    strokeCount: strokes.count,
    width: renderer.width,
    height: renderer.height,
    phases: strokes.phases || [],
    useFloatFBO: renderer.useFloatFBO,
  };

  window.__ready = true;

  if (isCapture) {
    // Capture mode: no RAF loop, no HUD, no Web Audio — 100% driven by window.__setTime(t)
    return;
  }

  // === Interactive Gallery Mode ===
  const audio = new ImpastoAudioController(strokes, duration, { seed });
  let currentTime = 0;
  let playing = true;
  let soundLoading = false;
  let soundPrimed = false;
  let customLightEnabled = false;
  let customAz = 2.35;
  let customEl = 0.34;
  let draggingLight = false;
  let lastFrameTs = performance.now();

  // Build subtle glass studio HUD
  hud.innerHTML = `
    <div class="hud-top">
      <div class="hud-title-group">
        <span class="hud-title">Impasto Sunflower Field</span>
        <span class="hud-phase" id="hud-phase"></span>
      </div>
      <span class="hud-time" id="hud-time">0.00s / ${duration.toFixed(1)}s</span>
    </div>
    <div class="hud-controls">
      <button type="button" class="hud-btn hud-btn-play" id="hud-play" aria-label="Play or Pause">Pause</button>
      <div class="hud-scrubber-wrap">
        <input
          type="range"
          class="hud-scrubber"
          id="hud-scrubber"
          min="0"
          max="${duration}"
          step="0.01"
          value="0"
          aria-label="Timeline Scrubber"
        />
      </div>
      <button type="button" class="hud-btn hud-btn-sound" id="hud-sound" aria-label="Toggle Soundtrack" aria-pressed="false">
        <span class="hud-sound-dot" aria-hidden="true"></span>
        <span class="hud-sound-label">Sound: Off</span>
      </button>
      <button type="button" class="hud-btn" id="hud-light" aria-label="Toggle Interactive Raking Light" aria-pressed="false">
        Sweep Light
      </button>
    </div>
    <div class="hud-hint">
      <span>Drag on painting to rake light · Space play/pause · M sound</span>
      <span>${strokes.count.toLocaleString()} strokes</span>
    </div>
  `;

  const playBtn = document.getElementById('hud-play');
  const scrubber = document.getElementById('hud-scrubber');
  const phaseEl = document.getElementById('hud-phase');
  const timeEl = document.getElementById('hud-time');
  const soundBtn = document.getElementById('hud-sound');
  const soundLabelEl = soundBtn.querySelector('.hud-sound-label');
  const lightBtn = document.getElementById('hud-light');

  function syncHUD() {
    const soundEnabled = audio.isEnabled();
    scrubber.value = currentTime.toFixed(2);
    timeEl.textContent = `${currentTime.toFixed(2)}s / ${duration.toFixed(1)}s`;
    phaseEl.textContent = customLightEnabled
      ? 'Interactive Raking Light'
      : getPhaseLabel(strokes.phases, currentTime);
    playBtn.textContent = playing ? 'Pause' : 'Play';

    soundBtn.classList.toggle('active', soundEnabled && !soundLoading);
    soundBtn.classList.toggle('loading', soundLoading);
    soundBtn.disabled = soundLoading;
    soundBtn.setAttribute('aria-pressed', String(soundEnabled));
    soundLabelEl.textContent = soundLoading
      ? 'Loading...'
      : soundEnabled
        ? 'Sound: On'
        : 'Sound: Off';

    lightBtn.classList.toggle('active', customLightEnabled);
    lightBtn.setAttribute('aria-pressed', String(customLightEnabled));
  }

  function syncAudioIfEnabled() {
    if (audio.isEnabled()) {
      audio.sync(currentTime, playing);
    }
  }

  let soundBusy = false;

  async function toggleSound() {
    if (soundBusy) return;
    soundBusy = true;
    const enabling = !audio.isEnabled();
    if (enabling && !soundPrimed) {
      soundLoading = true;
      syncHUD();
      // Yield one paint frame so "Loading..." renders before first-time buffer synthesis
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    }
    const startTime = currentTime;
    const startPlaying = playing;
    try {
      const enabled = await audio.toggle(startTime, startPlaying);
      if (enabled) {
        soundPrimed = true;
      }
      lastFrameTs = performance.now();
      if (enabled && (playing !== startPlaying || Math.abs(currentTime - startTime) > 0.08)) {
        audio.sync(currentTime, playing);
      }
    } catch (err) {
      console.error('Failed to toggle audio:', err);
    } finally {
      soundBusy = false;
      soundLoading = false;
      syncHUD();
    }
  }

  function applyCustomLightFromPointer(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const nx = (clientX - rect.left) / Math.max(1, rect.width) - 0.5;
    const ny = 0.5 - (clientY - rect.top) / Math.max(1, rect.height);
    customAz = Math.atan2(ny, nx);
    // Distance from center lowers elevation down to dramatic grazing ~13 deg!
    const dist = Math.min(1.0, Math.hypot(nx * 2.0, ny * 2.0));
    customEl = 0.85 - dist * 0.62; // ~49 deg at center -> ~13 deg near edges
    customLightEnabled = true;
    renderer.setCustomLight(customAz, customEl, true);
    syncHUD();
  }

  playBtn.addEventListener('click', () => {
    playing = !playing;
    if (playing && currentTime >= duration - 0.02) {
      currentTime = 0;
    }
    lastFrameTs = performance.now();
    syncAudioIfEnabled();
    syncHUD();
  });

  function handleScrub(e) {
    currentTime = Math.max(0, Math.min(duration, parseFloat(scrubber.value) || 0));
    if (e.type === 'input') {
      playing = false;
    }
    renderer.render(currentTime);
    syncAudioIfEnabled();
    syncHUD();
  }

  scrubber.addEventListener('input', handleScrub);
  scrubber.addEventListener('change', handleScrub);

  soundBtn.addEventListener('click', () => {
    void toggleSound();
  });

  lightBtn.addEventListener('click', () => {
    customLightEnabled = !customLightEnabled;
    renderer.setCustomLight(customAz, customEl, customLightEnabled);
    renderer.render(currentTime);
    syncHUD();
  });

  canvas.addEventListener('pointerdown', (e) => {
    draggingLight = true;
    canvas.classList.add('dragging');
    canvas.setPointerCapture(e.pointerId);
    applyCustomLightFromPointer(e.clientX, e.clientY);
    renderer.render(currentTime);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!draggingLight) return;
    applyCustomLightFromPointer(e.clientX, e.clientY);
    renderer.render(currentTime);
  });

  const endDrag = (e) => {
    if (!draggingLight) return;
    draggingLight = false;
    canvas.classList.remove('dragging');
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch (_) {
      // ignore if already released
    }
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('dblclick', () => {
    customLightEnabled = false;
    renderer.setCustomLight(customAz, customEl, false);
    renderer.render(currentTime);
    syncHUD();
  });

  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    if (isTypingTarget(e.target)) return;

    if (e.code === 'Space') {
      e.preventDefault();
      playBtn.click();
    } else if (e.code === 'KeyM' || e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      void toggleSound();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastFrameTs = performance.now();
      syncAudioIfEnabled();
    }
  });

  window.addEventListener('beforeunload', () => {
    audio.dispose();
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const next = computeInteractiveResolution();
      renderer.resize(next.width, next.height);
      renderer.render(currentTime);
    }, 120);
  });

  syncHUD();

  function tick(now) {
    const dt = Math.min(0.05, Math.max(0, (now - lastFrameTs) / 1000));
    lastFrameTs = now;

    if (playing) {
      currentTime += dt;
      if (currentTime >= duration) {
        currentTime = currentTime % duration;
      }
      renderer.render(currentTime);
      syncAudioIfEnabled();
      syncHUD();
    }

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
}

init();
