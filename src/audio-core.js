/**
 * Isomorphic deterministic stereo soundtrack & tactile oil-painting foley engine
 * for "Impasto Sunflower Field" (30.0s cinema timeline).
 *
 * Works identically in Node.js (offline WAV rendering) and Browser (Web Audio API).
 * 100% procedural, zero external audio assets, zero Math.random() usage.
 */

import { createPRNG } from './prng.js';

export const AUDIO_SAMPLE_RATE = 48000;

const TWO_PI = Math.PI * 2;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function midiToHz(midi) {
  return 440.0 * Math.pow(2.0, (midi - 69) / 12.0);
}

/**
 * Equal-power stereo pan law for pan in [-1, 1].
 */
function panGains(pan) {
  const p = clamp(pan, -1, 1);
  const angle = (p + 1.0) * 0.25 * Math.PI;
  return [Math.cos(angle), Math.sin(angle)];
}

/**
 * Precompute a deterministic velvety pink-noise table (Paul Kellet's filter)
 * normalized to ~0.32 RMS for fast, allocation-free tactile brush & breeze DSP.
 */
function createPinkNoiseBuffer(length, rng) {
  const buf = new Float32Array(length);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;

  // Warm-up filter state
  for (let i = 0; i < 256; i++) {
    const white = rng.next() * 2.0 - 1.0;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    b6 = white * 0.115926;
  }

  let sumSq = 0;
  for (let i = 0; i < length; i++) {
    const white = rng.next() * 2.0 - 1.0;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
    buf[i] = pink;
    sumSq += pink * pink;
  }

  const rms = Math.sqrt(sumSq / length) || 1;
  const scale = 0.32 / rms;
  for (let i = 0; i < length; i++) {
    buf[i] *= scale;
  }
  return buf;
}

/**
 * Precompute bandlimited warm acoustic string wavetables (zero aliasing, woody bow timbre).
 * Returns { cello, viola, violin } Float32Arrays of size `tableSize + 1` (wrap guard).
 */
function createStringWavetables(tableSize = 2048) {
  function buildTable(harmonicWeights) {
    const tbl = new Float32Array(tableSize + 1);
    let peak = 0;
    for (let i = 0; i < tableSize; i++) {
      const ph = (i / tableSize) * TWO_PI;
      let v = 0;
      for (let h = 0; h < harmonicWeights.length; h++) {
        const k = h + 1;
        // Slight deterministic natural phase spread so waveform stays warm and un-peaky
        const phaseOff = k === 1 ? 0 : ((k * 1.17) % 1.0) * 0.65;
        v += harmonicWeights[h] * Math.sin(ph * k + phaseOff);
      }
      tbl[i] = v;
      const av = Math.abs(v);
      if (av > peak) peak = av;
    }
    const inv = peak > 1e-6 ? 1.0 / peak : 1.0;
    for (let i = 0; i < tableSize; i++) tbl[i] *= inv;
    tbl[tableSize] = tbl[0];
    return tbl;
  }

  // Warm woody cello (rich fundamental + 2nd/3rd body warmth, velvety rolloff)
  const celloW = [];
  for (let k = 1; k <= 14; k++) {
    const bodyBoost = k === 2 ? 1.18 : k === 3 ? 0.92 : 1.0;
    celloW.push((1.0 / Math.pow(k, 1.28)) * Math.exp(-(k - 1) * 0.14) * bodyBoost);
  }

  // Lush pastoral viola / mid-strings
  const violaW = [];
  for (let k = 1; k <= 11; k++) {
    const bodyBoost = k === 2 ? 0.88 : k === 3 ? 0.72 : 1.0;
    violaW.push((1.0 / Math.pow(k, 1.38)) * Math.exp(-(k - 1) * 0.18) * bodyBoost);
  }

  // Silky luminous upper violin (sweet, pure, never wiry or harsh)
  const violinW = [];
  for (let k = 1; k <= 8; k++) {
    violinW.push((1.0 / Math.pow(k, 1.48)) * Math.exp(-(k - 1) * 0.24));
  }

  return {
    size: tableSize,
    cello: buildTable(celloW),
    viola: buildTable(violaW),
    violin: buildTable(violinW),
  };
}

/**
 * Computes biquad bandpass coefficients (constant 0 dB peak gain, RBJ cookbook).
 */
function biquadBandpass(freq, q, sampleRate) {
  const f = clamp(freq, 30, sampleRate * 0.42);
  const w0 = (TWO_PI * f) / sampleRate;
  const sinW = Math.sin(w0);
  const cosW = Math.cos(w0);
  const alpha = sinW / (2.0 * Math.max(0.35, q));
  const invA0 = 1.0 / (1.0 + alpha);
  return {
    b0: (alpha * q) * invA0, // normalized unity gain at peak? Wait: classic peak=1 is alpha*invA0
    // Use constant 0 dB peak gain (b0 = alpha, b2 = -alpha) so resonance never blows up!
    bp0: alpha * invA0,
    bp2: -alpha * invA0,
    a1: (-2.0 * cosW) * invA0,
    a2: (1.0 - alpha) * invA0,
  };
}

/**
 * Computes biquad lowpass coefficients (RBJ cookbook).
 */
function biquadLowpass(freq, q, sampleRate) {
  const f = clamp(freq, 25, sampleRate * 0.44);
  const w0 = (TWO_PI * f) / sampleRate;
  const sinW = Math.sin(w0);
  const cosW = Math.cos(w0);
  const alpha = sinW / (2.0 * Math.max(0.35, q));
  const invA0 = 1.0 / (1.0 + alpha);
  const omc = 1.0 - cosW;
  return {
    b0: (omc * 0.5) * invA0,
    b1: omc * invA0,
    b2: (omc * 0.5) * invA0,
    a1: (-2.0 * cosW) * invA0,
    a2: (1.0 - alpha) * invA0,
  };
}

/**
 * Computes biquad highpass coefficients (RBJ cookbook).
 */
function biquadHighpass(freq, q, sampleRate) {
  const f = clamp(freq, 15, sampleRate * 0.42);
  const w0 = (TWO_PI * f) / sampleRate;
  const sinW = Math.sin(w0);
  const cosW = Math.cos(w0);
  const alpha = sinW / (2.0 * Math.max(0.35, q));
  const invA0 = 1.0 / (1.0 + alpha);
  const opc = 1.0 + cosW;
  return {
    b0: (opc * 0.5) * invA0,
    b1: -opc * invA0,
    b2: (opc * 0.5) * invA0,
    a1: (-2.0 * cosW) * invA0,
    a2: (1.0 - alpha) * invA0,
  };
}

/**
 * Layer A: Stroke-Synchronized Tactile Oil-Painting Foley
 * Reads actual strokes from `strokes.strokeData` & `strokes.spineData`, computes both
 * a subtle continuous linen-grain activity bed AND ~400-520 expressive salient brush sweeps
 * and creamy impasto palette-knife dabs panned across the stereo canvas.
 */
