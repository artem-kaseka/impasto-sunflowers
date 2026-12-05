/**
 * Interactive Browser Web Audio Controller for "Impasto Sunflower Field".
 *
 * - Lazily initializes AudioContext ONLY on explicit user gesture (enable()/toggle()).
 * - Zero autoplay warnings, zero overhead in headless `?capture=1` mode.
 * - Synthesizes the exact deterministic stereo soundtrack via `renderSoundtrackStereo`
 *   into a cached Web Audio `AudioBuffer`, with click-free 25ms gain ramps for
 *   enable/disable, play/pause, scrubbing, and 30.0s loop wrap-around.
 */

import { renderSoundtrackStereo } from './audio-core.js';

const RAMP_SEC = 0.025; // 25ms smooth anti-click gain ramp
const DRIFT_RESYNC_SEC = 0.16; // resync threshold on manual seek / scrub

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapTime(t, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  const x = Number.isFinite(t) ? t : 0;
  const m = x % duration;
  return m < 0 ? m + duration : m;
}

export class ImpastoAudioController {
  /**
   * @param {object} strokes - Stroke dataset from generateStrokes(scene, seed)
   * @param {number} [duration=30.0] - Timeline duration in seconds
   * @param {object} [options]
   * @param {number} [options.seed=20260428]
   * @param {number} [options.volume=0.92]
   */
  constructor(strokes, duration = 30.0, options = {}) {
    this._strokes = strokes;
    this._duration = Number.isFinite(duration) && duration > 0 ? duration : 30.0;
    this._seed = Number.isFinite(options.seed) ? options.seed : 20260428;
    this._volume = clamp(Number.isFinite(options.volume) ? options.volume : 0.92, 0, 1);

    this._ctx = null;
    this._masterGain = null;
    this._buffer = null;
    this._activeSource = null;
    this._activeSourceGain = null;

    this._enabled = false;
    this._isPlaying = false;
    this._anchorOffset = 0;
    this._anchorCtxTime = 0;
    this._disposed = false;
    this._stats = null;
  }

  /**
   * Lazily creates the AudioContext (only inside a user gesture) and synthesizes
   * the cached stereo AudioBuffer once.
   */
  _ensureReady() {
    if (this._disposed) return false;
    const AudioCtx =
      typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (!AudioCtx) return false;

    if (!this._ctx) {
      this._ctx = new AudioCtx();
      this._masterGain = this._ctx.createGain();
      this._masterGain.gain.setValueAtTime(this._volume, this._ctx.currentTime);
      this._masterGain.connect(this._ctx.destination);
    }

    if (!this._buffer) {
      const rendered = renderSoundtrackStereo(
        this._strokes,
        this._duration,
        this._ctx.sampleRate,
        this._seed
      );
      this._stats = rendered.stats;
      const buf = this._ctx.createBuffer(2, rendered.left.length, rendered.sampleRate);
      buf.copyToChannel(rendered.left, 0);
      buf.copyToChannel(rendered.right, 1);
      this._buffer = buf;
    }

    return true;
  }

  /**
   * Smoothly fades out and stops the currently playing source node (click-free 25ms ramp).
   */
  _stopActiveSource(immediate = false) {
    const src = this._activeSource;
    const gainNode = this._activeSourceGain;
    this._activeSource = null;
    this._activeSourceGain = null;
    this._isPlaying = false;

    if (!src || !gainNode || !this._ctx) return;

    const now = this._ctx.currentTime;
    try {
      gainNode.gain.cancelScheduledValues(now);
      if (immediate) {
        gainNode.gain.setValueAtTime(0, now);
        src.stop(now);
        src.disconnect();
        gainNode.disconnect();
      } else {
        const cur = clamp(gainNode.gain.value, 0, 1);
        gainNode.gain.setValueAtTime(cur, now);
        gainNode.gain.linearRampToValueAtTime(0.0, now + RAMP_SEC);
        const stopAt = now + RAMP_SEC + 0.015;
        src.stop(stopAt);
        src.onended = () => {
          try {
            src.disconnect();
            gainNode.disconnect();
          } catch (_) {
            // Ignore already-disconnected nodes
          }
        };
      }
    } catch (_) {
      try {
        src.disconnect();
        gainNode.disconnect();
      } catch (__) {
        // Ignore cleanup errors
      }
    }
  }

