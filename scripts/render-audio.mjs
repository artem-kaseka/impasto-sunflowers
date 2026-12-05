#!/usr/bin/env node
/**
 * Deterministic CLI & programmatic stereo WAV renderer for "Impasto Sunflower Field".
 *
 * Usage:
 *   node scripts/render-audio.mjs [--out <path>] [--seed <n>] [--duration <sec>] [--sample-rate <hz>]
 *
 * Default output:
 *   demo/impasto-sunflowers-audio.wav (30.0s, 48000 Hz, 16-bit PCM stereo)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { createPRNG } from '../src/prng.js';
import { generateReferenceScene } from '../src/scene.js';
import { DURATION, generateStrokes } from '../src/strokes.js';
import { AUDIO_SAMPLE_RATE, renderSoundtrackStereo } from '../src/audio-core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUT = path.join(PROJECT_ROOT, 'demo', 'impasto-sunflowers-audio.wav');
const DEFAULT_SEED = 20260428;

/**
 * Encodes stereo Float32Array channels [-1, 1] into a standard 44-byte RIFF PCM 16-bit WAV Buffer
 * with deterministic TPDF dithering so quiet reverb tails fade into pure silk without buzz.
 */
export function encodeWav16Stereo(left, right, sampleRate, seed = DEFAULT_SEED) {
  const numFrames = Math.min(left.length, right.length);
  const numChannels = 2;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = numFrames * blockAlign;

  const buf = Buffer.alloc(44 + dataBytes);

  // RIFF chunk descriptor
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');

  // fmt sub-chunk
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);            // Subchunk1Size (16 for PCM)
  buf.writeUInt16LE(1, 20);             // AudioFormat (1 = PCM)
  buf.writeUInt16LE(numChannels, 22);   // NumChannels = 2
  buf.writeUInt32LE(sampleRate, 24);    // SampleRate = 48000
  buf.writeUInt32LE(byteRate, 28);      // ByteRate
  buf.writeUInt16LE(blockAlign, 32);    // BlockAlign = 4
  buf.writeUInt16LE(bitsPerSample, 34); // BitsPerSample = 16

  // data sub-chunk
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  const rng = createPRNG((seed ^ 0x77aa55cc) >>> 0);
  let nanCount = 0;
  let offset = 44;

  for (let i = 0; i < numFrames; i++) {
    let sL = left[i];
    let sR = right[i];
    if (!Number.isFinite(sL)) {
      nanCount++;
      sL = 0;
    }
    if (!Number.isFinite(sR)) {
      nanCount++;
      sR = 0;
    }

    // Apply subtle 1-LSB TPDF dither only when signal is non-zero (keeps exact 0.0 tail pure silence)
    let qL;
    if (sL === 0) {
      qL = 0;
    } else {
      const ditherL = (rng.next() - rng.next()) / 32768.0;
      const clampedL = Math.max(-1.0, Math.min(1.0, sL + ditherL));
      qL = Math.max(-32768, Math.min(32767, Math.round(clampedL * 32767)));
    }

    let qR;
    if (sR === 0) {
      qR = 0;
    } else {
      const ditherR = (rng.next() - rng.next()) / 32768.0;
      const clampedR = Math.max(-1.0, Math.min(1.0, sR + ditherR));
      qR = Math.max(-32768, Math.min(32767, Math.round(clampedR * 32767)));
    }

    buf.writeInt16LE(qL, offset);
    buf.writeInt16LE(qR, offset + 2);
    offset += 4;
  }

  return { buffer: buf, nanCount };
}

/**
 * Generates strokes (unless provided), renders the stereo soundtrack, writes the WAV file,
 * and returns timing + audio quality metrics.
 */