function renderStrokeFoley(strokes, duration, sampleRate, pinkBuf, rng, outL, outR, revL, revR) {
  const totalSamples = outL.length;
  const pinkLen = pinkBuf.length;
  const strokeCount = strokes && strokes.count ? strokes.count : 0;
  const strokeData = strokes && strokes.strokeData ? strokes.strokeData : null;
  const spineData = strokes && strokes.spineData ? strokes.spineData : null;
  const ptsPerStroke = strokes && strokes.pointsPerStroke ? strokes.pointsPerStroke : 12;
  const spineStride = ptsPerStroke * 4;

  if (!strokeData || !spineData || strokeCount === 0) {
    return 0;
  }

  // 1. Build 60Hz activity profile across all strokes + select salient representative strokes
  //    in ~48ms deterministic time buckets so foley feels tactile, organic, and uncluttered.
  const fps = 60;
  const numFrames = Math.ceil(duration * fps) + 2;
  const actL = new Float32Array(numFrames);
  const actR = new Float32Array(numFrames);
  const actWidth = new Float32Array(numFrames);
  const actCount = new Float32Array(numFrames);

  const bucketDur = 0.052; // ~19 buckets/sec across active painting (0..23.6s)
  const maxFoleyTime = Math.min(duration, 24.0);
  const numBuckets = Math.max(1, Math.ceil(maxFoleyTime / bucketDur));
  const bestSweepIdx = new Int32Array(numBuckets).fill(-1);
  const bestSweepScore = new Float32Array(numBuckets).fill(-1);
  const bestDabIdx = new Int32Array(numBuckets).fill(-1);
  const bestDabScore = new Float32Array(numBuckets).fill(-1);

  for (let i = 0; i < strokeCount; i++) {
    const stBase = i * 12;
    const tStart = strokeData[stBase + 4];
    const tEnd = strokeData[stBase + 5];
    if (tEnd <= 0.0 || tStart >= maxFoleyTime) continue;

    const thickness = strokeData[stBase + 6];
    const bristleDepth = strokeData[stBase + 8];
    const strokeSeed = strokeData[stBase + 11];

    const spBase = i * spineStride;
    const midOff = spBase + ((ptsPerStroke >> 1) << 2);
    const nx = clamp(spineData[midOff], 0.0, 1.0);
    const halfWidthN = spineData[midOff + 2];

    // Accumulate into 60Hz activity bed
    const f0 = Math.max(0, Math.floor(Math.max(0, tStart) * fps));
    const f1 = Math.min(numFrames - 1, Math.ceil(Math.min(maxFoleyTime, tEnd) * fps));
    const pan = clamp((nx - 0.5) * 1.04, -0.52, 0.52);
    const wL = 0.5 - pan * 0.45;
    const wR = 0.5 + pan * 0.45;
    const energy = 0.35 + halfWidthN * 18.0 + thickness * 0.55;
    for (let f = f0; f <= f1; f++) {
      actL[f] += energy * wL;
      actR[f] += energy * wR;
      actWidth[f] += halfWidthN;
      actCount[f] += 1;
    }

    // Score for salient sweep or thick impasto dab inside its start bucket
    const b = Math.floor(Math.max(0, tStart) / bucketDur);
    if (b >= 0 && b < numBuckets) {
      const dur = Math.max(0.05, tEnd - tStart);
      // Deterministic perceptual salience (broad sweeps early, crisp strokes mid, thick dabs late)
      const sweepScore =
        halfWidthN * 48.0 +
        dur * 1.15 +
        bristleDepth * 0.65 +
        strokeSeed * 0.45;

      if (sweepScore > bestSweepScore[b]) {
        bestSweepScore[b] = sweepScore;
        bestSweepIdx[b] = i;
      }

      // Separate track for thick creamy impasto / palette-knife petal strokes (thickness > 0.72)
      if (thickness > 0.72 && tStart >= 10.5 && tStart <= 23.65) {
        const dabScore = (thickness - 0.70) * 4.5 + bristleDepth * 0.5 + strokeSeed * 0.35;
        if (dabScore > bestDabScore[b]) {
          bestDabScore[b] = dabScore;
          bestDabIdx[b] = i;
        }
      }
    }
  }

  // Smooth the 60Hz activity curves so the subtle linen bed breathes organically
  let smL = 0;
  let smR = 0;
  for (let f = 0; f < numFrames; f++) {
    const normL = Math.tanh(actL[f] * 0.018);
    const normR = Math.tanh(actR[f] * 0.018);
    smL = smL * 0.86 + normL * 0.14;
    smR = smR * 0.86 + normR * 0.14;
    actL[f] = smL;
    actR[f] = smR;
  }

  // 2. Render subtle velvety continuous linen-grain bed (very soft, warm studio air)
  const bedBpL = biquadBandpass(840, 1.05, sampleRate);
  const bedBpR = biquadBandpass(920, 1.05, sampleRate);
  const bedLp = biquadLowpass(2400, 0.707, sampleRate);
  let bx1L = 0, bx2L = 0, by1L = 0, by2L = 0;
  let bx1R = 0, bx2R = 0, by1R = 0, by2R = 0;
  let lx1L = 0, lx2L = 0, ly1L = 0, ly2L = 0;
  let lx1R = 0, lx2R = 0, ly1R = 0, ly2R = 0;
  const bedEndSample = Math.min(totalSamples, Math.ceil(24.4 * sampleRate));
  const pinkOffR = (pinkLen * 0.43) | 0;

  for (let n = 0; n < bedEndSample; n++) {
    const t = n / sampleRate;
    const fPos = t * fps;
    const f0 = fPos | 0;
    const frac = fPos - f0;
    const f1 = f0 + 1 < numFrames ? f0 + 1 : f0;
    const envL = actL[f0] + (actL[f1] - actL[f0]) * frac;
    const envR = actR[f0] + (actR[f1] - actR[f0]) * frac;
    // Graceful taper to silence after t=23.6s
    const taper = 1.0 - smoothstep(22.6, 24.2, t);
    if (taper <= 1e-5) continue;

    const pL = pinkBuf[n % pinkLen];
    const pR = pinkBuf[(n + pinkOffR) % pinkLen];

    const bpOutL = bedBpL.bp0 * pL + bedBpL.bp2 * bx2L - bedBpL.a1 * by1L - bedBpL.a2 * by2L;
    bx2L = bx1L; bx1L = pL; by2L = by1L; by1L = bpOutL;
    const lpOutL = bedLp.b0 * bpOutL + bedLp.b1 * lx1L + bedLp.b2 * lx2L - bedLp.a1 * ly1L - bedLp.a2 * ly2L;
    lx2L = lx1L; lx1L = bpOutL; ly2L = ly1L; ly1L = lpOutL;

    const bpOutR = bedBpR.bp0 * pR + bedBpR.bp2 * bx2R - bedBpR.a1 * by1R - bedBpR.a2 * by2R;
    bx2R = bx1R; bx1R = pR; by2R = by1R; by1R = bpOutR;
    const lpOutR = bedLp.b0 * bpOutR + bedLp.b1 * lx1R + bedLp.b2 * lx2R - bedLp.a1 * ly1R - bedLp.a2 * ly2R;
    lx2R = lx1R; lx1R = bpOutR; ly2R = ly1R; ly1R = lpOutR;

    const gBed = 0.034 * taper;
    const sL = lpOutL * envL * gBed;
    const sR = lpOutR * envR * gBed;
    outL[n] += sL;
    outR[n] += sR;
    revL[n] += sL * 0.14;
    revR[n] += sR * 0.14;
  }

  // 3. Render individual salient expressive hog-bristle sweeps & thick impasto dabs
  let renderedEvents = 0;

  // Helper to synthesize a single velvety brush sweep
  function synthesizeBrushSweep(strokeIdx, isBroadHint) {
    const stBase = strokeIdx * 12;
    const rawStart = strokeData[stBase + 4];
    const rawEnd = strokeData[stBase + 5];
    const thickness = strokeData[stBase + 6];
    const bristleDepth = strokeData[stBase + 8];
    const strokeSeed = strokeData[stBase + 11];

    const spBase = strokeIdx * spineStride;
    const xStart = clamp(spineData[spBase], 0.0, 1.0);
    const xMid = clamp(spineData[spBase + ((ptsPerStroke >> 1) << 2)], 0.0, 1.0);
    const xEnd = clamp(spineData[spBase + ((ptsPerStroke - 1) << 2)], 0.0, 1.0);
    const halfWidthN = spineData[spBase + ((ptsPerStroke >> 1) << 2) + 2];

    const tStart = Math.max(0.02, rawStart);
    const naturalDur = Math.max(0.14, rawEnd - rawStart);
    const isBroad = halfWidthN > 0.014 || isBroadHint || tStart < 6.4;
    const dur = isBroad
      ? clamp(naturalDur * 0.92, 0.22, 0.68)
      : clamp(naturalDur * 0.72, 0.12, 0.34);

    const nStart = Math.floor(tStart * sampleRate);
    const nLen = Math.floor(dur * sampleRate);
    if (nStart >= totalSamples || nLen < 64) return;
    const nEnd = Math.min(totalSamples, nStart + nLen);

    // Phase-sensitive tactile voicing:
    // Broad sweeps: warm 380-1500 Hz hog-bristle on linen
    // Medium/fine strokes: crisp velvety 900-2450 Hz fibrous bristle grain
    const widthNorm = clamp((halfWidthN - 0.003) / 0.032, 0, 1);
    const baseFc = isBroad
      ? lerp(680, 390, widthNorm) + rng.range(-60, 180)
      : lerp(1850, 980, widthNorm) + rng.range(-140, 260);
    const endFc = isBroad
      ? clamp(baseFc * rng.range(1.15, 1.55), 420, 1620)
      : clamp(baseFc * rng.range(0.88, 1.28), 880, 2650);
    const q = isBroad ? rng.range(1.05, 1.55) : rng.range(1.25, 1.95);

    // Precompute two bandpass filter states (start & peak/end) and crossfade smoothly for silky sweep glide
    const fA = biquadBandpass(baseFc, q, sampleRate);
    const fB = biquadBandpass(endFc, q * 0.95, sampleRate);
    const silkLp = biquadLowpass(isBroad ? 2600 : 3400, 0.707, sampleRate);

    let ax1 = 0, ax2 = 0, ay1 = 0, ay2 = 0;
    let bx1 = 0, bx2 = 0, by1 = 0, by2 = 0;
    let lx1 = 0, lx2 = 0, ly1 = 0, ly2 = 0;

    const pan0 = clamp(((xStart * 0.6 + xMid * 0.4) - 0.5) * 1.04, -0.52, 0.52);
    const pan1 = clamp(((xEnd * 0.6 + xMid * 0.4) - 0.5) * 1.04, -0.52, 0.52);
    const [gL0, gR0] = panGains(pan0);
    const [gL1, gR1] = panGains(pan1);

    // Tactile canvas linen-weave modulation (subtle bristle ripple)
    const weaveHz = isBroad ? rng.range(18.0, 34.0) : rng.range(28.0, 48.0);
    const weaveDepth = clamp(0.06 + bristleDepth * 0.14, 0.05, 0.20);
    const weaveInc = (TWO_PI * weaveHz) / sampleRate;
    let weavePh = strokeSeed * TWO_PI;

    // Gentle phase loudness curve (vivid in early underpainting/massing, receding cleanly into relief reveal)
    const phasePresence =
      tStart < 6.2 ? 1.08 :
      tStart < 12.8 ? 0.95 :
      tStart < 19.2 ? 0.78 :
      0.66 * (1.0 - smoothstep(22.5, 24.0, tStart));

    const gain = (isBroad ? 0.160 : 0.106) * (0.72 + 0.45 * bristleDepth) * phasePresence;
    if (gain <= 1e-4) return;

    const pOff = Math.floor(rng.next() * pinkLen);
    const invLen = 1.0 / nLen;

    for (let i = 0; i < nEnd - nStart; i++) {
      const u = i * invLen;
      // Smooth skewed raised-sine brush pressure envelope (soft entry, expressive middle, feathery lift)
      const sEnv = Math.sin(u * Math.PI);
      const env = Math.pow(sEnv, 1.35) * (1.12 - 0.24 * u);
      const pSample = pinkBuf[(pOff + i) % pinkLen];

      const yA = fA.bp0 * pSample + fA.bp2 * ax2 - fA.a1 * ay1 - fA.a2 * ay2;
      ax2 = ax1; ax1 = pSample; ay2 = ay1; ay1 = yA;

      const yB = fB.bp0 * pSample + fB.bp2 * bx2 - fB.a1 * by1 - fB.a2 * by2;
      bx2 = bx1; bx1 = pSample; by2 = by1; by1 = yB;

      // Glide filter brightness gracefully across the gesture arc
      const blend = Math.sin(u * Math.PI * 0.85);
      const raw = yA + (yB - yA) * blend;

      const silky = silkLp.b0 * raw + silkLp.b1 * lx1 + silkLp.b2 * lx2 - silkLp.a1 * ly1 - silkLp.a2 * ly2;
      lx2 = lx1; lx1 = raw; ly2 = ly1; ly1 = silky;

      weavePh += weaveInc;
      const weave = 1.0 + weaveDepth * Math.sin(weavePh);

      const sig = silky * env * weave * gain;
      const gL = gL0 + (gL1 - gL0) * u;
      const gR = gR0 + (gR1 - gR0) * u;

      const idx = nStart + i;
      outL[idx] += sig * gL;
      outR[idx] += sig * gR;
      revL[idx] += sig * gL * 0.12;
      revR[idx] += sig * gR * 0.12;
    }
    renderedEvents++;
  }

  // Helper to synthesize a creamy thick impasto dab / palette-knife accent (thickness > 0.72)
  function synthesizeImpastoDab(strokeIdx) {
    const stBase = strokeIdx * 12;
    const rawStart = strokeData[stBase + 4];
    const thickness = strokeData[stBase + 6];
    const bristleDepth = strokeData[stBase + 8];

    const spBase = strokeIdx * spineStride;
    const xMid = clamp(spineData[spBase + ((ptsPerStroke >> 1) << 2)], 0.0, 1.0);
    const tStart = Math.max(0.05, rawStart);
    const taper = 1.0 - smoothstep(22.9, 24.0, tStart);
    if (taper <= 0.01) return;

    const dur = rng.range(0.11, 0.21);
    const nStart = Math.floor(tStart * sampleRate);
    const nLen = Math.floor(dur * sampleRate);
    if (nStart >= totalSamples || nLen < 64) return;
    const nEnd = Math.min(totalSamples, nStart + nLen);

    // 1) Warm low-mid buttery impasto press (200-410 Hz)
    const bodyFc = rng.range(215, 395);
    const fBody = biquadBandpass(bodyFc, 1.75, sampleRate);
    // 2) Crisp velvety palette-knife flick (1150-2450 Hz)
    const flickFc = rng.range(1200, 2350);
    const fFlick = biquadBandpass(flickFc, 1.65, sampleRate);

    let bx1 = 0, bx2 = 0, by1 = 0, by2 = 0;
    let fx1 = 0, fx2 = 0, fy1 = 0, fy2 = 0;

    // Gentle resonant wooden-canvas thump tone (very subtle, buttery, 190-270 Hz)
    const toneHz = rng.range(195, 275);
    const toneInc = (TWO_PI * toneHz) / sampleRate;
    let tonePh = 0;
    const toneDecay = Math.exp(-1.0 / (0.026 * sampleRate));
    let toneEnv = 1.0;

    const pan = clamp((xMid - 0.5) * 1.04, -0.52, 0.52);
    const [gL, gR] = panGains(pan);

    const thickBoost = clamp((thickness - 0.70) / 0.30, 0.25, 1.0);
    const masterG = (0.115 + 0.065 * thickBoost) * taper;
    const pOff = Math.floor(rng.next() * pinkLen);
    const invLen = 1.0 / nLen;

    for (let i = 0; i < nEnd - nStart; i++) {
      const u = i * invLen;
      const pSample = pinkBuf[(pOff + i) % pinkLen];

      // Buttery low-mid press envelope (smooth 14% rise, warm cream release)
      const bodyEnv = u < 0.14
        ? Math.sin((u / 0.14) * Math.PI * 0.5)
        : Math.exp(-(u - 0.14) * 5.2);

      // Flick envelope slightly trailing the press
      const flickEnv = Math.pow(Math.sin(u * Math.PI), 1.6) * (0.45 + 0.55 * bristleDepth);

      const yBody = fBody.bp0 * pSample + fBody.bp2 * bx2 - fBody.a1 * by1 - fBody.a2 * by2;
      bx2 = bx1; bx1 = pSample; by2 = by1; by1 = yBody;

      const yFlick = fFlick.bp0 * pSample + fFlick.bp2 * fx2 - fFlick.a1 * fy1 - fFlick.a2 * fy2;
      fx2 = fx1; fx1 = pSample; fy2 = fy1; fy1 = yFlick;

      tonePh += toneInc * (1.0 - 0.14 * u); // tiny downward pitch relax like soft oil paint yielding
      const attackSoft = i < 160 ? i / 160 : 1.0;
      const warmThump = Math.sin(tonePh) * toneEnv * attackSoft * 0.042;
      toneEnv *= toneDecay;

      const sig = (yBody * bodyEnv * 1.25 + warmThump + yFlick * flickEnv * 0.65) * masterG;

      const idx = nStart + i;
      outL[idx] += sig * gL;
      outR[idx] += sig * gR;
      revL[idx] += sig * gL * 0.14;
      revR[idx] += sig * gR * 0.14;
    }
    renderedEvents++;
  }

  // Step through buckets with natural painterly phrasing (slight organic spacing so it breathes!)
  for (let b = 0; b < numBuckets; b++) {
    const sIdx = bestSweepIdx[b];
    if (sIdx >= 0) {
      const t = b * bucketDur;
      // Earlier broad phases: rich expressive sweeps; mid/late phases: crisp selective cadence
      const keepProb = t < 6.2 ? 0.72 : t < 12.8 ? 0.66 : t < 19.2 ? 0.56 : 0.44;
      if (rng.next() < keepProb) {
        synthesizeBrushSweep(sIdx, t < 6.2);
      }
    }

    const dIdx = bestDabIdx[b];
    if (dIdx >= 0) {
      const t = b * bucketDur;
      const dabProb = t < 18.0 ? 0.28 : 0.52;
      if (rng.next() < dabProb) {
        synthesizeImpastoDab(dIdx);
      }
    }
  }

  return renderedEvents;
}