  /**
   * Starts a looping AudioBufferSourceNode aligned to `offsetSec` with a 25ms fade-in ramp.
   */
  _startSourceAt(offsetSec) {
    if (!this._ctx || !this._buffer || !this._masterGain || this._disposed) return;

    // Crossfade cleanly out of any previous source
    if (this._activeSource) {
      this._stopActiveSource(false);
    }

    const dur = this._buffer.duration || this._duration;
    const offset = wrapTime(offsetSec, dur);
    const now = this._ctx.currentTime;

    const src = this._ctx.createBufferSource();
    src.buffer = this._buffer;
    src.loop = true;
    src.loopStart = 0;
    src.loopEnd = dur;

    const srcGain = this._ctx.createGain();
    srcGain.gain.setValueAtTime(0.0, now);
    srcGain.gain.linearRampToValueAtTime(1.0, now + RAMP_SEC);

    src.connect(srcGain);
    srcGain.connect(this._masterGain);
    src.start(now, offset);

    this._activeSource = src;
    this._activeSourceGain = srcGain;
    this._isPlaying = true;
    this._anchorOffset = offset;
    this._anchorCtxTime = now;
  }

  /**
   * Enables audio (synthesizing the soundtrack lazily on first call) and syncs to timeline.
   */
  async enable(currentTime = 0, isPlaying = true) {
    if (this._disposed) return false;
    if (!this._ensureReady()) return false;

    if (this._ctx.state === 'suspended') {
      try {
        await this._ctx.resume();
      } catch (_) {
        // Ignore browser resume error if blocked
      }
    }

    if (this._disposed) return false;

    this._enabled = true;
    const now = this._ctx.currentTime;
    this._masterGain.gain.cancelScheduledValues(now);
    this._masterGain.gain.setValueAtTime(this._masterGain.gain.value, now);
    this._masterGain.gain.linearRampToValueAtTime(this._volume, now + RAMP_SEC);

    if (isPlaying) {
      this._startSourceAt(currentTime);
    } else {
      this._stopActiveSource(false);
    }

    return true;
  }

  /**
   * Disables audio cleanly with a click-free 25ms fade-out.
   */
  disable() {
    this._enabled = false;
    this._stopActiveSource(false);
  }

  /**
   * Toggles sound on/off from a user gesture. Returns the new boolean enabled state.
   */
  async toggle(currentTime = 0, isPlaying = true) {
    if (this._enabled) {
      this.disable();
      return false;
    }
    return this.enable(currentTime, isPlaying);
  }

  /**
   * Synchronizes Web Audio playback with the visual timeline (play/pause, seek, loop).
   * Safe to call every animation frame or on scrubber input events.
   */
  sync(currentTime, isPlaying) {
    if (!this._enabled || !this._ctx || !this._buffer || this._disposed) return;

    if (!isPlaying) {
      if (this._isPlaying || this._activeSource) {
        this._stopActiveSource(false);
      }
      return;
    }

    // Resume if browser suspended context (e.g. tab switch)
    if (this._ctx.state === 'suspended') {
      this._ctx.resume().catch(() => {});
    }

    const dur = this._buffer.duration || this._duration;
    const target = wrapTime(currentTime, dur);

    if (!this._isPlaying || !this._activeSource) {
      this._startSourceAt(target);
      return;
    }

    // Compute circular distance between hardware audio clock and visual timeline
    const expected = wrapTime(
      this._anchorOffset + (this._ctx.currentTime - this._anchorCtxTime),
      dur
    );
    let diff = Math.abs(target - expected);
    if (diff > dur * 0.5) {
      diff = dur - diff;
    }

    // Only crossfade-resync if user scrubbed or drifted noticeably; seamless loops stay locked!
    if (diff >= DRIFT_RESYNC_SEC) {
      this._startSourceAt(target);
    }
  }

  /**
   * Sets master volume in [0, 1] with a smooth 25ms ramp.
   */
  setVolume(v) {
    this._volume = clamp(Number.isFinite(v) ? v : 0.92, 0, 1);
    if (this._ctx && this._masterGain && this._enabled && !this._disposed) {
      const now = this._ctx.currentTime;
      this._masterGain.gain.cancelScheduledValues(now);
      this._masterGain.gain.setValueAtTime(this._masterGain.gain.value, now);
      this._masterGain.gain.linearRampToValueAtTime(this._volume, now + RAMP_SEC);
    }
  }

  /**
   * Returns true if soundtrack playback is currently enabled.
   */
  isEnabled() {
    return this._enabled;
  }

  /**
   * Returns loudness & event statistics once synthesized, or null beforehand.
   */
  getStats() {
    return this._stats;
  }

  /**
   * Stops playback, releases nodes, and closes the AudioContext cleanly.
   */
  dispose() {
    this._disposed = true;
    this._enabled = false;
    this._stopActiveSource(true);

    if (this._masterGain) {
      try {
        this._masterGain.disconnect();
      } catch (_) {
        // Ignore
      }
      this._masterGain = null;
    }

    if (this._ctx) {
      const ctx = this._ctx;
      this._ctx = null;
      ctx.close().catch(() => {});
    }

    this._buffer = null;
    this._strokes = null;
  }
}