export function renderAudioToWav(options = {}) {
  const outPath = path.resolve(options.outPath || DEFAULT_OUT);
  const seed = Number.isFinite(options.seed) ? options.seed : DEFAULT_SEED;
  const duration = Number.isFinite(options.duration) ? options.duration : DURATION;
  const sampleRate = Number.isFinite(options.sampleRate) ? options.sampleRate : AUDIO_SAMPLE_RATE;

  const tTotal0 = performance.now();

  let strokes = options.strokes;
  let sceneStrokesMs = 0;
  if (!strokes) {
    const tS0 = performance.now();
    const scene = generateReferenceScene(seed);
    strokes = generateStrokes(scene, seed);
    sceneStrokesMs = performance.now() - tS0;
  }

  const tAudio0 = performance.now();
  const rendered = renderSoundtrackStereo(strokes, duration, sampleRate, seed);
  const audioRenderMs = performance.now() - tAudio0;

  const { buffer, nanCount } = encodeWav16Stereo(
    rendered.left,
    rendered.right,
    rendered.sampleRate,
    seed
  );

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buffer);

  const totalMs = performance.now() - tTotal0;
  const exactDuration = rendered.left.length / rendered.sampleRate;
  const peakDb = 20.0 * Math.log10(Math.max(rendered.stats.peak, 1e-12));
  const isSilent = rendered.stats.peak < 1e-3 || rendered.stats.rmsDb < -60;

  if (nanCount > 0) {
    throw new Error(`Audio verification failed: detected ${nanCount} NaN/Inf samples!`);
  }
  if (isSilent) {
    throw new Error(
      `Audio verification failed: rendered track is effectively silent (peak=${rendered.stats.peak}, rmsDb=${rendered.stats.rmsDb.toFixed(2)}).`
    );
  }

  return {
    outPath,
    seed,
    duration: exactDuration,
    sampleRate: rendered.sampleRate,
    frames: rendered.left.length,
    bytes: buffer.length,
    peak: rendered.stats.peak,
    peakDb,
    rmsDb: rendered.stats.rmsDb,
    strokeCount: strokes.count,
    strokeEvents: rendered.stats.strokeEvents,
    nanCount,
    sceneStrokesMs,
    audioRenderMs,
    totalMs,
  };
}

function parseCliArgs(argv) {
  const args = {
    outPath: DEFAULT_OUT,
    seed: DEFAULT_SEED,
    duration: undefined,
    sampleRate: AUDIO_SAMPLE_RATE,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' && i + 1 < argv.length) {
      args.outPath = argv[++i];
    } else if (a === '--seed' && i + 1 < argv.length) {
      args.seed = Number(argv[++i]);
    } else if (a === '--duration' && i + 1 < argv.length) {
      args.duration = Number(argv[++i]);
    } else if (a === '--sample-rate' && i + 1 < argv.length) {
      args.sampleRate = Number(argv[++i]);
    }
  }
  return args;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const res = renderAudioToWav(cli);
  console.log('Impasto Sunflower Field — Deterministic Stereo Soundtrack Rendered');
  console.log(`  Output:        ${res.outPath} (${(res.bytes / (1024 * 1024)).toFixed(2)} MB)`);
  console.log(`  Seed:          ${res.seed}`);
  console.log(`  Duration:      ${res.duration.toFixed(3)}s (${res.frames} stereo frames @ ${res.sampleRate} Hz)`);
  console.log(`  Strokes:       ${res.strokeCount} total -> ${res.strokeEvents} salient foley events`);
  console.log(`  Peak:          ${res.peak.toFixed(4)} (${res.peakDb.toFixed(2)} dBFS)`);
  console.log(`  Integrated RMS:${res.rmsDb.toFixed(2)} dBFS`);
  console.log(`  NaN/Inf count: ${res.nanCount} (PASS, non-silent)`);
  console.log(
    `  Timing:        audio DSP ${res.audioRenderMs.toFixed(0)}ms | scene+strokes ${res.sceneStrokesMs.toFixed(0)}ms | total ${res.totalMs.toFixed(0)}ms`
  );
}