/**
 * Layer B: Pastoral Stormy Golden-Hour Atmosphere
 * - Soft stereo meadow breeze (~180-520 Hz gently evolving low-pass wind)
 * - Two ultra-tasteful distant summer-storm thunder swells around t=2.8s and t=9.2s (35-105 Hz)
 */
function renderAtmosphere(duration, sampleRate, pinkBuf, rng, outL, outR, revL, revR) {
  const totalSamples = outL.length;
  const pinkLen = pinkBuf.length;

  // 1. Soft stereo meadow breeze (2 decorrelated slowly-drifting low-pass bands)
  const lpBaseL = biquadLowpass(240, 0.78, sampleRate);
  const lpAirL = biquadLowpass(520, 0.72, sampleRate);
  const lpBaseR = biquadLowpass(265, 0.78, sampleRate);
  const lpAirR = biquadLowpass(540, 0.72, sampleRate);
  const hpBreeze = biquadHighpass(125, 0.707, sampleRate);

  let l1x1 = 0, l1x2 = 0, l1y1 = 0, l1y2 = 0;
  let l2x1 = 0, l2x2 = 0, l2y1 = 0, l2y2 = 0;
  let r1x1 = 0, r1x2 = 0, r1y1 = 0, r1y2 = 0;
  let r2x1 = 0, r2x2 = 0, r2y1 = 0, r2y2 = 0;
  let hLx1 = 0, hLx2 = 0, hLy1 = 0, hLy2 = 0;
  let hRx1 = 0, hRx2 = 0, hRy1 = 0, hRy2 = 0;

  const offL = Math.floor(rng.next() * pinkLen);
  const offR = (offL + ((pinkLen * 0.57) | 0)) % pinkLen;

  for (let n = 0; n < totalSamples; n++) {
    const t = n / sampleRate;
    const pL = pinkBuf[(offL + n) % pinkLen];
    const pR = pinkBuf[(offR + n) % pinkLen];

    const yL1 = lpBaseL.b0 * pL + lpBaseL.b1 * l1x1 + lpBaseL.b2 * l1x2 - lpBaseL.a1 * l1y1 - lpBaseL.a2 * l1y2;
    l1x2 = l1x1; l1x1 = pL; l1y2 = l1y1; l1y1 = yL1;
    const yL2 = lpAirL.b0 * pL + lpAirL.b1 * l2x1 + lpAirL.b2 * l2x2 - lpAirL.a1 * l2y1 - lpAirL.a2 * l2y2;
    l2x2 = l2x1; l2x1 = pL; l2y2 = l2y1; l2y1 = yL2;

    const yR1 = lpBaseR.b0 * pR + lpBaseR.b1 * r1x1 + lpBaseR.b2 * r1x2 - lpBaseR.a1 * r1y1 - lpBaseR.a2 * r1y2;
    r1x2 = r1x1; r1x1 = pR; r1y2 = r1y1; r1y1 = yR1;
    const yR2 = lpAirR.b0 * pR + lpAirR.b1 * r2x1 + lpAirR.b2 * r2x2 - lpAirR.a1 * r2y1 - lpAirR.a2 * r2y2;
    r2x2 = r2x1; r2x1 = pR; r2y2 = r2y1; r2y1 = yR2;

    // Gentle organic wind gust morphing between 240Hz warm bed and 520Hz sunlit meadow whisper
    const gustL = 0.5 + 0.5 * Math.sin(TWO_PI * 0.085 * t + 0.4 + 0.6 * Math.sin(TWO_PI * 0.037 * t));
    const gustR = 0.5 + 0.5 * Math.sin(TWO_PI * 0.092 * t + 1.9 + 0.5 * Math.sin(TWO_PI * 0.041 * t));

    const rawL = yL1 * (1.0 - 0.55 * gustL) + yL2 * (0.55 * gustL);
    const rawR = yR1 * (1.0 - 0.55 * gustR) + yR2 * (0.55 * gustR);

    // Clean high-pass at 125 Hz so breeze never crowds cello/thunder bass
    const cleanL = hpBreeze.b0 * rawL + hpBreeze.b1 * hLx1 + hpBreeze.b2 * hLx2 - hpBreeze.a1 * hLy1 - hpBreeze.a2 * hLy2;
    hLx2 = hLx1; hLx1 = rawL; hLy2 = hLy1; hLy1 = cleanL;

    const cleanR = hpBreeze.b0 * rawR + hpBreeze.b1 * hRx1 + hpBreeze.b2 * hRx2 - hpBreeze.a1 * hRy1 - hpBreeze.a2 * hRy2;
    hRx2 = hRx1; hRx1 = rawR; hRy2 = hRy1; hRy1 = cleanR;

    // Breathing arc: subtle dusk wind -> gentle golden meadow breeze -> peaceful stillness
    const arc = (0.55 + 0.45 * smoothstep(4.5, 11.5, t)) * (1.0 - smoothstep(23.5, 29.3, t));
    const gainL = 0.046 * arc * (0.68 + 0.32 * gustL);
    const gainR = 0.046 * arc * (0.68 + 0.32 * gustR);

    outL[n] += cleanL * gainL;
    outR[n] += cleanR * gainR;
  }

  // 2. Two ultra-tasteful distant summer-storm thunder swells (around t=2.8s and t=9.2s)
  function addDistantThunder(peakTime, durBefore, durAfter, amplitude, panCenter, warmthHz) {
    const t0 = Math.max(0.0, peakTime - durBefore);
    const t1 = Math.min(duration, peakTime + durAfter);
    const n0 = Math.floor(t0 * sampleRate);
    const n1 = Math.min(totalSamples, Math.ceil(t1 * sampleRate));
    if (n1 <= n0) return;

    // Two cascaded 2-pole low-pass filters (24 dB/oct rolloff) + 32Hz HPF for deep clean rolling rumble
    const lp1 = biquadLowpass(warmthHz, 0.85, sampleRate);
    const lp2 = biquadLowpass(warmthHz * 1.18, 0.72, sampleRate);
    const hp = biquadHighpass(34, 0.707, sampleRate);

    let x1L = 0, x2L = 0, y1L = 0, y2L = 0;
    let u1L = 0, u2L = 0, v1L = 0, v2L = 0;
    let h1L = 0, h2L = 0, g1L = 0, g2L = 0;

    let x1R = 0, x2R = 0, y1R = 0, y2R = 0;
    let u1R = 0, u2R = 0, v1R = 0, v2R = 0;
    let h1R = 0, h2R = 0, g1R = 0, g2R = 0;

    const pOffL = Math.floor(rng.next() * pinkLen);
    const pOffR = (pOffL + ((pinkLen * 0.37) | 0)) % pinkLen;
    const [gL, gR] = panGains(panCenter);

    for (let n = n0; n < n1; n++) {
      const t = n / sampleRate;
      const dt = t - peakTime;

      // Multi-lobe distant storm roll envelope (main distant swell + rolling cloud echo)
      let envMain;
      if (dt < 0) {
        const u = clamp(1.0 + dt / durBefore, 0, 1);
        envMain = u * u * (3.0 - 2.0 * u);
      } else {
        const u = clamp(dt / durAfter, 0, 1);
        envMain = Math.exp(-u * 2.55) * (1.0 - smoothstep(0.75, 1.0, u));
      }
      // Subtle secondary distant cloud rumble echoing ~1.15s after peak
      const dt2 = t - (peakTime + 1.18);
      const echoLobe = 0.42 * Math.exp(-(dt2 * dt2) / 0.55);
      // Organic atmospheric roll undulation (3.5-5 Hz rolling thunder texture)
      const rollMod =
        0.74 +
        0.18 * Math.sin(TWO_PI * 2.3 * t + 0.8) +
        0.12 * Math.sin(TWO_PI * 4.1 * t + 2.1);

      const env = (envMain + echoLobe * (1.0 - smoothstep(t1 - 0.7, t1, t))) * rollMod * amplitude;

      const sL = pinkBuf[(pOffL + n) % pinkLen];
      const sR = pinkBuf[(pOffR + n) % pinkLen];

      const aL = lp1.b0 * sL + lp1.b1 * x1L + lp1.b2 * x2L - lp1.a1 * y1L - lp1.a2 * y2L;
      x2L = x1L; x1L = sL; y2L = y1L; y1L = aL;
      const bL = lp2.b0 * aL + lp2.b1 * u1L + lp2.b2 * u2L - lp2.a1 * v1L - lp2.a2 * v2L;
      u2L = u1L; u1L = aL; v2L = v1L; v1L = bL;
      const cL = hp.b0 * bL + hp.b1 * h1L + hp.b2 * h2L - hp.a1 * g1L - hp.a2 * g2L;
      h2L = h1L; h1L = bL; g2L = g1L; g1L = cL;

      const aR = lp1.b0 * sR + lp1.b1 * x1R + lp1.b2 * x2R - lp1.a1 * y1R - lp1.a2 * y2R;
      x2R = x1R; x1R = sR; y2R = y1R; y1R = aR;
      const bR = lp2.b0 * aR + lp2.b1 * u1R + lp2.b2 * u2R - lp2.a1 * v1R - lp2.a2 * v2R;
      u2R = u1R; u1R = aR; v2R = v1R; v1R = bR;
      const cR = hp.b0 * bR + hp.b1 * h1R + hp.b2 * h2R - hp.a1 * g1R - hp.a2 * g2R;
      h2R = h1R; h1R = bR; g2R = g1R; g1R = cR;

      // Boost since 24dB/oct LPF at ~85Hz attenuates total pink-noise RMS strongly
      const outSigL = cL * env * 4.2 * gL;
      const outSigR = cR * env * 4.2 * gR;
      outL[n] += outSigL;
      outR[n] += outSigR;
      revL[n] += outSigL * 0.28;
      revR[n] += outSigR * 0.28;
    }
  }

  // Thunder #1: brooding distant dusk rumble around t=2.8s (slightly left toward storm clouds)
  addDistantThunder(2.82, 1.35, 3.25, 0.34, -0.22, 92);
  // Thunder #2: softer, warmer departing summer roll around t=9.2s (drifting right as sun breaks)
  addDistantThunder(9.20, 1.20, 3.10, 0.24, 0.18, 84);
}

/**
 * Layer C: Warm Cinema Chamber Strings (D Lydian / D Major 9 Pastoral Harmony)
 * Synthesizes multi-voice detuned bandlimited ensemble strings + lyrical solo line,
 * processed through a woody acoustic body filter and golden-hour brightness arc.
 */
function renderChamberStrings(duration, sampleRate, tables, rng, dryL, dryR, revL, revR) {
  const totalSamples = dryL.length;
  const strL = new Float32Array(totalSamples);
  const strR = new Float32Array(totalSamples);
  const tblSize = tables.size;

  /**
   * Renders a multi-voice detuned bowed string note with delayed organic vibrato,
   * silky cosine legato attack/release, and subtle dynamic expression swell.
   */
  function addStringNote({
    midi,
    tStart,
    tEnd,
    attack = 1.0,
    release = 1.4,
    amp = 0.12,
    pan = 0.0,
    timbre = 'viola',
    voices = 2,
    detuneCents = 5.2,
    vibRate = 4.9,
    vibDepth = 0.0032,
    swellPeakFrac = 0.55,
    swellAmt = 0.18,
  }) {
    const sStart = Math.max(0, Math.floor(tStart * sampleRate));
    const sEnd = Math.min(totalSamples, Math.ceil(tEnd * sampleRate));
    const len = sEnd - sStart;
    if (len <= 32) return;

    const tbl = timbre === 'cello' ? tables.cello : timbre === 'violin' ? tables.violin : tables.viola;
    const baseHz = midiToHz(midi);
    const invSR = 1.0 / sampleRate;
    const attSamps = Math.max(64, Math.floor(attack * sampleRate));
    const relSamps = Math.max(64, Math.floor(release * sampleRate));
    const relStart = Math.max(attSamps * 0.5, len - relSamps);
    const invLen = 1.0 / len;
    const voiceAmp = amp / Math.sqrt(voices);

    for (let v = 0; v < voices; v++) {
      const vNorm = voices === 1 ? 0 : (v / (voices - 1)) * 2.0 - 1.0; // -1..+1
      const cents = vNorm * detuneCents + rng.range(-0.9, 0.9);
      const voiceHz = baseHz * Math.pow(2.0, cents / 1200.0);
      const vPan = clamp(pan + vNorm * 0.16, -0.78, 0.78);
      const [gL, gR] = panGains(vPan);

      const vRate = vibRate * rng.range(0.93, 1.07);
      const vPh0 = rng.next() * TWO_PI;
      const driftRate = rng.range(0.22, 0.42);
      const driftPh0 = rng.next() * TWO_PI;

      let phase = rng.next() * tblSize;
      const baseInc = voiceHz * invSR * tblSize;

      // Update slow modulation every 16 samples for blazing speed + silky continuity
      let modInc = baseInc;
      const BLOCK = 16;

      for (let i = 0; i < len; i++) {
        if ((i & 15) === 0) {
          const tLocal = i * invSR;
          // Delayed vibrato bloom: pure intonation on onset, warming into lyrical vibrato
          const vibOnset = clamp((tLocal - 0.35) / 1.15, 0, 1);
          const vib = Math.sin(TWO_PI * vRate * tLocal + vPh0) * vibDepth * vibOnset;
          const drift = Math.sin(TWO_PI * driftRate * tLocal + driftPh0) * 0.00075;
          modInc = baseInc * (1.0 + vib + drift);
        }

        const idx0 = phase | 0;
        const frac = phase - idx0;
        const sample = tbl[idx0] + (tbl[idx0 + 1] - tbl[idx0]) * frac;

        phase += modInc;
        if (phase >= tblSize) phase -= tblSize;

        // Smooth raised-cosine attack & release (zero clicks, legato velvet)
        let env = 1.0;
        if (i < attSamps) {
          env = 0.5 - 0.5 * Math.cos((i / attSamps) * Math.PI);
        }
        if (i > relStart) {
          const ru = clamp((i - relStart) / Math.max(1, len - relStart), 0, 1);
          env *= 0.5 + 0.5 * Math.cos(ru * Math.PI);
        }

        // Gentle organic bow swell
        const u = i * invLen;
        const swell = 1.0 + swellAmt * Math.sin(Math.pow(u, 0.85 / Math.max(0.25, swellPeakFrac)) * Math.PI);

        const out = sample * env * swell * voiceAmp;
        const outIdx = sStart + i;
        strL[outIdx] += out * gL;
        strR[outIdx] += out * gR;
      }
    }
  }

  // Helper to schedule a full ensemble chord with warm spatial seating (cello low-right, viola center, violin spread)
  function addChord(tStart, tEnd, attack, release, dynamic, notes) {
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const stagger = i * 0.055; // tiny human ensemble breathing stagger
      addStringNote({
        midi: n.midi,
        tStart: Math.max(0, tStart + stagger),
        tEnd,
        attack: attack * (n.attMul ?? 1.0),
        release: release * (n.relMul ?? 1.0),
        amp: dynamic * n.w,
        pan: n.pan,
        timbre: n.timbre,
        voices: n.voices ?? 2,
        detuneCents: n.timbre === 'cello' ? 4.2 : n.timbre === 'violin' ? 6.4 : 5.2,
        vibRate: n.timbre === 'cello' ? 4.4 : n.timbre === 'violin' ? 5.3 : 4.8,
        vibDepth: n.timbre === 'cello' ? 0.0020 : n.timbre === 'violin' ? 0.0038 : 0.0028,
        swellPeakFrac: n.swellPeakFrac ?? 0.55,
        swellAmt: n.swellAmt ?? 0.22,
      });
    }
  }

  // =========================================================================
  // 30.0s PASTORAL D LYDIAN / D MAJOR 9 CINEMA HARMONIC ARC
  // =========================================================================

  // 1) 0.0 - 6.8s: Brooding Storm Dusk — Dmaj7 / D Lydian Veil (cello pedal + dusk harmonies)
  addChord(0.0, 7.1, 1.35, 1.85, 0.145, [
    { midi: 38, w: 1.05, pan: 0.14, timbre: 'cello', voices: 2 },   // D2 deep dusk cello pedal
    { midi: 45, w: 0.80, pan: 0.22, timbre: 'cello', voices: 2 },   // A2 warm fifth
    { midi: 54, w: 0.68, pan: -0.18, timbre: 'viola', voices: 2, attMul: 1.35 }, // F#3 tender third
    { midi: 61, w: 0.50, pan: -0.34, timbre: 'violin', voices: 2, attMul: 1.65 }, // C#4 luminous maj7
  ]);
  // Subtle Lydian G#4 mist emerging as distant thunder swells around t=2.8s
  addStringNote({
    midi: 68, tStart: 2.3, tEnd: 6.8, attack: 1.7, release: 1.9,
    amp: 0.036, pan: 0.36, timbre: 'violin', voices: 2, detuneCents: 6.2,
  });

  // 2) 6.3 - 13.3s: Golden Sky Break — Radiant Gmaj7#11 Sunbreak
  addChord(6.2, 13.5, 1.45, 1.95, 0.178, [
    { midi: 43, w: 1.02, pan: 0.12, timbre: 'cello', voices: 2 },   // G2 warm bass
    { midi: 50, w: 0.82, pan: 0.24, timbre: 'cello', voices: 2 },   // D3 resonant fifth
    { midi: 57, w: 0.52, pan: -0.08, timbre: 'viola', voices: 2 },  // A3 add9 warmth
    { midi: 59, w: 0.68, pan: -0.24, timbre: 'viola', voices: 2 },  // B3 pastoral major 3rd
    { midi: 66, w: 0.62, pan: -0.38, timbre: 'violin', voices: 3 }, // F#4 radiant maj7
    { midi: 73, w: 0.42, pan: 0.34, timbre: 'violin', voices: 2, attMul: 1.45 }, // C#5 Lydian sunbeam #11!
  ]);

  // 3A) 12.8 - 16.4s: Pastoral Yearning — Bm9 / Bm11 (blooming foliage & flowers)
  addChord(12.7, 16.5, 1.20, 1.55, 0.182, [
    { midi: 35, w: 0.62, pan: 0.10, timbre: 'cello', voices: 2 },   // B1 deep rich foundation
    { midi: 47, w: 0.88, pan: 0.18, timbre: 'cello', voices: 2 },   // B2 cello body
    { midi: 54, w: 0.72, pan: -0.10, timbre: 'viola', voices: 2 },  // F#3
    { midi: 57, w: 0.66, pan: 0.22, timbre: 'viola', voices: 2 },   // A3
    { midi: 62, w: 0.64, pan: -0.30, timbre: 'violin', voices: 2 }, // D4
    { midi: 64, w: 0.48, pan: 0.30, timbre: 'violin', voices: 2 },  // E4 add11 yearning
  ]);

  // 3B) 15.8 - 17.8s: Em9 -> 17.2 - 19.1s: A13sus4 (blooming valley lift)
  addChord(15.7, 17.9, 0.85, 1.05, 0.178, [
    { midi: 40, w: 0.92, pan: 0.12, timbre: 'cello', voices: 2 },   // E2
    { midi: 47, w: 0.76, pan: 0.24, timbre: 'cello', voices: 2 },   // B2
    { midi: 55, w: 0.70, pan: -0.14, timbre: 'viola', voices: 2 },  // G3
    { midi: 62, w: 0.62, pan: -0.28, timbre: 'violin', voices: 2 }, // D4
    { midi: 66, w: 0.56, pan: 0.28, timbre: 'violin', voices: 2 },  // F#4
  ]);
  addChord(17.1, 19.2, 0.85, 1.10, 0.185, [
    { midi: 45, w: 0.94, pan: 0.12, timbre: 'cello', voices: 2 },   // A2
    { midi: 52, w: 0.76, pan: 0.22, timbre: 'cello', voices: 2 },   // E3
    { midi: 55, w: 0.64, pan: -0.12, timbre: 'viola', voices: 2 },  // G3
    { midi: 62, w: 0.68, pan: -0.28, timbre: 'violin', voices: 2 }, // D4 sus4
    { midi: 66, w: 0.58, pan: 0.30, timbre: 'violin', voices: 2 },  // F#4 13th
  ]);

  // 4A) 18.4 - 21.0s: Gmaj9 (sculpting luminous impasto petals)
  addChord(18.4, 21.1, 0.95, 1.25, 0.198, [
    { midi: 43, w: 1.00, pan: 0.14, timbre: 'cello', voices: 2 },   // G2
    { midi: 50, w: 0.82, pan: 0.24, timbre: 'cello', voices: 2 },   // D3
    { midi: 57, w: 0.68, pan: -0.10, timbre: 'viola', voices: 2 },  // A3
    { midi: 59, w: 0.72, pan: -0.24, timbre: 'viola', voices: 2 },  // B3
    { midi: 66, w: 0.64, pan: -0.36, timbre: 'violin', voices: 3 }, // F#4
    { midi: 69, w: 0.46, pan: 0.36, timbre: 'violin', voices: 2 },  // A4
  ]);

  // 4B) 20.3 - 23.0s: A9 / A13 (rising anticipation into the golden raking light sweep!)
  addChord(20.3, 23.1, 0.95, 1.35, 0.215, [
    { midi: 45, w: 1.02, pan: 0.12, timbre: 'cello', voices: 2 },   // A2
    { midi: 52, w: 0.80, pan: 0.24, timbre: 'cello', voices: 2 },   // E3
    { midi: 55, w: 0.62, pan: -0.12, timbre: 'viola', voices: 2 },  // G3
    { midi: 59, w: 0.70, pan: -0.26, timbre: 'viola', voices: 2 },  // B3
    { midi: 61, w: 0.68, pan: 0.22, timbre: 'violin', voices: 2 },  // C#4 leading tone to D
    { midi: 64, w: 0.60, pan: -0.38, timbre: 'violin', voices: 3 }, // E4
    { midi: 69, w: 0.48, pan: 0.38, timbre: 'violin', voices: 2 },  // A4
  ]);

  // 5) 22.2 - 29.4s: Luminous Triumphant Golden-Hour Dmaj9 Reveal!
  //    Crests gloriously around t=25.4s (mid-raking grazing light), then breathes down into the hall.
  addChord(22.15, 29.35, 1.55, 2.75, 0.212, [
    { midi: 38, w: 1.12, pan: 0.10, timbre: 'cello', voices: 3, swellPeakFrac: 0.46, swellAmt: 0.30 }, // D2 deep resonant tonic
    { midi: 45, w: 0.88, pan: 0.20, timbre: 'cello', voices: 2, swellPeakFrac: 0.46, swellAmt: 0.26 }, // A2
    { midi: 50, w: 0.80, pan: -0.10, timbre: 'cello', voices: 2, swellPeakFrac: 0.46, swellAmt: 0.26 }, // D3
    { midi: 54, w: 0.78, pan: -0.22, timbre: 'viola', voices: 3, swellPeakFrac: 0.46, swellAmt: 0.28 }, // F#3
    { midi: 57, w: 0.72, pan: 0.26, timbre: 'viola', voices: 2, swellPeakFrac: 0.46, swellAmt: 0.26 },  // A3
    { midi: 64, w: 0.68, pan: -0.34, timbre: 'violin', voices: 3, swellPeakFrac: 0.45, swellAmt: 0.30, relMul: 1.1 }, // E4 golden 9th!
    { midi: 66, w: 0.68, pan: 0.34, timbre: 'violin', voices: 3, swellPeakFrac: 0.45, swellAmt: 0.30, relMul: 1.05 }, // F#4 radiant 10th!
  ]);
  // Radiant upper violin halo blooming exclusively through the 23.0-27.8s grazing-light zenith
  addStringNote({
    midi: 69, tStart: 22.8, tEnd: 28.0, attack: 1.65, release: 2.2,
    amp: 0.076, pan: -0.44, timbre: 'violin', voices: 3, detuneCents: 6.8, swellPeakFrac: 0.48, swellAmt: 0.32,
  }); // A4
  addStringNote({
    midi: 74, tStart: 23.3, tEnd: 27.6, attack: 1.75, release: 2.1,
    amp: 0.064, pan: 0.44, timbre: 'violin', voices: 3, detuneCents: 7.0, swellPeakFrac: 0.46, swellAmt: 0.32,
  }); // D5

  // =========================================================================
  // LYRICAL EXPRESSIVE SOLO CELLO & VIOLIN MELODIC PHRASES (legato singing voice)
  // =========================================================================
  const soloNotes = [
    // Dusk cello sigh (2.2 - 6.2s)
    { midi: 54, t0: 2.20, t1: 3.90, att: 0.60, rel: 0.75, amp: 0.058, pan: 0.16, timbre: 'cello' },  // F#3
    { midi: 57, t0: 3.55, t1: 5.05, att: 0.50, rel: 0.70, amp: 0.062, pan: 0.14, timbre: 'cello' },  // A3
    { midi: 56, t0: 4.70, t1: 6.35, att: 0.48, rel: 0.90, amp: 0.052, pan: 0.14, timbre: 'cello' },  // G#3 Lydian glow
    // Pastoral violin melody through blooming field (12.8 - 20.6s)
    { midi: 66, t0: 12.90, t1: 14.40, att: 0.48, rel: 0.65, amp: 0.054, pan: -0.22, timbre: 'violin' }, // F#4
    { midi: 69, t0: 14.05, t1: 15.65, att: 0.45, rel: 0.70, amp: 0.060, pan: -0.20, timbre: 'violin' }, // A4
    { midi: 67, t0: 15.30, t1: 16.95, att: 0.42, rel: 0.70, amp: 0.056, pan: -0.18, timbre: 'violin' }, // G4
    { midi: 66, t0: 16.65, t1: 18.25, att: 0.42, rel: 0.75, amp: 0.056, pan: -0.18, timbre: 'violin' }, // F#4
    { midi: 64, t0: 17.90, t1: 19.65, att: 0.45, rel: 0.80, amp: 0.054, pan: -0.16, timbre: 'violin' }, // E4
    { midi: 66, t0: 19.25, t1: 21.10, att: 0.48, rel: 0.85, amp: 0.062, pan: -0.16, timbre: 'violin' }, // F#4
    { midi: 69, t0: 20.65, t1: 22.85, att: 0.55, rel: 0.95, amp: 0.072, pan: -0.14, timbre: 'violin' }, // A4 rising
    // Golden-hour soaring climax sigh (22.6 - 27.6s)
    { midi: 71, t0: 22.60, t1: 24.45, att: 0.60, rel: 0.85, amp: 0.070, pan: -0.12, timbre: 'violin' }, // B4
    { midi: 73, t0: 24.05, t1: 25.75, att: 0.55, rel: 0.90, amp: 0.072, pan: -0.10, timbre: 'violin' }, // C#5
    { midi: 74, t0: 25.30, t1: 27.95, att: 0.65, rel: 1.55, amp: 0.078, pan: -0.08, timbre: 'violin' }, // D5 radiant resolution
  ];

  for (let i = 0; i < soloNotes.length; i++) {
    const sn = soloNotes[i];
    addStringNote({
      midi: sn.midi,
      tStart: sn.t0,
      tEnd: sn.t1,
      attack: sn.att,
      release: sn.rel,
      amp: sn.amp,
      pan: sn.pan,
      timbre: sn.timbre,
      voices: 2,
      detuneCents: 3.4,
      vibRate: sn.timbre === 'cello' ? 4.8 : 5.5,
      vibDepth: 0.0044,
      swellPeakFrac: 0.5,
      swellAmt: 0.16,
    });
  }

  // =========================================================================
  // WOODY CHAMBER BODY FILTERING + DYNAMIC GOLDEN-HOUR AIR OPENING
  // =========================================================================
  // Blend between warm intimate low-pass (1950 Hz in brooding dusk) and luminous silk (3900 Hz at golden-hour climax)
  const lpWarm = biquadLowpass(1950, 0.72, sampleRate);
  const lpLush = biquadLowpass(3900, 0.72, sampleRate);
  const hpClean = biquadHighpass(46, 0.707, sampleRate);

  let wLx1 = 0, wLx2 = 0, wLy1 = 0, wLy2 = 0;
  let bLx1 = 0, bLx2 = 0, bLy1 = 0, bLy2 = 0;
  let hLx1 = 0, hLx2 = 0, hLy1 = 0, hLy2 = 0;

  let wRx1 = 0, wRx2 = 0, wRy1 = 0, wRy2 = 0;
  let bRx1 = 0, bRx2 = 0, bRy1 = 0, bRy2 = 0;
  let hRx1 = 0, hRx2 = 0, hRy1 = 0, hRy2 = 0;

  for (let n = 0; n < totalSamples; n++) {
    const t = n / sampleRate;
    const xL = strL[n];
    const xR = strR[n];

    // Brightness opens smoothly from brooding dusk -> golden sky -> radiant relief reveal -> serene dusk rest
    const bright =
      (0.18 + 0.38 * smoothstep(5.5, 13.0, t) + 0.44 * smoothstep(20.5, 25.5, t)) *
      (1.0 - 0.55 * smoothstep(26.2, 29.4, t));

    const yWL = lpWarm.b0 * xL + lpWarm.b1 * wLx1 + lpWarm.b2 * wLx2 - lpWarm.a1 * wLy1 - lpWarm.a2 * wLy2;
    wLx2 = wLx1; wLx1 = xL; wLy2 = wLy1; wLy1 = yWL;
    const yBL = lpLush.b0 * xL + lpLush.b1 * bLx1 + lpLush.b2 * bLx2 - lpLush.a1 * bLy1 - lpLush.a2 * bLy2;
    bLx2 = bLx1; bLx1 = xL; bLy2 = bLy1; bLy1 = yBL;
    const mixL = yWL + (yBL - yWL) * bright;
    const cleanL = hpClean.b0 * mixL + hpClean.b1 * hLx1 + hpClean.b2 * hLx2 - hpClean.a1 * hLy1 - hpClean.a2 * hLy2;
    hLx2 = hLx1; hLx1 = mixL; hLy2 = hLy1; hLy1 = cleanL;

    const yWR = lpWarm.b0 * xR + lpWarm.b1 * wRx1 + lpWarm.b2 * wRx2 - lpWarm.a1 * wRy1 - lpWarm.a2 * wRy2;
    wRx2 = wRx1; wRx1 = xR; wRy2 = wRy1; wRy1 = yWR;
    const yBR = lpLush.b0 * xR + lpLush.b1 * bRx1 + lpLush.b2 * bRx2 - lpLush.a1 * bRy1 - lpLush.a2 * bRy2;
    bRx2 = bRx1; bRx1 = xR; bRy2 = bRy1; bRy1 = yBR;
    const mixR = yWR + (yBR - yWR) * bright;
    const cleanR = hpClean.b0 * mixR + hpClean.b1 * hRx1 + hpClean.b2 * hRx2 - hpClean.a1 * hRy1 - hpClean.a2 * hRy2;
    hRx2 = hRx1; hRx1 = mixR; hRy2 = hRy1; hRy1 = cleanR;

    // 62% dry warmth + 48% lush wooden concert-hall reverb send
    dryL[n] += cleanL * 0.62;
    dryR[n] += cleanR * 0.62;
    revL[n] += cleanL * 0.48;
    revR[n] += cleanR * 0.48;
  }
}

/**
 * Layer D: Delicate Felt-Piano & Plucked Concert Harp Sunbeam Motifs
 * Fast allocation-free coupled-form harmonic oscillators with natural acoustic high-frequency damping.
 */
function renderFeltPianoAndHarp(duration, sampleRate, pinkBuf, rng, dryL, dryR, revL, revR) {
  const totalSamples = dryL.length;
  const pinkLen = pinkBuf.length;

  /**
   * Synthesize one acoustic felt-piano or concert-harp note using 4 coupled-form harmonic
   * phasors (zero trig inside the inner sample loop!) with natural frequency-dependent decay.
   */
  function addPluckedNote(midi, tStart, amp, pan, isHarp) {
    const sStart = Math.floor(tStart * sampleRate);
    if (sStart < 0 || sStart >= totalSamples) return;

    const freq = midiToHz(midi);
    // Natural acoustic register decay: lower notes ring longer, upper notes sparkle crisply
    const regFactor = clamp(1.25 - (midi - 54) * 0.018, 0.48, 1.35);
    const noteDur = (isHarp ? 2.85 : 3.25) * regFactor;
    const nLen = Math.min(totalSamples - sStart, Math.ceil(noteDur * sampleRate));
    if (nLen < 64) return;

    const [gL, gR] = panGains(pan);
    const invSR = 1.0 / sampleRate;

    // 4 warm harmonics with natural string stiffness inharmonicity
    const inharm = isHarp ? 0.00008 : 0.00022;
    const hWeights = isHarp
      ? [1.0, 0.46, 0.22, 0.09]
      : [1.0, 0.56, 0.24, 0.08];
    const hTau = isHarp
      ? [1.18 * regFactor, 0.52 * regFactor, 0.22 * regFactor, 0.095 * regFactor]
      : [1.38 * regFactor, 0.66 * regFactor, 0.26 * regFactor, 0.105 * regFactor];

    const c = new Float64Array(4);
    const s = new Float64Array(4);
    const dc = new Float64Array(4);
    const ds = new Float64Array(4);
    const env = new Float64Array(4);
    const dec = new Float64Array(4);

    for (let k = 0; k < 4; k++) {
      const m = k + 1;
      const fH = freq * m * Math.sqrt(1.0 + inharm * m * m);
      if (fH >= sampleRate * 0.42) {
        env[k] = 0;
        dc[k] = 1;
        ds[k] = 0;
        dec[k] = 0;
        continue;
      }
      const w = TWO_PI * fH * invSR;
      const ph0 = rng.next() * 0.35;
      c[k] = Math.cos(ph0);
      s[k] = Math.sin(ph0);
      dc[k] = Math.cos(w);
      ds[k] = Math.sin(w);
      env[k] = hWeights[k];
      dec[k] = Math.exp(-invSR / Math.max(0.02, hTau[k]));
    }

    // Soft rounded felt-hammer / finger-pluck onset (no harsh click!)
    const attSamps = Math.max(32, Math.floor((isHarp ? 0.0075 : 0.017) * sampleRate));
    // Subtle organic felt hammer knock (low-passed pink noise ~16ms)
    const knockLen = Math.min(nLen, Math.floor((isHarp ? 0.009 : 0.020) * sampleRate));
    const knockLp = biquadLowpass(isHarp ? 1400 : 480, 0.707, sampleRate);
    let kx1 = 0, kx2 = 0, ky1 = 0, ky2 = 0;
    const pOff = Math.floor(rng.next() * pinkLen);

    const drySend = isHarp ? 0.56 : 0.64;
    const revSend = isHarp ? 0.54 : 0.42;

    let c0 = c[0], s0 = s[0], dc0 = dc[0], ds0 = ds[0], e0 = env[0], d0 = dec[0];
    let c1 = c[1], s1 = s[1], dc1 = dc[1], ds1 = ds[1], e1 = env[1], d1 = dec[1];
    let c2 = c[2], s2 = s[2], dc2 = dc[2], ds2 = ds[2], e2 = env[2], d2 = dec[2];
    let c3 = c[3], s3 = s[3], dc3 = dc[3], ds3 = ds[3], e3 = env[3], d3 = dec[3];

    // Gentle end-of-note release guard so note never truncates
    const tailFadeStart = Math.max(attSamps, nLen - Math.floor(0.18 * sampleRate));
    const invTailFade = 1.0 / Math.max(1, nLen - tailFadeStart);

    for (let i = 0; i < nLen; i++) {
      // Advance 4 coupled-form harmonic oscillators
      const nc0 = c0 * dc0 - s0 * ds0;
      const ns0 = s0 * dc0 + c0 * ds0;
      c0 = nc0; s0 = ns0;

      const nc1 = c1 * dc1 - s1 * ds1;
      const ns1 = s1 * dc1 + c1 * ds1;
      c1 = nc1; s1 = ns1;

      const nc2 = c2 * dc2 - s2 * ds2;
      const ns2 = s2 * dc2 + c2 * ds2;
      c2 = nc2; s2 = ns2;

      const nc3 = c3 * dc3 - s3 * ds3;
      const ns3 = s3 * dc3 + c3 * ds3;
      c3 = nc3; s3 = ns3;

      let v = s0 * e0 + s1 * e1 + s2 * e2 + s3 * e3;
      e0 *= d0; e1 *= d1; e2 *= d2; e3 *= d3;

      if (i < attSamps) {
        const u = i / attSamps;
        v *= 0.5 - 0.5 * Math.cos(u * Math.PI);
      } else if (i > tailFadeStart) {
        const u = (i - tailFadeStart) * invTailFade;
        v *= 0.5 + 0.5 * Math.cos(u * Math.PI);
      }

      if (i < knockLen) {
        const p = pinkBuf[(pOff + i) % pinkLen];
        const kOut = knockLp.b0 * p + knockLp.b1 * kx1 + knockLp.b2 * kx2 - knockLp.a1 * ky1 - knockLp.a2 * ky2;
        kx2 = kx1; kx1 = p; ky2 = ky1; ky1 = kOut;
        const kEnv = Math.sin((i / knockLen) * Math.PI);
        v += kOut * kEnv * (isHarp ? 0.045 : 0.075);
      }

      const out = v * amp;
      const idx = sStart + i;
      dryL[idx] += out * gL * drySend;
      dryR[idx] += out * gR * drySend;
      revL[idx] += out * gL * revSend;
      revR[idx] += out * gR * revSend;
    }
  }

  // Curated pastoral D Lydian / D Major 9 Felt-Piano & Sunbeam Harp score (9.0s - 27.0s)
  // Format: [timeSec, midi, velocity, isHarp, pan]
  const events = [
    // --- Phase 2: Golden Sky Break (8.9 - 12.6s) — tender felt-piano sunbeams in Gmaj7#11 ---
    [8.90, 66, 0.055, false, -0.18], // F#4
    [9.45, 73, 0.048, false, 0.22],  // C#5 (Lydian sparkle)
    [10.05, 71, 0.052, false, 0.08], // B4
    [10.72, 69, 0.050, false, -0.06], // A4
    [11.35, 74, 0.054, true, 0.28],  // D5 harp glint
    [11.68, 73, 0.045, true, 0.16],  // C#5
    [12.05, 66, 0.052, false, -0.14], // F#4

    // --- Phase 3: Sculpting Blooms & Foliage (12.8 - 18.6s) — pastoral stereo interplay ---
    // Bm9 bloom
    [12.95, 62, 0.058, false, -0.22], // D4
    [13.38, 66, 0.054, true, 0.14],   // F#4
    [13.80, 69, 0.058, false, -0.08], // A4
    [14.22, 76, 0.048, true, 0.34],   // E5
    [14.70, 74, 0.052, false, 0.16],  // D5
    [15.18, 69, 0.054, true, -0.18],  // A4
    // Em9 golden meadow sway
    [15.85, 64, 0.058, false, -0.24], // E4
    [16.22, 67, 0.052, true, -0.06],  // G4
    [16.60, 71, 0.058, false, 0.18],  // B4
    [16.96, 74, 0.050, true, 0.34],   // D5
    // A13sus4 pastoral lift
    [17.42, 62, 0.056, false, -0.20], // D4
    [17.78, 66, 0.058, true, 0.06],   // F#4
    [18.14, 69, 0.060, false, 0.22],  // A4
    [18.48, 76, 0.052, true, 0.38],   // E5

    // --- Phase 4: Impasto Petals & Finishing Highlights (18.9 - 22.0s) — ascending golden figures ---
    // Gmaj9
    [18.92, 59, 0.056, false, -0.28], // B3
    [19.24, 62, 0.054, true, -0.14],  // D4
    [19.56, 66, 0.060, true, 0.04],   // F#4
    [19.88, 69, 0.062, false, 0.20],  // A4
    [20.20, 71, 0.056, true, 0.34],   // B4
    // A13 anticipation climb
    [20.58, 61, 0.058, false, -0.24], // C#4
    [20.88, 64, 0.058, true, -0.10],  // E4
    [21.18, 69, 0.064, true, 0.08],   // A4
    [21.48, 73, 0.062, false, 0.24],  // C#5
    [21.78, 76, 0.058, true, 0.38],   // E5

    // --- Phase 5: Impasto Relief Light Sweep (22.2 - 26.8s) — SHIMMERING SUNBEAM HARP & FELT-PIANO ARPEGGIO ---
    // Sweeping upward Dmaj9 harp cascade catching the grazing golden raking light!
    [22.22, 50, 0.068, false, -0.34], // D3 warm felt-piano anchor
    [22.38, 57, 0.060, true, -0.28],  // A3
    [22.55, 62, 0.064, true, -0.18],  // D4
    [22.72, 64, 0.066, true, -0.08],  // E4
    [22.90, 66, 0.070, true, 0.04],   // F#4
    [23.08, 69, 0.072, true, 0.16],   // A4
    [23.28, 73, 0.068, true, 0.28],   // C#5
    [23.48, 74, 0.072, false, 0.36],  // D5 luminous felt-piano bell
    [23.70, 76, 0.066, true, 0.42],   // E5
    [23.94, 78, 0.064, true, 0.46],   // F#5 sunlit crest!

    // Second shimmering sunbeam ripple across the mid-sweep grazing zenith (24.4 - 26.8s)
    [24.42, 62, 0.060, false, -0.26], // D4
    [24.64, 66, 0.062, true, -0.12],  // F#4
    [24.86, 69, 0.066, true, 0.04],   // A4
    [25.10, 76, 0.068, true, 0.22],   // E5
    [25.36, 78, 0.064, false, 0.34],  // F#5
    [25.64, 81, 0.052, true, 0.42],   // A5 crystalline sunbeam apex
    // Gentle descending golden-hour sigh into peaceful hall tail
    [26.02, 76, 0.052, false, 0.18],  // E5
    [26.38, 74, 0.054, true, -0.06],  // D5
    [26.78, 69, 0.048, false, -0.20], // A4 final serene echo
  ];

  for (let i = 0; i < events.length; i++) {
    const [t, midi, vel, isHarp, pan] = events[i];
    // Subtle human micro-timing (+/- 12ms) deterministic via rng
    const jitter = rng.range(-0.012, 0.012);
    const tReal = clamp(t + jitter, 0.1, duration - 1.2);
    addPluckedNote(midi, tReal, vel * 1.28 * rng.range(0.94, 1.06), pan, isHarp);
  }
}

/**
 * Layer E: Warm Wooden Concert-Hall Stereo Reverb (Schroeder / Freeverb architecture)
 * 8 low-pass-damped comb filters + 4 series allpass diffusers per channel, 24ms pre-delay,
 * and 115Hz return high-pass so reverb blooms like a warm wooden hall (never metallic or muddy!).
 */
function applyConcertHallReverb(revInL, revInR, sampleRate, dryL, dryR, outL, outR) {
  const N = dryL.length;
  const scale = sampleRate / 44100.0;

  // Classic Jezar Freeverb prime-tuned delay lengths + stereo spread
  const combBase = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
  const allpassBase = [556, 441, 341, 225];
  const stereoSpread = Math.round(23 * scale);

  const preDelaySamps = Math.max(1, Math.round(0.024 * sampleRate));
  const preL = new Float32Array(preDelaySamps);
  const preR = new Float32Array(preDelaySamps);
  let preIdx = 0;

  const feedback = 0.842; // Rich ~2.4s warm wooden concert hall RT60
  const damp1 = 0.44;     // Warm wooden absorption (absorbs harsh highs cleanly)
  const damp2 = 1.0 - damp1;
  const apGain = 0.5;

  function makeChannelBank(spread) {
    const combs = combBase.map((len) => {
      const sz = Math.max(32, Math.round(len * scale) + spread);
      return { buf: new Float32Array(sz), len: sz, idx: 0, store: 0 };
    });
    const allpasses = allpassBase.map((len) => {
      const sz = Math.max(16, Math.round(len * scale) + spread);
      return { buf: new Float32Array(sz), len: sz, idx: 0 };
    });
    return { combs, allpasses };
  }

  const bankL = makeChannelBank(0);
  const bankR = makeChannelBank(stereoSpread);

  // Clean high-pass on reverb wet return (115 Hz) + silky top shelf damping (5400 Hz)
  const hpWet = biquadHighpass(115, 0.707, sampleRate);
  const lpWet = biquadLowpass(5200, 0.707, sampleRate);

  let hx1L = 0, hx2L = 0, hy1L = 0, hy2L = 0;
  let lx1L = 0, lx2L = 0, ly1L = 0, ly2L = 0;
  let hx1R = 0, hx2R = 0, hy1R = 0, hy2R = 0;
  let lx1R = 0, lx2R = 0, ly1R = 0, ly2R = 0;

  const cL = bankL.combs;
  const aL = bankL.allpasses;
  const cR = bankR.combs;
  const aR = bankR.allpasses;

  for (let n = 0; n < N; n++) {
    // Stereo-blended pre-delay input for enveloping natural hall cross-reflection
    const inL = revInL[n] * 0.74 + revInR[n] * 0.26;
    const inR = revInR[n] * 0.74 + revInL[n] * 0.26;

    const pdL = preL[preIdx];
    const pdR = preR[preIdx];
    preL[preIdx] = inL;
    preR[preIdx] = inR;
    preIdx++;
    if (preIdx >= preDelaySamps) preIdx = 0;

    // 8 parallel damped comb filters (L)
    let sumL = 0;
    for (let k = 0; k < 8; k++) {
      const cb = cL[k];
      const idx = cb.idx;
      const out = cb.buf[idx];
      const st = out * damp2 + cb.store * damp1;
      cb.store = st;
      cb.buf[idx] = pdL + st * feedback;
      cb.idx = idx + 1 >= cb.len ? 0 : idx + 1;
      sumL += out;
    }

    // 8 parallel damped comb filters (R)
    let sumR = 0;
    for (let k = 0; k < 8; k++) {
      const cb = cR[k];
      const idx = cb.idx;
      const out = cb.buf[idx];
      const st = out * damp2 + cb.store * damp1;
      cb.store = st;
      cb.buf[idx] = pdR + st * feedback;
      cb.idx = idx + 1 >= cb.len ? 0 : idx + 1;
      sumR += out;
    }

    sumL *= 0.145;
    sumR *= 0.145;

    // 4 series allpass diffusers (L & R)
    for (let k = 0; k < 4; k++) {
      const ap = aL[k];
      const idx = ap.idx;
      const bufOut = ap.buf[idx];
      ap.buf[idx] = sumL + bufOut * apGain;
      sumL = bufOut - sumL;
      ap.idx = idx + 1 >= ap.len ? 0 : idx + 1;
    }
    for (let k = 0; k < 4; k++) {
      const ap = aR[k];
      const idx = ap.idx;
      const bufOut = ap.buf[idx];
      ap.buf[idx] = sumR + bufOut * apGain;
      sumR = bufOut - sumR;
      ap.idx = idx + 1 >= ap.len ? 0 : idx + 1;
    }

    // Filter wet return for warm wooden hall tone
    const hL = hpWet.b0 * sumL + hpWet.b1 * hx1L + hpWet.b2 * hx2L - hpWet.a1 * hy1L - hpWet.a2 * hy2L;
    hx2L = hx1L; hx1L = sumL; hy2L = hy1L; hy1L = hL;
    const wL = lpWet.b0 * hL + lpWet.b1 * lx1L + lpWet.b2 * lx2L - lpWet.a1 * ly1L - lpWet.a2 * ly2L;
    lx2L = lx1L; lx1L = hL; ly2L = ly1L; ly1L = wL;

    const hR = hpWet.b0 * sumR + hpWet.b1 * hx1R + hpWet.b2 * hx2R - hpWet.a1 * hy1R - hpWet.a2 * hy2R;
    hx2R = hx1R; hx1R = sumR; hy2R = hy1R; hy1R = hR;
    const wR = lpWet.b0 * hR + lpWet.b1 * lx1R + lpWet.b2 * lx2R - lpWet.a1 * ly1R - lpWet.a2 * ly2R;
    lx2R = lx1R; lx1R = hR; ly2R = ly1R; ly1R = wR;

    outL[n] = dryL[n] + wL * 0.68;
    outR[n] = dryR[n] + wR * 0.68;
  }
}

/**
 * Mastering Stage:
 * - 18 Hz DC blocker
 * - Smooth calibrated gain targeting warm integrated loudness (~ -15.5 dB RMS)
 * - Clean stereo-linked envelope limiter + soft knee targeting peak ~ -1.5 dBFS (~0.84)
 * - Silky 0.18s fade-in and 0.80s fade-out to exact 0.0 at t=duration
 */
function masterStereo(left, right, sampleRate) {
  const N = left.length;

  // 1. DC Blocker (1-pole high-pass ~18Hz) + measure initial RMS
  const dcR = Math.exp((-TWO_PI * 18.0) / sampleRate);
  let prevInL = 0, prevOutL = 0;
  let prevInR = 0, prevOutR = 0;
  let sumSq = 0;

  for (let n = 0; n < N; n++) {
    const xL = Number.isFinite(left[n]) ? left[n] : 0;
    const xR = Number.isFinite(right[n]) ? right[n] : 0;
    const yL = xL - prevInL + dcR * prevOutL;
    const yR = xR - prevInR + dcR * prevOutR;
    prevInL = xL; prevOutL = yL;
    prevInR = xR; prevOutR = yR;
    left[n] = yL;
    right[n] = yR;
    sumSq += yL * yL + yR * yR;
  }

  const rawRms = Math.sqrt(sumSq / (2 * N)) || 1e-6;
  // Target warm museum-cinema integrated loudness (~ -15.2 dB RMS = 0.174 linear)
  const targetRms = 0.174;
  const trimGain = clamp(targetRms / rawRms, 0.35, 3.2);

  // 2. Stereo-linked smooth peak limiter + soft saturation knee targeting ceiling ~0.84 (-1.51 dBFS)
  const ceiling = 0.84;
  const thresh = 0.72;
  const attCoef = Math.exp(-1.0 / (0.004 * sampleRate)); // 4ms smooth attack
  const relCoef = Math.exp(-1.0 / (0.110 * sampleRate)); // 110ms transparent release
  let env = 0;

  const fadeInSamps = Math.min(N, Math.round(0.18 * sampleRate));
  const fadeOutSamps = Math.min(N, Math.round(0.80 * sampleRate));
  const fadeOutStart = Math.max(0, N - fadeOutSamps);
  const hardZeroTail = Math.min(N, Math.round(0.03 * sampleRate)); // last 30ms pure exact 0.0

  let finalPeak = 0;
  let finalSumSq = 0;

  for (let n = 0; n < N; n++) {
    let sL = left[n] * trimGain;
    let sR = right[n] * trimGain;

    const absMax = Math.max(Math.abs(sL), Math.abs(sR));
    if (absMax > env) {
      env = attCoef * env + (1.0 - attCoef) * absMax;
    } else {
      env = relCoef * env + (1.0 - relCoef) * absMax;
    }

    let limGain = 1.0;
    if (env > thresh) {
      // Smooth soft-knee compression above thresh toward ceiling
      const over = env - thresh;
      const compressed = thresh + (ceiling - thresh) * Math.tanh(over / (ceiling - thresh));
      limGain = compressed / env;
    }

    sL *= limGain;
    sR *= limGain;

    // Transparent safety soft-clip guard right at ceiling
    if (Math.abs(sL) > ceiling * 0.96) {
      const sign = sL < 0 ? -1 : 1;
      const ex = (Math.abs(sL) - ceiling * 0.96) / (ceiling * 0.04);
      sL = sign * (ceiling * 0.96 + ceiling * 0.04 * Math.tanh(ex));
    }
    if (Math.abs(sR) > ceiling * 0.96) {
      const sign = sR < 0 ? -1 : 1;
      const ex = (Math.abs(sR) - ceiling * 0.96) / (ceiling * 0.04);
      sR = sign * (ceiling * 0.96 + ceiling * 0.04 * Math.tanh(ex));
    }

    // Smooth raised-cosine fade-in (0.18s) and fade-out (0.80s) to exact 0.0 at end
    let fade = 1.0;
    if (n < fadeInSamps) {
      fade *= 0.5 - 0.5 * Math.cos((n / fadeInSamps) * Math.PI);
    }
    if (n >= N - hardZeroTail) {
      fade = 0.0;
    } else if (n >= fadeOutStart) {
      const u = (n - fadeOutStart) / Math.max(1, N - hardZeroTail - fadeOutStart);
      fade *= 0.5 + 0.5 * Math.cos(u * Math.PI);
    }

    sL *= fade;
    sR *= fade;

    left[n] = sL;
    right[n] = sR;

    const aL = Math.abs(sL);
    const aR = Math.abs(sR);
    if (aL > finalPeak) finalPeak = aL;
    if (aR > finalPeak) finalPeak = aR;
    finalSumSq += sL * sL + sR * sR;
  }

  const finalRms = Math.sqrt(finalSumSq / (2 * N)) || 1e-12;
  const rmsDb = 20.0 * Math.log10(finalRms);
  const peakDb = 20.0 * Math.log10(Math.max(finalPeak, 1e-12));

  return {
    peak: finalPeak,
    peakDb,
    rmsDb,
  };
}

/**
 * Renders the full deterministic 30.0s stereo soundtrack & stroke-synced foley.
 *
 * @param {object} strokes - Stroke dataset from generateStrokes(scene, seed)
 * @param {number} [duration=30.0] - Soundtrack length in seconds
 * @param {number} [sampleRate=48000] - Output sample rate in Hz
 * @param {number} [seed=20260428] - Deterministic PRNG seed
 * @returns {{ left: Float32Array, right: Float32Array, sampleRate: number, duration: number, stats: { peak: number, peakDb: number, rmsDb: number, strokeEvents: number } }}
 */
export function renderSoundtrackStereo(
  strokes,
  duration = 30.0,
  sampleRate = AUDIO_SAMPLE_RATE,
  seed = 20260428
) {
  const dur = Number.isFinite(duration) && duration > 0 ? duration : 30.0;
  const sr = Number.isFinite(sampleRate) && sampleRate >= 8000 ? Math.round(sampleRate) : AUDIO_SAMPLE_RATE;
  const totalSamples = Math.max(1, Math.round(dur * sr));

  const rngFoley = createPRNG((seed ^ 0x1a2b3c4d) >>> 0);
  const rngAtmo = createPRNG((seed ^ 0x5e6f7a8b) >>> 0);
  const rngMusic = createPRNG((seed ^ 0x9c0d1e2f) >>> 0);
  const rngPink = createPRNG((seed ^ 0x3b4c5d6e) >>> 0);

  // Precompute shared deterministic velvety pink-noise buffer (6 seconds) & bandlimited string tables
  const pinkBuf = createPinkNoiseBuffer(Math.round(sr * 6.0), rngPink);
  const stringTables = createStringWavetables(2048);

  const dryL = new Float32Array(totalSamples);
  const dryR = new Float32Array(totalSamples);
  const revL = new Float32Array(totalSamples);
  const revR = new Float32Array(totalSamples);

  // Layer A: Stroke-Synchronized Tactile Oil-Painting Foley
  const strokeEvents = renderStrokeFoley(strokes, dur, sr, pinkBuf, rngFoley, dryL, dryR, revL, revR);

  // Layer B: Pastoral Stormy Golden-Hour Atmosphere (meadow breeze + distant summer thunder)
  renderAtmosphere(dur, sr, pinkBuf, rngAtmo, dryL, dryR, revL, revR);

  // Layer C: Warm Cinema Chamber Strings (D Lydian / D Major 9)
  renderChamberStrings(dur, sr, stringTables, rngMusic, dryL, dryR, revL, revR);

  // Layer D: Delicate Felt-Piano & Plucked Concert Harp Sunbeam Motifs
  renderFeltPianoAndHarp(dur, sr, pinkBuf, rngMusic, dryL, dryR, revL, revR);

  // Layer E: Warm Wooden Concert-Hall Stereo Reverb
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);
  applyConcertHallReverb(revL, revR, sr, dryL, dryR, left, right);

  // Mastering: DC-blocker, integrated loudness trim, smooth limiter, clean fade-in/out
  const masterStats = masterStereo(left, right, sr);

  return {
    left,
    right,
    sampleRate: sr,
    duration: dur,
    stats: {
      peak: masterStats.peak,
      peakDb: masterStats.peakDb,
      rmsDb: masterStats.rmsDb,
      strokeEvents,
    },
  };
}
