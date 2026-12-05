/**
 * Deterministic coarse-to-fine curved bristly oil-paint stroke engine
 * for "Impasto Sunflower Field".
 *
 * Transforms the procedural reference scene from src/scene.js into ~11,500-13,500
 * expressive curved hog-bristle oil strokes & thick palette-knife impasto dabs
 * that repaint the canvas live from t = 0.0s to t = 23.7s, culminating in the
 * dramatic impasto raking-light sweep (20.5s - 30.0s).
 */

import { createPRNG, createNoise2D } from './prng.js';

export const DURATION = 30.0;

const POINTS_PER_STROKE = 12;
const GOLDEN_ANGLE = 2.399963229728653;

// Region IDs from src/scene.js
const REG_SKY = 0;
const REG_SUN_GLOW = 1;
const REG_HILLS = 2;
const REG_MID_FIELD = 3;
const REG_FOLIAGE = 4;
const REG_PETAL = 5;
const REG_SEED_DISC = 6;

// Brush tip / pressure profile types
const PROFILE_WASH = 0;
const PROFILE_FILBERT = 1;
const PROFILE_IMPASTO = 2;
const PROFILE_PETAL = 3;
const PROFILE_KNIFE = 4;
const PROFILE_DAB = 5;

const PHASES = [
  { name: 'Underpainting & Broad Block-In', start: 0.0, end: 6.2 },
  { name: 'Sky & Field Massing', start: 5.2, end: 12.8 },
  { name: 'Sculpting Blooms & Foliage', start: 11.8, end: 19.2 },
  { name: 'Impasto Petals & Finishing Highlights', start: 18.0, end: 23.6 },
  { name: 'Impasto Relief Light Sweep', start: 20.5, end: 30.0 },
];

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

/**
 * Fast zero-allocation scene sampler directly reading scene typed arrays.
 */
function sampleFast(scene, nx, ny, out) {
  const w = scene.width;
  const h = scene.height;
  const cx = nx < 0 ? 0 : nx > 1 ? 1 : nx;
  const cy = ny < 0 ? 0 : ny > 1 ? 1 : ny;
  const px = Math.min(w - 1, (cx * w) | 0);
  const py = Math.min(h - 1, (cy * h) | 0);
  const idx = py * w + px;
  const cIdx = idx << 2;
  const fIdx = idx << 1;

  const col = scene.colorData;
  out.r = col[cIdx] * (1 / 255);
  out.g = col[cIdx + 1] * (1 / 255);
  out.b = col[cIdx + 2] * (1 / 255);

  let fx = scene.flowData[fIdx];
  let fy = scene.flowData[fIdx + 1];
  const fl = Math.hypot(fx, fy);
  if (fl > 1e-5) {
    fx /= fl;
    fy /= fl;
  } else {
    fx = 1.0;
    fy = 0.0;
  }
  out.fx = fx;
  out.fy = fy;
  out.region = scene.regionData[idx];
  out.importance = scene.importanceData[idx];
  return out;
}

/**
 * Determines whether a stroke starting in `startReg` may continue across `nextReg`
 * on the given painting layer (0=broad underpainting .. 4=finest accents).
 */
function canCrossRegion(startReg, nextReg, layer, ny) {
  if (startReg === nextReg) return true;
  const startSky = startReg === REG_SKY || startReg === REG_SUN_GLOW;
  const nextSky = nextReg === REG_SKY || nextReg === REG_SUN_GLOW;

  if (layer === 0) {
    // Broad block-in sweeps freely within sky or within land; crisp separation only at horizon!
    return startSky === nextSky;
  }
  // Always let sky & golden cloud billows blend organically across REG_SKY <-> REG_SUN_GLOW
  // so strokes NEVER chop into embossed zipper bricks along the sun-glow boundary!
  if (startSky && nextSky) {
    return true;
  }
  if (layer === 1) {
    if (startReg === REG_HILLS) return nextReg === REG_HILLS;
    if (startReg === REG_MID_FIELD) {
      return nextReg === REG_MID_FIELD || nextReg === REG_FOLIAGE || (ny < 0.72 && nextReg === REG_PETAL);
    }
    if (startReg === REG_FOLIAGE) {
      return nextReg === REG_FOLIAGE || nextReg === REG_MID_FIELD;
    }
    if (startReg === REG_PETAL) {
      return nextReg === REG_PETAL || nextReg === REG_MID_FIELD;
    }
    if (startReg === REG_SEED_DISC) {
      return nextReg === REG_SEED_DISC;
    }
    return false;
  }
  if (layer === 2) {
    if (startReg === REG_HILLS) return nextReg === REG_HILLS;
    if (startReg === REG_MID_FIELD) {
      return nextReg === REG_MID_FIELD || nextReg === REG_FOLIAGE || (ny < 0.68 && nextReg === REG_PETAL);
    }
    if (startReg === REG_FOLIAGE) {
      return nextReg === REG_FOLIAGE;
    }
    return false;
  }
  // Layers 3 & 4: razor-crisp boundaries for foreground petals, seed discs, leaves, hills
  return false;
}

/**
 * Rotate vector (dx, dy) toward target (tx, ty) while clamping maximum turning angle
 * to prevent self-intersecting brush ribbons on high-curvature streamlines.
 */
function turnClamped(dx, dy, tx, ty, maxTurnRad) {
  const dot = clamp(dx * tx + dy * ty, -1, 1);
  const cross = dx * ty - dy * tx;
  const angle = Math.atan2(cross, dot);
  const clamped = clamp(angle, -maxTurnRad, maxTurnRad);
  const c = Math.cos(clamped);
  const s = Math.sin(clamped);
  let rx = dx * c - dy * s;
  let ry = dx * s + dy * c;
  const len = Math.hypot(rx, ry) || 1;
  return [rx / len, ry / len];
}

/**
 * Computes rich, oil-palette-authentic primary & multi-loaded secondary pigment colors
 * for a stroke, avoiding muddy grey shifts and preserving warm golden vibrancy.
 */
function mixPainterlyPigments(r, g, b, region, layer, rng, out) {
  const tempJitter = (rng.next() - 0.5) * (layer === 0 ? 0.08 : layer === 1 ? 0.068 : 0.055);
  const valJitter = (rng.next() - 0.5) * (layer === 0 ? 0.055 : 0.042);

  let pr = r + tempJitter * 0.85 + valJitter;
  let pg = g + tempJitter * 0.25 + valJitter;
  let pb = b - tempJitter * 0.80 + valJitter;

  // Gentle oil-pigment chroma boost (luminous oil pigments, never dull)
  const luma = pr * 0.299 + pg * 0.587 + pb * 0.114;
  const satBoost =
    region === REG_PETAL ? 1.12 :
    region === REG_SUN_GLOW ? 1.10 :
    region === REG_MID_FIELD ? 1.08 :
    region === REG_SEED_DISC ? 1.06 :
    1.05;

  pr = luma + (pr - luma) * satBoost;
  pg = luma + (pg - luma) * satBoost;
  pb = luma + (pb - luma) * satBoost;

  // Warm raw-sienna / ochre imprimatura harmony on early Layer 0 strokes
  if (layer === 0 && rng.next() < 0.45) {
    pr = lerp(pr, pr * 0.92 + 0.085, 0.20);
    pg = lerp(pg, pg * 0.90 + 0.052, 0.20);
    pb = lerp(pb, pb * 0.88 + 0.022, 0.20);
  }

  pr = clamp(pr, 0.015, 0.985);
  pg = clamp(pg, 0.015, 0.985);
  pb = clamp(pb, 0.015, 0.985);

  // Secondary multi-loaded pigment on artist's brush
  let sr = pr;
  let sg = pg;
  let sb = pb;
  const branch = rng.next();

  if (region === REG_SKY) {
    if (luma < 0.36) {
      // Brooding Prussian-indigo / Payne's grey <-> ultramarine OR smoky violet-umber
      if (branch < 0.56) {
        sr = pr - 0.040;
        sg = pg - 0.012;
        sb = pb + 0.095;
      } else {
        sr = pr + 0.072;
        sg = pg + 0.016;
        sb = pb + 0.036;
      }
    } else {
      // Warm backlit storm mist <-> amber-ochre or cool slate-cerulean
      if (branch < 0.54) {
        sr = pr + 0.085;
        sg = pg + 0.055;
        sb = pb - 0.035;
      } else {
        sr = pr - 0.050;
        sg = pg + 0.008;
        sb = pb + 0.085;
      }
    }
  } else if (region === REG_SUN_GLOW) {
    // Radiant golden-amber / apricot <-> sunlit Naples yellow-ivory
    if (branch < 0.52) {
      sr = pr + 0.085;
      sg = pg + 0.070;
      sb = pb + 0.020;
    } else {
      sr = pr + 0.080;
      sg = pg - 0.025;
      sb = pb - 0.085;
    }
  } else if (region === REG_HILLS) {
    // Atmospheric blue-violet ridge <-> sunlit ochre-olive warmth
    if (branch < 0.52) {
      sr = pr - 0.035;
      sg = pg - 0.010;
      sb = pb + 0.085;
    } else {
      sr = pr + 0.090;
      sg = pg + 0.055;
      sb = pb - 0.045;
    }
  } else if (region === REG_MID_FIELD) {
    const isGoldenBloom = pr > pb + 0.14 && pg > pb + 0.08;
    if (isGoldenBloom) {
      if (branch < 0.55) {
        sr = pr + 0.065;
        sg = pg - 0.085;
        sb = pb - 0.085;
      } else {
        sr = pr + 0.075;
        sg = pg + 0.075;
        sb = pb + 0.015;
      }
    } else {
      if (branch < 0.52) {
        sr = pr + 0.095;
        sg = pg + 0.065;
        sb = pb - 0.055;
      } else {
        sr = pr - 0.065;
        sg = pg - 0.020;
        sb = pb + 0.045;
      }
    }
  } else if (region === REG_FOLIAGE) {
    // Deep Prussian-viridian shadow <-> sunlit chartreuse-gold rim
    if (branch < 0.48) {
      sr = pr - 0.055;
      sg = pg - 0.035;
      sb = pb + 0.055;
    } else {
      sr = pr + 0.095;
      sg = pg + 0.090;
      sb = pb - 0.065;
    }
  } else if (region === REG_PETAL) {
    // Pure warm chromatic arc: Cadmium yellow <-> cadmium orange OR lemon-ivory
    if (branch < 0.50) {
      sr = pr + 0.060;
      sg = pg - 0.115;
      sb = pb - 0.090;
    } else {
      sr = pr + 0.080;
      sg = pg + 0.080;
      sb = pb + 0.035;
    }
  } else {
    // REG_SEED_DISC: deep Vandyke umber <-> warm burnt sienna / raw ochre
    if (branch < 0.52) {
      sr = pr + 0.135;
      sg = pg + 0.055;
      sb = pb - 0.035;
    } else {
      sr = pr - 0.045;
      sg = pg - 0.045;
      sb = pb - 0.010;
    }
  }

  out.r = pr;
  out.g = pg;
  out.b = pb;
  out.r2 = clamp(sr, 0.015, 0.99);
  out.g2 = clamp(sg, 0.015, 0.99);
  out.b2 = clamp(sb, 0.015, 0.99);
}

/**
 * Evaluates halfWidth multiplier and brush pressure along normalized arc parameter s in [0..1].
 * Tapered gracefully at both ends so strokes read as fluid expressive hog-bristle sweeps,
 * never blunt rectangular blocks.
 */
function evalBrushEnvelope(profile, s, out) {
  let wMul = 1.0;
  let pres = 1.0;

  if (profile === PROFILE_WASH) {
    // Broad expressive oil-wash gesture: graceful tapered entry & feathery lift-off
    const entry = smoothstep(0.0, 0.22, s);
    const exit = 1.0 - smoothstep(0.72, 1.0, s);
    wMul = 0.56 + 0.48 * Math.pow(Math.sin(s * Math.PI), 0.55);
    pres = 0.22 + 0.62 * Math.min(entry, exit) + 0.08 * Math.sin(s * Math.PI);
  } else if (profile === PROFILE_FILBERT) {
    // Classic tapered hog-bristle filbert oil stroke
    const entry = smoothstep(0.0, 0.18, s);
    const exit = 1.0 - smoothstep(0.74, 1.0, s);
    wMul = 0.54 + 0.50 * Math.pow(Math.sin(s * Math.PI), 0.58) * (1.0 - 0.14 * s);
    pres = 0.22 + 0.76 * Math.min(entry, exit);
  } else if (profile === PROFILE_IMPASTO) {
    // Loaded buttery bristle impasto stroke with lush body and smooth rounded ends
    const entry = smoothstep(0.0, 0.14, s);
    const exit = 1.0 - smoothstep(0.80, 1.0, s);
    wMul = 0.64 + 0.40 * Math.pow(Math.sin(s * Math.PI), 0.48);
    pres = 0.36 + 0.64 * Math.min(entry, exit);
  } else if (profile === PROFILE_PETAL) {
    // Sculpted pointed sunflower petal: anchored base -> plump center -> pointed sunlit tip
    const base = smoothstep(0.0, 0.18, s);
    const tip = 1.0 - smoothstep(0.56, 1.0, s);
    wMul = 0.44 + 0.66 * Math.pow(Math.sin(Math.pow(s, 0.80) * Math.PI), 0.75);
    wMul = Math.max(0.22, wMul);
    pres = 0.52 + 0.48 * Math.min(base * 1.15, 0.42 + 0.58 * tip);
  } else if (profile === PROFILE_KNIFE) {
    // Crisp buttery palette knife accent (slightly tapered at tail so it feels flicked, not stamped)
    const entry = smoothstep(0.0, 0.10, s);
    const exit = 1.0 - smoothstep(0.82, 1.0, s);
    wMul = 0.72 + 0.30 * Math.sin(s * Math.PI * 0.92 + 0.1);
    pres = 0.68 + 0.32 * Math.min(entry, exit);
  } else {
    // PROFILE_DAB: organic rounded thick impasto seed/pollen dab
    wMul = 0.52 + 0.52 * Math.sin(s * Math.PI);
    pres = 0.58 + 0.42 * Math.sin(s * Math.PI);
  }

  out.wMul = clamp(wMul, 0.20, 1.25);
  out.pres = clamp(pres, 0.12, 1.0);
}

/**
 * Resamples an arbitrary polyline (rawX[0..count-1], rawY[0..count-1]) cleanly into
 * exactly POINTS_PER_STROKE (12) evenly arc-length spaced points with
 * gentle Laplacian curve smoothing so ribbons never kink or pinch.
 */
function resampleSpine(rawX, rawY, count, aspect, outX, outY) {
  if (count < 2) {
    for (let i = 0; i < POINTS_PER_STROKE; i++) {
      outX[i] = rawX[0] + (i / (POINTS_PER_STROKE - 1) - 0.5) * 0.010;
      outY[i] = rawY[0];
    }
    return;
  }

  const cum = new Float64Array(count);
  cum[0] = 0;
  for (let i = 1; i < count; i++) {
    const dx = (rawX[i] - rawX[i - 1]) * aspect;
    const dy = rawY[i] - rawY[i - 1];
    cum[i] = cum[i - 1] + Math.hypot(dx, dy);
  }
  const totalLen = cum[count - 1];

  if (totalLen < 1e-5) {
    const cx = rawX[0];
    const cy = rawY[0];
    for (let i = 0; i < POINTS_PER_STROKE; i++) {
      const f = i / (POINTS_PER_STROKE - 1) - 0.5;
      outX[i] = cx + (f * 0.010) / aspect;
      outY[i] = cy;
    }
    return;
  }

  let seg = 0;
  for (let k = 0; k < POINTS_PER_STROKE; k++) {
    const target = (k / (POINTS_PER_STROKE - 1)) * totalLen;
    while (seg < count - 2 && cum[seg + 1] < target) seg++;
    const segLen = cum[seg + 1] - cum[seg];
    const t = segLen > 1e-7 ? clamp((target - cum[seg]) / segLen, 0, 1) : 0;
    outX[k] = lerp(rawX[seg], rawX[seg + 1], t);
    outY[k] = lerp(rawY[seg], rawY[seg + 1], t);
  }

  const tmpX = new Float64Array(POINTS_PER_STROKE);
  const tmpY = new Float64Array(POINTS_PER_STROKE);
  tmpX[0] = outX[0];
  tmpY[0] = outY[0];
  tmpX[POINTS_PER_STROKE - 1] = outX[POINTS_PER_STROKE - 1];
  tmpY[POINTS_PER_STROKE - 1] = outY[POINTS_PER_STROKE - 1];
  for (let k = 1; k < POINTS_PER_STROKE - 1; k++) {
    tmpX[k] = 0.22 * outX[k - 1] + 0.56 * outX[k] + 0.22 * outX[k + 1];
    tmpY[k] = 0.22 * outY[k - 1] + 0.56 * outY[k] + 0.22 * outY[k + 1];
  }
  for (let k = 0; k < POINTS_PER_STROKE; k++) {
    outX[k] = tmpX[k];
    outY[k] = tmpY[k];
  }
}

/**
 * Main stroke generator entry point.
 */
export function generateStrokes(scene, seed = 20260428) {
  const rng = createPRNG(seed ^ 0x51a7c3e9);
  const noise = createNoise2D(seed ^ 0x2f9b10d7);

  const width = scene.width || 960;
  const height = scene.height || 540;
  const aspect = width / height;
  const sunX = scene.sunPos ? scene.sunPos.x : 0.30;
  const sunY = scene.sunPos ? scene.sunPos.y : 0.22;

  const CAPACITY = 16500;
  const rawSpine = new Float32Array(CAPACITY * POINTS_PER_STROKE * 4);
  const rawStroke = new Float32Array(CAPACITY * 12);
  const rawSec = new Float32Array(CAPACITY * 3);
  let strokeCount = 0;

  const flowers = Array.isArray(scene.flowers) ? scene.flowers : [];

  /**
   * Checks whether (nx, ny) falls inside the crown of any curated hero/mid-foreground flower,
   * so stray tiny baked midground seed-disc pixels in the open golden valley aren't turned
   * into isolated floating dark-brown spots.
   */
  function isInsideCuratedFlower(nx, ny) {
    for (let i = 0; i < flowers.length; i++) {
      const f = flowers[i];
      const dx = (nx - f.x) * aspect;
      const dy = ny - f.y;
      const r = (f.radius || 0.05) * 1.12;
      if (dx * dx + dy * dy <= r * r) return true;
    }
    return false;
  }

  // Scratch buffers
  const s0 = { r: 0, g: 0, b: 0, fx: 1, fy: 0, region: 0, importance: 0 };
  const sCur = { r: 0, g: 0, b: 0, fx: 1, fy: 0, region: 0, importance: 0 };
  const sMid = { r: 0, g: 0, b: 0, fx: 1, fy: 0, region: 0, importance: 0 };
  const sCheck = { r: 0, g: 0, b: 0, fx: 1, fy: 0, region: 0, importance: 0 };
  const pigOut = { r: 0, g: 0, b: 0, r2: 0, g2: 0, b2: 0 };
  const envOut = { wMul: 1, pres: 1 };

  const MAX_HALF_STEPS = 9;
  const backX = new Float64Array(MAX_HALF_STEPS + 1);
  const backY = new Float64Array(MAX_HALF_STEPS + 1);
  const fwdX = new Float64Array(MAX_HALF_STEPS + 1);
  const fwdY = new Float64Array(MAX_HALF_STEPS + 1);
  const polyX = new Float64Array(MAX_HALF_STEPS * 2 + 2);
  const polyY = new Float64Array(MAX_HALF_STEPS * 2 + 2);
  const spX = new Float64Array(POINTS_PER_STROKE);
  const spY = new Float64Array(POINTS_PER_STROKE);

  /**
   * Commits one finalized stroke into the raw buffers.
   */
  function pushStroke(
    xs,
    ys,
    halfWidthN,
    profile,
    r,
    g,
    b,
    r2,
    g2,
    b2,
    opacity,
    tStart,
    tEnd,
    thickness,
    bristleFreq,
    bristleDepth,
    gloss,
    colorVar,
    strokeSeed
  ) {
    if (strokeCount >= CAPACITY) return;

    const idx = strokeCount++;
    const spBase = idx * POINTS_PER_STROKE * 4;
    for (let k = 0; k < POINTS_PER_STROKE; k++) {
      const s = k / (POINTS_PER_STROKE - 1);
      evalBrushEnvelope(profile, s, envOut);
      const off = spBase + (k << 2);
      rawSpine[off] = clamp(xs[k], -0.04, 1.04);
      rawSpine[off + 1] = clamp(ys[k], -0.04, 1.04);
      rawSpine[off + 2] = clamp(halfWidthN * envOut.wMul, 0.0018, 0.052);
      rawSpine[off + 3] = envOut.pres;
    }

    const stBase = idx * 12;
    const ts = clamp(tStart, -0.88, 23.25);
    const te = clamp(Math.max(ts + 0.18, tEnd), ts + 0.18, 23.75);

    rawStroke[stBase] = clamp(r, 0.01, 0.99);
    rawStroke[stBase + 1] = clamp(g, 0.01, 0.99);
    rawStroke[stBase + 2] = clamp(b, 0.01, 0.99);
    rawStroke[stBase + 3] = clamp(opacity, 0.45, 1.0);
    rawStroke[stBase + 4] = ts;
    rawStroke[stBase + 5] = te;
    rawStroke[stBase + 6] = clamp(thickness, 0.08, 1.0);
    rawStroke[stBase + 7] = clamp(bristleFreq, 4.0, 26.0);
    rawStroke[stBase + 8] = clamp(bristleDepth, 0.20, 0.95);
    rawStroke[stBase + 9] = clamp(gloss, 0.20, 0.95);
    rawStroke[stBase + 10] = clamp(colorVar, 0.10, 0.65);
    rawStroke[stBase + 11] = clamp(strokeSeed, 0.0, 1.0);

    const secBase = idx * 3;
    rawSec[secBase] = clamp(r2, 0.01, 0.99);
    rawSec[secBase + 1] = clamp(g2, 0.01, 0.99);
    rawSec[secBase + 2] = clamp(b2, 0.01, 0.99);
  }

  /**
   * Traces a bi-directional RK2 curved streamline around (x0, y0) respecting
   * flow continuity, organic wrist wobble, anti-pinch curvature clamping,
   * region boundaries, and graceful aspect ratios (zero blocky square chiclets!).
   */
  function traceSceneStroke(x0, y0, layer, halfWidthN, totalLen, profile, tStart, tDur, opts = null) {
    sampleFast(scene, x0, y0, s0);
    const reg0 = s0.region;
    const strokeSeed = rng.next();
    const isSkyReg = reg0 === REG_SKY || reg0 === REG_SUN_GLOW;

    // Canonical painterly orientation of initial flow tangent
    let dx0 = s0.fx;
    let dy0 = s0.fy;

    // On Layer 0 broad ground underpainting & Layer 1/2 midground field sweeps,
    // bias subtly toward sweeping landscape horizon/furrow rhythm when flow is overly vertical
    if (layer === 0 && !isSkyReg && Math.abs(dy0) > 0.78) {
      dx0 = lerp(dx0, dx0 >= 0 ? 0.85 : -0.85, 0.55);
      dy0 = lerp(dy0, -0.22, 0.55);
      const l = Math.hypot(dx0, dy0) || 1;
      dx0 /= l;
      dy0 /= l;
    }

    if (reg0 === REG_FOLIAGE) {
      if (dy0 > 0.15) {
        dx0 = -dx0;
        dy0 = -dy0;
      }
    } else if (reg0 === REG_PETAL) {
      if (dx0 < -0.25 && dy0 > 0.25) {
        dx0 = -dx0;
        dy0 = -dy0;
      }
    } else {
      if (dx0 < 0) {
        dx0 = -dx0;
        dy0 = -dy0;
      }
    }

    // Subtle human wrist angular jitter (smoother in sky, livelier in flowers)
    const angJitter =
      (rng.next() - 0.5) *
      (isSkyReg ? 0.10 : layer === 0 ? 0.20 : layer === 1 ? 0.14 : 0.10);
    const cj = Math.cos(angJitter);
    const sj = Math.sin(angJitter);
    const initDx = dx0 * cj - dy0 * sj;
    const initDy = dx0 * sj + dy0 * cj;

    const halfSteps = layer <= 1 || isSkyReg ? 8 : 6;
    const stepLen = (totalLen * 0.5) / halfSteps;
    const maxTurn = Math.min(0.28, (0.48 * stepLen) / Math.max(halfWidthN, 0.0025));
    const wobbleAmp = isSkyReg ? 0.08 : layer === 0 ? 0.14 : layer === 1 ? 0.11 : 0.08;

    // Region-aware color discontinuity threshold:
    // NEVER chop Layer 0 underpainting or broad sky/midField sweeps into square chiclets!
    let maxColorDist;
    if (layer === 0) {
      maxColorDist = 99.0; // Pure horizon-respecting underpainting ribbons!
    } else if (layer === 1) {
      maxColorDist = isSkyReg ? 0.90 : reg0 === REG_MID_FIELD ? 1.10 : reg0 === REG_HILLS ? 0.72 : 0.58;
    } else if (layer === 2) {
      maxColorDist = isSkyReg ? 0.82 : reg0 === REG_MID_FIELD ? 0.70 : reg0 === REG_HILLS ? 0.50 : 0.36;
    } else {
      maxColorDist = isSkyReg ? 0.72 : 0.28;
    }

    function integrateHalf(sign, outArrX, outArrY) {
      let cx = x0;
      let cy = y0;
      let dirX = initDx * sign;
      let dirY = initDy * sign;
      let nPts = 0;

      for (let st = 0; st < halfSteps; st++) {
        sampleFast(scene, cx, cy, sCur);
        let fx1 = sCur.fx;
        let fy1 = sCur.fy;
        if (fx1 * dirX + fy1 * dirY < 0) {
          fx1 = -fx1;
          fy1 = -fy1;
        }
        const wob = noise.noise(cx * 7.5 + strokeSeed * 19.3, cy * 7.5 + st * 0.37) * wobbleAmp;
        const cw = Math.cos(wob);
        const sw = Math.sin(wob);
        const wfx1 = fx1 * cw - fy1 * sw;
        const wfy1 = fx1 * sw + fy1 * cw;
        const [d1x, d1y] = turnClamped(dirX, dirY, wfx1, wfy1, maxTurn);

        const mx = cx + (d1x * stepLen * 0.5) / aspect;
        const my = cy + d1y * stepLen * 0.5;
        sampleFast(scene, mx, my, sMid);
        let fx2 = sMid.fx;
        let fy2 = sMid.fy;
        if (fx2 * d1x + fy2 * d1y < 0) {
          fx2 = -fx2;
          fy2 = -fy2;
        }
        const [d2x, d2y] = turnClamped(dirX, dirY, fx2, fy2, maxTurn);

        const nx = cx + (d2x * stepLen) / aspect;
        const ny = cy + d2y * stepLen;

        if (nx < -0.036 || nx > 1.036 || ny < -0.036 || ny > 1.036) {
          break;
        }

        sampleFast(scene, nx, ny, sCheck);
        const cDist =
          Math.abs(sCheck.r - s0.r) +
          Math.abs(sCheck.g - s0.g) +
          Math.abs(sCheck.b - s0.b);

        if (!canCrossRegion(reg0, sCheck.region, layer, ny) || cDist > maxColorDist) {
          if (st === 0) {
            outArrX[nPts] = cx + (d2x * stepLen * 0.40) / aspect;
            outArrY[nPts] = cy + d2y * stepLen * 0.40;
            nPts++;
          }
          break;
        }

        cx = nx;
        cy = ny;
        dirX = d2x;
        dirY = d2y;
        outArrX[nPts] = cx;
        outArrY[nPts] = cy;
        nPts++;
      }
      return nPts;
    }

    const nBack = integrateHalf(-1, backX, backY);
    const nFwd = integrateHalf(1, fwdX, fwdY);

    let polyN = 0;
    for (let i = nBack - 1; i >= 0; i--) {
      polyX[polyN] = backX[i];
      polyY[polyN] = backY[i];
      polyN++;
    }
    polyX[polyN] = x0;
    polyY[polyN] = y0;
    polyN++;
    for (let i = 0; i < nFwd; i++) {
      polyX[polyN] = fwdX[i];
      polyY[polyN] = fwdY[i];
      polyN++;
    }

    // Enforce minimum painterly stroke aspect ratio (eliminate square chiclets!)
    let arcLen = 0;
    for (let i = 1; i < polyN; i++) {
      arcLen += Math.hypot((polyX[i] - polyX[i - 1]) * aspect, polyY[i] - polyY[i - 1]);
    }

    const minAspect =
      layer === 0 ? 4.4 :
      layer === 1 ? (isSkyReg || reg0 === REG_MID_FIELD || reg0 === REG_HILLS ? 4.0 : 2.8) :
      isSkyReg ? 4.5 :
      layer === 2 ? (reg0 === REG_MID_FIELD ? 3.6 : 2.4) :
      profile === PROFILE_DAB ? 1.8 : 2.5;
    const minLen = Math.max(halfWidthN * minAspect, layer === 0 ? 0.13 : isSkyReg ? 0.055 : 0.011);

    // If clipped tightly against a hard silhouette on Layer 2+, scale halfWidth down proportionally
    // OR gracefully elongate along the tangent on Layer 0/1 so strokes NEVER become blunt squares!
    let effHalfW = halfWidthN;
    if (arcLen < minLen) {
      if (layer <= 1 || isSkyReg || reg0 === REG_MID_FIELD) {
        // Extend softly along initial tangent with gentle organic arc (staying inside horizon on layer 0)
        const hLen = minLen * 0.5;
        const perpX = -initDy;
        const perpY = initDx;
        const bow = (rng.next() - 0.5) * hLen * 0.24;
        polyN = 5;
        for (let k = 0; k < 5; k++) {
          const u = k / 4 - 0.5; // -0.5..0.5
          const b = Math.cos(u * Math.PI) * bow;
          polyX[k] = x0 + (initDx * u * minLen + perpX * b) / aspect;
          polyY[k] = y0 + (initDy * u * minLen + perpY * b);
        }
      } else {
        // On fine layers, slim the brush width so short strokes stay sleek & painterly, never blocky bricks
        effHalfW = Math.max(0.0022, Math.min(halfWidthN, arcLen / Math.max(2.2, minAspect)));
        if (arcLen < 0.009) {
          const hLen = 0.0055;
          polyN = 3;
          polyX[0] = x0 - (initDx * hLen) / aspect;
          polyY[0] = y0 - initDy * hLen;
          polyX[1] = x0;
          polyY[1] = y0;
          polyX[2] = x0 + (initDx * hLen) / aspect;
          polyY[2] = y0 + initDy * hLen;
        }
      }
    }

    resampleSpine(polyX, polyY, polyN, aspect, spX, spY);

    // Average color along interior of finalized stroke (only compatible samples)
    let cr = s0.r * 0.56;
    let cg = s0.g * 0.56;
    let cb = s0.b * 0.56;
    let cW = 0.56;
    const sampleIndices = [2, 9];
    for (let si = 0; si < 2; si++) {
      const k = sampleIndices[si];
      sampleFast(scene, spX[k], spY[k], sCheck);
      if (canCrossRegion(reg0, sCheck.region, layer, spY[k])) {
        cr += sCheck.r * 0.22;
        cg += sCheck.g * 0.22;
        cb += sCheck.b * 0.22;
        cW += 0.22;
      }
    }
    cr /= cW;
    cg /= cW;
    cb /= cW;

    mixPainterlyPigments(cr, cg, cb, reg0, layer, rng, pigOut);

    if (opts && opts.brighten) {
      const bAmt = opts.brighten;
      pigOut.r = clamp(pigOut.r + bAmt * 0.13, 0.02, 0.985);
      pigOut.g = clamp(pigOut.g + bAmt * 0.10, 0.02, 0.985);
      pigOut.b = clamp(pigOut.b + bAmt * 0.04, 0.02, 0.985);
      pigOut.r2 = clamp(pigOut.r2 + bAmt * 0.09, 0.02, 0.99);
      pigOut.g2 = clamp(pigOut.g2 + bAmt * 0.07, 0.02, 0.99);
    }

    // Physical impasto & hog-bristle parameters tuned by layer & region:
    // Smooth, atmospheric, matte-satin sky clouds vs thick, lustrous sculptural impasto on
    // backlit cloud rims, hero petals, seed discs, and sunlit foreground leaves!
    let opacity;
    let thickness;
    let bristleFreq;
    let bristleDepth;
    let gloss;
    let colorVar;

    if (reg0 === REG_SKY) {
      // Brooding storm clouds: velvety matte-satin oil brushwork, restrained thickness (0.14..0.38)
      const skyLuma = pigOut.r * 0.299 + pigOut.g * 0.587 + pigOut.b * 0.114;
      const warmEdge = smoothstep(0.32, 0.72, skyLuma);
      opacity = layer === 0 ? rng.range(0.76, 0.92) : rng.range(0.80, 0.94);
      thickness =
        layer === 0 ? rng.range(0.11, 0.22) :
        layer === 1 ? lerp(rng.range(0.18, 0.32), rng.range(0.28, 0.42), warmEdge) :
        lerp(rng.range(0.24, 0.38), rng.range(0.34, 0.48), warmEdge);
      bristleFreq = rng.range(13.0, 23.0);
      bristleDepth = layer === 0 ? rng.range(0.24, 0.44) : rng.range(0.30, 0.54);
      gloss = lerp(rng.range(0.20, 0.34), rng.range(0.30, 0.44), warmEdge);
      colorVar = rng.range(0.20, 0.42);
    } else if (reg0 === REG_SUN_GLOW) {
      // Smooth, continuous, organically blended billowing cloud impasto (0.30..0.58, gloss 0.32..0.58)
      // Zero hard binary rim-steps or embossed zipper bars!
      const glowLuma = pigOut.r * 0.299 + pigOut.g * 0.587 + pigOut.b * 0.114;
      const billowLift = smoothstep(0.45, 0.92, glowLuma);
      opacity = layer === 0 ? rng.range(0.76, 0.92) : rng.range(0.80, 0.94);
      thickness =
        layer === 0 ? rng.range(0.12, 0.24) :
        layer === 1 ? lerp(rng.range(0.22, 0.36), rng.range(0.30, 0.44), billowLift) :
        layer === 2 ? lerp(rng.range(0.28, 0.44), rng.range(0.38, 0.54), billowLift) :
        lerp(rng.range(0.34, 0.48), rng.range(0.44, 0.58), billowLift);
      bristleFreq = rng.range(11.0, 20.0);
      bristleDepth = layer <= 1 ? rng.range(0.28, 0.48) : rng.range(0.36, 0.60);
      gloss =
        layer <= 1 ? rng.range(0.26, 0.42) :
        lerp(rng.range(0.32, 0.46), rng.range(0.42, 0.58), billowLift);
      colorVar = rng.range(0.18, 0.42);
    } else if (reg0 === REG_HILLS) {
      // Atmospheric rolling hills & cypress silhouettes: soft painterly relief
      opacity = rng.range(0.82, 0.95);
      thickness = layer === 0 ? rng.range(0.14, 0.26) : layer === 1 ? rng.range(0.24, 0.42) : rng.range(0.30, 0.48);
      bristleFreq = rng.range(11.0, 20.0);
      bristleDepth = rng.range(0.36, 0.62);
      gloss = rng.range(0.24, 0.44);
      colorVar = rng.range(0.20, 0.44);
    } else if (layer === 0) {
      opacity = rng.range(0.76, 0.93);
      thickness = rng.range(0.14, 0.28);
      bristleFreq = rng.range(12.0, 22.0);
      bristleDepth = rng.range(0.30, 0.58);
      gloss = rng.range(0.22, 0.40);
      colorVar = rng.range(0.18, 0.42);
    } else if (layer === 1) {
      opacity = rng.range(0.82, 0.96);
      thickness = reg0 === REG_PETAL ? rng.range(0.38, 0.56) : rng.range(0.28, 0.48);
      bristleFreq = rng.range(10.0, 19.0);
      bristleDepth = rng.range(0.44, 0.74);
      gloss = rng.range(0.30, 0.52);
      colorVar = rng.range(0.22, 0.48);
    } else if (layer === 2) {
      const isHeroReg = reg0 === REG_PETAL || reg0 === REG_SEED_DISC;
      opacity = rng.range(0.85, 0.98);
      thickness = isHeroReg ? rng.range(0.56, 0.78) : rng.range(0.42, 0.66);
      bristleFreq = rng.range(8.5, 17.5);
      bristleDepth = rng.range(0.50, 0.84);
      gloss = isHeroReg ? rng.range(0.48, 0.72) : rng.range(0.34, 0.58);
      colorVar = rng.range(0.24, 0.52);
    } else if (layer === 3) {
      opacity = rng.range(0.88, 1.0);
      thickness = reg0 === REG_MID_FIELD ? rng.range(0.56, 0.82) : rng.range(0.68, 0.94);
      bristleFreq = rng.range(7.0, 14.5);
      bristleDepth = rng.range(0.58, 0.90);
      gloss = reg0 === REG_FOLIAGE ? rng.range(0.44, 0.72) : rng.range(0.58, 0.86);
      colorVar = rng.range(0.26, 0.56);
    } else {
      // Layer 4: jewel-like thick palette-knife highlights
      opacity = rng.range(0.90, 1.0);
      thickness = rng.range(0.86, 1.0);
      bristleFreq = profile === PROFILE_KNIFE ? rng.range(4.2, 8.8) : rng.range(6.0, 12.0);
      bristleDepth = rng.range(0.58, 0.90);
      gloss = rng.range(0.76, 0.95);
      colorVar = rng.range(0.22, 0.52);
    }

    if (opts) {
      if (opts.opacity !== undefined) opacity = opts.opacity;
      if (opts.thickness !== undefined) thickness = opts.thickness;
      if (opts.gloss !== undefined) gloss = opts.gloss;
    }

    pushStroke(
      spX,
      spY,
      effHalfW,
      profile,
      pigOut.r,
      pigOut.g,
      pigOut.b,
      pigOut.r2,
      pigOut.g2,
      pigOut.b2,
      opacity,
      tStart,
      tStart + tDur,
      thickness,
      bristleFreq,
      bristleDepth,
      gloss,
      colorVar,
      strokeSeed
    );
  }

  // =========================================================================
  // LAYER 0: WARM GESTURAL IMPRIMATURA & BROAD UNDERPAINTING BLOCK-IN
  // t = -0.84s .. 5.06s (~852 sweeping ribbons, zero blocky squares!)
  // =========================================================================

  // Layer 0A: Opening gestural sweeps already long & fluid on the warm linen at t = 0.0!
  // 13 x 8 = 104 sweeping broad ribbons with tStart in [-0.84, -0.21] so all visible
  // strokes at t=0.0 are 50%..100% swept out (zero stubby square tips!).
  {
    const cols = 13;
    const rows = 8;
    const total0A = cols * rows;
    const order = [];
    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        order.push({ gx, gy, key: gy * 0.55 + gx * 0.16 + rng.next() * 1.35 });
      }
    }
    order.sort((a, b) => a.key - b.key);

    for (let i = 0; i < total0A; i++) {
      const { gx, gy } = order[i];
      const u = (gx + rng.range(0.14, 0.86)) / cols;
      const v = (gy + rng.range(0.14, 0.86)) / rows;
      const nx = lerp(-0.02, 1.02, u);
      const ny = lerp(-0.02, 1.02, v);

      const frac = i / Math.max(1, total0A - 1);
      const tStart = lerp(-0.84, -0.21, frac);
      const tDur = rng.range(0.42, 0.65);
      const halfW = rng.range(0.028, 0.044);
      const len = rng.range(0.18, 0.28);

      traceSceneStroke(nx, ny, 0, halfW, len, PROFILE_WASH, tStart, tDur, {
        opacity: rng.range(0.66, 0.84),
        thickness: rng.range(0.11, 0.22),
      });
    }
  }

  // Layer 0B: Full-canvas dense broad block-in ensuring 100% coverage with zero holes
  // 34 x 22 = 748 sweeping broad strokes across t = 0.00s .. 4.30s
  {
    const cols = 34;
    const rows = 22;
    const cells = [];
    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        const nx = lerp(-0.025, 1.025, (gx + rng.range(0.15, 0.85)) / cols);
        const ny = lerp(-0.025, 1.025, (gy + rng.range(0.15, 0.85)) / rows);
        const sweepKey = ny * 1.15 + nx * 0.28 + noise.noise(nx * 3.0, ny * 3.0) * 0.28 + rng.next() * 0.22;
        cells.push({ nx, ny, key: sweepKey });
      }
    }
    cells.sort((a, b) => a.key - b.key);

    for (let i = 0; i < cells.length; i++) {
      let { nx, ny } = cells[i];
      sampleFast(scene, nx, ny, s0);
      if (s0.region === REG_SEED_DISC && !isInsideCuratedFlower(nx, ny)) {
        nx = clamp(nx + 0.018, 0.01, 0.99);
      }
      const frac = i / (cells.length - 1);
      const tStart = lerp(0.00, 4.30, frac);
      const tDur = rng.range(0.46, 0.76);
      const halfW = rng.range(0.022, 0.038);
      const len = rng.range(0.14, 0.24);

      traceSceneStroke(nx, ny, 0, halfW, len, PROFILE_FILBERT, tStart, tDur);
    }
  }

  // =========================================================================
  // LAYER 1: SMOOTH BILLOWING SKY, ROLLING HILLS & SWEEPING FIELD FURROWS
  // t = 3.62s .. 10.88s (~2,450 flowing medium-broad painterly ribbons)
  // =========================================================================
  {
    const cols = 64;
    const rows = 38;
    const candidates = [];
    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        const nx = lerp(-0.015, 1.015, (gx + rng.range(0.12, 0.88)) / cols);
        const ny = lerp(-0.015, 1.015, (gy + rng.range(0.12, 0.88)) / rows);
        sampleFast(scene, nx, ny, s0);

        // Skip stray tiny baked midground seed-disc pixels floating in the open golden valley
        if (s0.region === REG_SEED_DISC && !isInsideCuratedFlower(nx, ny)) continue;

        const reg = s0.region;
        let baseT;
        if (reg === REG_SKY || reg === REG_SUN_GLOW) {
          const dSun = Math.hypot((nx - sunX) * aspect, ny - sunY);
          baseT = lerp(3.62, 7.20, clamp(dSun / 1.45, 0, 1)) + rng.range(-0.45, 0.55);
        } else if (reg === REG_HILLS) {
          baseT = lerp(5.95, 8.05, nx) + rng.range(-0.35, 0.40);
        } else if (reg === REG_MID_FIELD) {
          baseT = lerp(6.62, 9.80, smoothstep(0.42, 0.82, ny)) + nx * 0.55 + rng.range(-0.45, 0.45);
        } else {
          baseT = lerp(8.12, 10.80, smoothstep(0.45, 1.0, ny)) + rng.range(-0.50, 0.40);
        }
        candidates.push({ nx, ny, reg, imp: s0.importance, tStart: clamp(baseT, 3.62, 10.88) });
      }
    }

    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      let halfW;
      let len;
      if (c.reg === REG_SKY || c.reg === REG_SUN_GLOW) {
        // Long sweeping billowing cloud ribbons!
        halfW = rng.range(0.014, 0.024);
        len = rng.range(0.115, 0.210);
      } else if (c.reg === REG_HILLS) {
        halfW = rng.range(0.010, 0.017);
        len = rng.range(0.075, 0.145);
      } else if (c.reg === REG_MID_FIELD) {
        // Sweeping perspective-foreshortened curved valley furrows (never short square blocks!)
        const depth = smoothstep(0.42, 0.78, c.ny);
        halfW = lerp(0.0075, 0.0145, depth) * rng.range(0.85, 1.15);
        len = lerp(0.070, 0.145, depth) * rng.range(0.85, 1.18);
      } else {
        halfW = rng.range(0.011, 0.020);
        len = rng.range(0.070, 0.130);
      }

      const tDur = rng.range(0.38, 0.70);
      const profile = PROFILE_FILBERT;
      traceSceneStroke(c.nx, c.ny, 1, halfW, len, profile, c.tStart, tDur);
    }
  }

  // =========================================================================
  // LAYER 2: BACKLIT CLOUD RIMS, SWEEPING VALLEY FURROWS, STEMS & BROAD LEAVES
  // t = 9.75s .. 17.50s (~3,650 sculptural painterly strokes)
  // =========================================================================
  {
    const cols = 94;
    const rows = 54;
    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        const nx = (gx + rng.range(0.10, 0.90)) / cols;
        const ny = (gy + rng.range(0.10, 0.90)) / rows;
        sampleFast(scene, nx, ny, s0);

        // Skip stray tiny baked midground seed-disc pixels floating in the open golden valley
        if (s0.region === REG_SEED_DISC && !isInsideCuratedFlower(nx, ny)) continue;

        const reg = s0.region;
        const imp = s0.importance;
        const isSky = reg === REG_SKY || reg === REG_SUN_GLOW;

        // Avoid turning tiny stray baked midground seed-disc pixels in the open valley
        // into isolated dark brown smudges!
        if (reg === REG_SEED_DISC && !isInsideCuratedFlower(nx, ny)) continue;

        // Keep sky smooth & sweeping; pack lush sculptural strokes into the golden valley,
        // foreground broad leaves, and hero flower structures!
        let keepProb;
        if (reg === REG_SKY) {
          keepProb = 0.28 + imp * 0.28;
        } else if (reg === REG_SUN_GLOW) {
          keepProb = 0.44 + imp * 0.26;
        } else if (reg === REG_HILLS) {
          keepProb = 0.64 + imp * 0.28;
        } else if (reg === REG_MID_FIELD) {
          keepProb = 0.72 + imp * 0.24;
        } else if (reg === REG_FOLIAGE) {
          keepProb = 0.88 + imp * 0.12;
        } else {
          keepProb = 0.92;
        }
        if (rng.next() > keepProb) continue;

        let tStart;
        if (isSky) {
          tStart = lerp(9.75, 12.88, clamp(nx * 0.65 + ny * 0.7, 0, 1)) + rng.range(-0.45, 0.45);
        } else if (reg === REG_HILLS) {
          tStart = lerp(11.12, 13.38, nx) + rng.range(-0.38, 0.38);
        } else if (reg === REG_MID_FIELD) {
          tStart = lerp(11.88, 15.50, smoothstep(0.44, 0.80, ny)) + rng.range(-0.55, 0.55);
        } else if (reg === REG_FOLIAGE) {
          tStart = lerp(12.88, 16.62, smoothstep(0.48, 1.0, ny)) + rng.range(-0.55, 0.55);
        } else {
          tStart = lerp(14.25, 17.38, nx * 0.4 + ny * 0.6) + rng.range(-0.50, 0.45);
        }
        tStart = clamp(tStart, 9.75, 17.50);

        let halfW;
        let len;
        if (isSky) {
          // Long, sweeping, organically blended billowing cloud ribbons!
          halfW = rng.range(0.0080, 0.0140);
          len = rng.range(0.085, 0.165);
        } else if (reg === REG_HILLS) {
          halfW = rng.range(0.0056, 0.0098);
          len = rng.range(0.048, 0.096);
        } else if (reg === REG_MID_FIELD) {
          const depth = smoothstep(0.42, 0.78, ny);
          halfW = lerp(0.0038, 0.0078, depth) * rng.range(0.85, 1.15);
          len = lerp(0.042, 0.092, depth) * rng.range(0.85, 1.18);
        } else if (reg === REG_FOLIAGE) {
          halfW = rng.range(0.0060, 0.0115);
          len = rng.range(0.048, 0.102);
        } else if (reg === REG_PETAL) {
          halfW = rng.range(0.0052, 0.0096);
          len = rng.range(0.034, 0.068);
        } else {
          halfW = rng.range(0.0048, 0.0084);
          len = rng.range(0.024, 0.046);
        }

        const profile =
          reg === REG_PETAL || reg === REG_SEED_DISC
            ? PROFILE_IMPASTO
            : PROFILE_FILBERT;
        const tDur = rng.range(0.32, 0.58);

        traceSceneStroke(nx, ny, 2, halfW, len, profile, tStart, tDur);
      }
    }
  }

  // =========================================================================
  // LAYER 3A: HIGH-IMPORTANCE SCULPTURAL IMPASTO (BACKLIT CLOUD RIMS,
  //           MIDGROUND BLOOM DABS, SUNLIT LEAF EDGES & FOREGROUND CONTRAST)
  // t = 15.62s .. 22.00s (~2,100 expressive fine impasto strokes — ZERO sky slugs!)
  // =========================================================================
  {
    const cols = 112;
    const rows = 64;
    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        const nx = (gx + rng.range(0.10, 0.90)) / cols;
        const ny = (gy + rng.range(0.10, 0.90)) / rows;
        sampleFast(scene, nx, ny, s0);

        // Skip stray tiny baked midground seed-disc pixels floating in the open golden valley
        if (s0.region === REG_SEED_DISC && !isInsideCuratedFlower(nx, ny)) continue;

        const reg = s0.region;
        const imp = s0.importance;

        // NEVER drop isolated high-gloss chunky strokes on brooding navy sky!
        if (reg === REG_SKY) continue;
        // Skip stray baked tiny midField seed-disc dots floating outside curated flowers!
        if (reg === REG_SEED_DISC && !isInsideCuratedFlower(nx, ny)) continue;

        let keepProb;
        if (reg === REG_SUN_GLOW) {
          // Gentle, organically distributed long billowing golden cloud ribbons (ZERO rim zipper bars!)
          const luma = s0.r * 0.299 + s0.g * 0.587 + s0.b * 0.114;
          const nMod = 0.5 + 0.5 * noise.noise(nx * 6.5, ny * 8.0);
          keepProb = smoothstep(0.42, 0.88, luma) * (0.09 + nMod * 0.12);
        } else if (reg === REG_HILLS) {
          keepProb = imp > 0.55 ? 0.14 + (imp - 0.55) * 0.32 : 0.05;
        } else if (reg === REG_MID_FIELD) {
          const warmBloom = s0.r > s0.b + 0.24 && s0.g > s0.b + 0.14;
          keepProb = warmBloom ? 0.28 + imp * 0.30 : 0.10 + imp * 0.18;
        } else if (reg === REG_FOLIAGE) {
          keepProb = 0.26 + imp * 0.44;
        } else if (reg === REG_PETAL) {
          keepProb = 0.34 + imp * 0.30;
        } else {
          keepProb = 0.28 + imp * 0.26;
        }

        if (rng.next() > keepProb) continue;

        let tStart;
        if (reg === REG_SUN_GLOW) {
          tStart = lerp(15.62, 19.12, clamp(nx * 0.55 + ny * 0.75, 0, 1)) + rng.range(-0.50, 0.55);
        } else if (reg === REG_HILLS || reg === REG_MID_FIELD) {
          tStart = lerp(15.88, 20.38, smoothstep(0.42, 0.80, ny)) + rng.range(-0.60, 0.60);
        } else if (reg === REG_FOLIAGE) {
          tStart = lerp(16.38, 20.88, smoothstep(0.48, 1.0, ny)) + rng.range(-0.60, 0.60);
        } else {
          tStart = lerp(17.12, 21.62, rng.next());
        }
        tStart = clamp(tStart, 15.62, 22.00);

        let halfW;
        let len;
        let profile;
        if (reg === REG_SUN_GLOW) {
          // Long, sweeping, tapered billowing cloud ribbons with gentle gradual impasto relief
          halfW = rng.range(0.0055, 0.0095);
          len = rng.range(0.075, 0.150);
          profile = PROFILE_FILBERT;
        } else if (reg === REG_MID_FIELD) {
          const depth = smoothstep(0.42, 0.78, ny);
          halfW = lerp(0.0024, 0.0048, depth) * rng.range(0.85, 1.20);
          len = lerp(0.016, 0.040, depth) * rng.range(0.85, 1.25);
          profile = s0.r > s0.b + 0.24 ? PROFILE_PETAL : PROFILE_FILBERT;
        } else if (reg === REG_FOLIAGE) {
          halfW = rng.range(0.0034, 0.0068);
          len = rng.range(0.032, 0.072);
          profile = PROFILE_IMPASTO;
        } else {
          halfW = rng.range(0.0034, 0.0066);
          len = rng.range(0.022, 0.048);
          profile = reg === REG_SEED_DISC ? PROFILE_DAB : PROFILE_IMPASTO;
        }

        const tDur = rng.range(0.28, 0.52);
        traceSceneStroke(nx, ny, 3, halfW, len, profile, tStart, tDur);
      }
    }
  }

  // =========================================================================
  // LAYER 3B & 4A: DEDICATED HERO SUNFLOWER SCULPTED IMPASTO PETALS & ORGANIC SPIRAL DISCS
  // Directly generated from scene.flowers in strict back-to-front painter's order!
  // =========================================================================
  if (flowers.length > 0) {
    const sortedFlowers = flowers.slice().sort((a, b) => {
      const la = a.layer !== undefined ? a.layer : 0;
      const lb = b.layer !== undefined ? b.layer : 0;
      if (la !== lb) return la - lb;
      return (a.y || 0.5) - (b.y || 0.5);
    });

    const maxR = sortedFlowers.reduce((m, f) => Math.max(m, f.radius || 0.05), 0.05);
    const heroThreshold = Math.min(0.075, maxR * 0.58);

    let midFlowerTotal = 0;
    let heroFlowerTotal = 0;
    for (let fi = 0; fi < sortedFlowers.length; fi++) {
      const f = sortedFlowers[fi];
      const isHero = f.layer !== undefined ? f.layer >= 2 : (f.radius || 0.05) >= heroThreshold;
      if (isHero) heroFlowerTotal++;
      else midFlowerTotal++;
    }
    let midIdx = 0;
    let heroIdx = 0;

    function projectFlowerPt(f, lx, ly, cosT, sinT) {
      const sy = f.scaleY !== undefined ? f.scaleY : 0.85;
      const ex = lx;
      const ey = ly * sy;
      const rx = ex * cosT - ey * sinT;
      const ry = ex * sinT + ey * cosT;
      return [f.x + rx / aspect, f.y + ry];
    }

    function paintPetalStroke(
      f,
      cosT,
      sinT,
      angle,
      r0,
      r1,
      curlAmount,
      halfW,
      profile,
      tStart,
      tDur,
      thickness,
      gloss,
      ringMode,
      frng,
      checkOcclusion
    ) {
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      const px = -sa;
      const py = ca;

      for (let k = 0; k < POINTS_PER_STROKE; k++) {
        const s = k / (POINTS_PER_STROKE - 1);
        const rad = lerp(r0, r1, s);
        const bow = Math.sin(s * Math.PI) * curlAmount * (r1 - r0) * 0.22;
        const droop = s * s * (r1 - r0) * 0.05;
        const lx = ca * rad + px * bow;
        const ly = sa * rad + py * bow + droop;
        const [nx, ny] = projectFlowerPt(f, lx, ly, cosT, sinT);
        spX[k] = nx;
        spY[k] = ny;
      }

      const tipX = spX[POINTS_PER_STROKE - 1];
      const tipY = spY[POINTS_PER_STROKE - 1];
      const midX = spX[6];
      const midY = spY[6];

      sampleFast(scene, midX, midY, s0);
      if (checkOcclusion) {
        sampleFast(scene, tipX, tipY, sCheck);
        if (s0.region === REG_SEED_DISC || (ringMode === 3 && s0.region !== REG_PETAL && sCheck.region !== REG_PETAL)) {
          return;
        }
      }

      const toSunX = (sunX - f.x) * aspect;
      const toSunY = sunY - f.y;
      const toSunLen = Math.hypot(toSunX, toSunY) || 1;
      const pDirX = (tipX - f.x) * aspect;
      const pDirY = tipY - f.y;
      const pDirLen = Math.hypot(pDirX, pDirY) || 1;
      const sunDot = (pDirX * toSunX + pDirY * toSunY) / (pDirLen * toSunLen);
      const sunFactor = sunDot * 0.5 + 0.5;

      let r, g, b, r2, g2, b2;
      const useSceneBlend = s0.region === REG_PETAL ? 0.44 : 0.16;

      if (ringMode === 0) {
        // Back / shadow petal ring: rich cadmium orange, golden amber, burnt sienna shadow
        const baseR = lerp(0.76, 0.94, sunFactor) + frng.range(-0.04, 0.04);
        const baseG = lerp(0.40, 0.68, sunFactor) + frng.range(-0.04, 0.04);
        const baseB = lerp(0.05, 0.14, sunFactor) + frng.range(-0.02, 0.02);
        r = lerp(baseR, s0.r, useSceneBlend);
        g = lerp(baseG, s0.g, useSceneBlend);
        b = lerp(baseB, s0.b, useSceneBlend);
        r2 = r + 0.05;
        g2 = g - 0.11;
        b2 = b - 0.04;
      } else if (ringMode === 1) {
        // Main front impasto crown petals: buttery cadmium yellow & glowing chrome gold!
        const baseR = lerp(0.87, 0.98, sunFactor) + frng.range(-0.03, 0.03);
        const baseG = lerp(0.56, 0.84, sunFactor) + frng.range(-0.04, 0.04);
        const baseB = lerp(0.06, 0.24, sunFactor) + frng.range(-0.03, 0.03);
        r = lerp(baseR, s0.r, useSceneBlend);
        g = lerp(baseG, s0.g, useSceneBlend);
        b = lerp(baseB, s0.b, useSceneBlend);
        if (sunFactor > 0.52) {
          r2 = r + 0.06;
          g2 = g + 0.09;
          b2 = b + 0.14;
        } else {
          r2 = r + 0.04;
          g2 = g - 0.12;
          b2 = b - 0.04;
        }
      } else if (ringMode === 2) {
        // Short inner collar petals tucking softly around the domed seed disc
        r = lerp(0.84, 0.96, sunFactor) + frng.range(-0.04, 0.03);
        g = lerp(0.48, 0.74, sunFactor) + frng.range(-0.04, 0.04);
        b = lerp(0.05, 0.16, sunFactor);
        r2 = r + 0.05;
        g2 = g - 0.10;
        b2 = b - 0.03;
      } else {
        // Layer 4 sunlit palette-knife crest highlights: luminous Naples yellow & pale lemon-gold!
        r = clamp(0.96 + frng.range(-0.02, 0.03), 0.90, 0.99);
        g = clamp(0.87 + sunFactor * 0.08 + frng.range(-0.03, 0.03), 0.78, 0.97);
        b = clamp(0.32 + sunFactor * 0.22 + frng.range(-0.05, 0.05), 0.18, 0.62);
        r2 = 0.98;
        g2 = 0.76;
        b2 = 0.16;
      }

      const bristleFreq =
        ringMode === 3 ? frng.range(4.8, 8.8) :
        ringMode === 1 ? frng.range(7.0, 13.0) :
        frng.range(8.5, 15.0);
      const bristleDepth =
        ringMode === 3 ? frng.range(0.62, 0.90) : frng.range(0.68, 0.94);

      pushStroke(
        spX,
        spY,
        halfW,
        profile,
        r,
        g,
        b,
        r2,
        g2,
        b2,
        ringMode === 3 ? frng.range(0.92, 1.0) : frng.range(0.88, 1.0),
        tStart,
        tStart + tDur,
        thickness,
        bristleFreq,
        bristleDepth,
        gloss,
        frng.range(0.28, 0.56),
        frng.next()
      );
    }

    /**
     * Paints a deeply organic, painterly 3-pass impasto seed disc:
     * (1) cohesive dark Vandyke-umber cushion base,
     * (2) organically varied warm golden-ochre / amber pollen ring,
     * (3) tactile asymmetric dark floret flecks in the domed center.
     * Zero mechanical evenly-spaced "clock-tick" dots!
     */
    function paintOrganicSeedDisc(f, R, cosT, sinT, discStartT, isHero, frng) {
      const discRadius = R * 0.43;
      const toSunX = (sunX - f.x) * aspect;
      const toSunY = sunY - f.y;
      const toSunLen = Math.hypot(toSunX, toSunY) || 1;

      function sunAtAngle(theta) {
        const dirX = Math.cos(theta);
        const dirY = Math.sin(theta);
        const dot =
          ((dirX * cosT - dirY * sinT) * toSunX + (dirX * sinT + dirY * cosT) * toSunY) /
          toSunLen;
        return clamp(dot * 0.5 + 0.5, 0, 1);
      }

      function buildDiscArc(rad, theta, arcSpan, radialDrift) {
        const minSpan = Math.max(0.0085, R * 0.11);
        for (let k = 0; k < POINTS_PER_STROKE; k++) {
          const s = k / (POINTS_PER_STROKE - 1) - 0.5;
          const ang = theta + s * arcSpan;
          const rr = Math.max(0.0, rad + s * radialDrift);
          const lx = Math.cos(ang) * rr;
          const ly = Math.sin(ang) * rr;
          const [nx, ny] = projectFlowerPt(f, lx, ly, cosT, sinT);
          spX[k] = nx;
          spY[k] = ny;
        }
        const dLen = Math.hypot((spX[11] - spX[0]) * aspect, spY[11] - spY[0]);
        if (dLen < minSpan) {
          const tangX = -Math.sin(theta);
          const tangY = Math.cos(theta);
          const [cx, cy] = projectFlowerPt(f, Math.cos(theta) * rad, Math.sin(theta) * rad, cosT, sinT);
          for (let k = 0; k < POINTS_PER_STROKE; k++) {
            const s = (k / (POINTS_PER_STROKE - 1) - 0.5) * minSpan;
            spX[k] = cx + (tangX * s) / aspect;
            spY[k] = cy + tangY * s;
          }
        }
      }

      // Pass 1: Cohesive velvety dark Vandyke-umber / roasted walnut cushion base
      const baseCount = isHero ? Math.round(clamp(R * 210, 18, 28)) : Math.round(clamp(R * 170, 8, 14));
      for (let i = 0; i < baseCount; i++) {
        const u = (i + 0.5) / baseCount;
        const rNorm = clamp(Math.sqrt(u) * 0.88 + frng.range(-0.07, 0.06), 0.04, 0.90);
        const rad = rNorm * discRadius;
        const theta = i * GOLDEN_ANGLE + frng.range(-0.42, 0.42);
        const sunFac = sunAtAngle(theta);

        buildDiscArc(rad, theta, frng.range(0.55, 1.15), frng.range(-0.08, 0.08) * discRadius);

        const midX = spX[6];
        const midY = spY[6];
        if (!isHero) {
          sampleFast(scene, midX, midY, sCheck);
          if (sCheck.region === REG_FOLIAGE) continue;
        }

        const dr = 0.11 + sunFac * 0.11 + frng.range(-0.02, 0.025);
        const dg = 0.065 + sunFac * 0.07 + frng.range(-0.015, 0.02);
        const db = 0.032 + sunFac * 0.025 + frng.range(-0.01, 0.01);
        const dabW = clamp(R * frng.range(0.055, 0.095), 0.0028, 0.0115);
        const tStart = clamp(discStartT + u * 0.20 + frng.range(-0.025, 0.025), 15.75, 22.12);

        pushStroke(
          spX, spY, dabW, PROFILE_IMPASTO,
          dr, dg, db, dr + 0.10, dg + 0.045, db + 0.01,
          frng.range(0.90, 1.0), tStart, tStart + frng.range(0.22, 0.32),
          frng.range(0.68, 0.84), frng.range(8.0, 15.0), frng.range(0.56, 0.82),
          frng.range(0.36, 0.56), frng.range(0.24, 0.46), frng.next()
        );
      }

      // Pass 2: Lush organic golden-ochre & warm amber pollen ring (varied sizes, curved sweeps, sunlit falloff!)
      const pollenCount = isHero ? Math.round(clamp(R * 270, 22, 36)) : Math.round(clamp(R * 170, 7, 13));
      for (let i = 0; i < pollenCount; i++) {
        const u = (i + frng.range(0.1, 0.9)) / pollenCount;
        // Organic non-uniform ring placement around rNorm ~ 0.55..0.88 (never rigid ticks!)
        const theta = u * Math.PI * 2.0 + frng.range(-0.28, 0.28);
        const rNorm = clamp(0.73 + frng.gaussian() * 0.085, 0.52, 0.89);
        const rad = rNorm * discRadius;
        const sunFac = sunAtAngle(theta);

        // Varied curved tangential strokes (some longer sweeping ochre arcs, some chunky golden dabs)
        const arcSpan = frng.range(0.28, 0.78);
        const radialDrift = frng.range(-0.07, 0.07) * discRadius;
        buildDiscArc(rad, theta, arcSpan, radialDrift);

        if (!isHero) {
          sampleFast(scene, spX[6], spY[6], sCheck);
          if (sCheck.region === REG_FOLIAGE) continue;
        }

        // Rich directional warmth: glowing raw ochre & amber-gold on sunlit arc, warm burnt-sienna on shadow arc
        const dr = lerp(0.38, 0.88, sunFac) + frng.range(-0.06, 0.06);
        const dg = lerp(0.20, 0.62, sunFac) + frng.range(-0.05, 0.05);
        const db = lerp(0.04, 0.14, sunFac) + frng.range(-0.02, 0.025);
        const dr2 = clamp(dr + (sunFac > 0.5 ? 0.11 : -0.10), 0.08, 0.97);
        const dg2 = clamp(dg + (sunFac > 0.5 ? 0.10 : -0.07), 0.04, 0.90);
        const db2 = clamp(db + 0.01, 0.02, 0.30);

        const dabW = clamp(R * frng.range(0.032, 0.068), 0.0022, 0.0085);
        const tStart = clamp(discStartT + 0.175 + u * 0.20 + frng.range(-0.03, 0.03), 15.95, 22.25);

        pushStroke(
          spX, spY, dabW, PROFILE_DAB,
          dr, dg, db, dr2, dg2, db2,
          frng.range(0.88, 1.0), tStart, tStart + frng.range(0.22, 0.34),
          frng.range(0.82, 0.99), frng.range(6.0, 12.5), frng.range(0.64, 0.92),
          frng.range(0.62, 0.88), frng.range(0.30, 0.56), frng.next()
        );
      }

      // Pass 3: Tactile Fibonacci spiral floret impasto flecks in dark olive-umber center (hero blooms)
      if (isHero) {
        const coreCount = Math.round(clamp(R * 170, 14, 24));
        for (let i = 0; i < coreCount; i++) {
          const u = (i + 0.5) / coreCount;
          const rNorm = clamp(Math.sqrt(u) * 0.58 + frng.range(-0.05, 0.05), 0.04, 0.62);
          const rad = rNorm * discRadius;
          const theta = i * GOLDEN_ANGLE + frng.range(-0.35, 0.35);
          const sunFac = sunAtAngle(theta);

          buildDiscArc(rad, theta, frng.range(0.24, 0.56), frng.range(-0.05, 0.05) * discRadius);

          // Olive-umber core + warm burnt-umber sculptural flecks
          const oliveMix = (1.0 - rNorm) * 0.45;
          const dr = 0.15 + sunFac * 0.14 + frng.range(-0.03, 0.03);
          const dg = 0.10 + oliveMix * 0.08 + sunFac * 0.09 + frng.range(-0.02, 0.02);
          const db = 0.04 + sunFac * 0.03;

          const dabW = clamp(R * frng.range(0.024, 0.050), 0.0022, 0.0064);
          const tStart = clamp(discStartT + 0.30 + u * 0.175, 18.00, 22.38);

          pushStroke(
            spX, spY, dabW, PROFILE_DAB,
            dr, dg, db, dr + 0.13, dg + 0.07, db + 0.015,
            frng.range(0.90, 1.0), tStart, tStart + frng.range(0.22, 0.32),
            frng.range(0.76, 0.94), frng.range(6.5, 13.0), frng.range(0.62, 0.90),
            frng.range(0.46, 0.72), frng.range(0.28, 0.52), frng.next()
          );
        }
      }
    }

    for (let fi = 0; fi < sortedFlowers.length; fi++) {
      const f = sortedFlowers[fi];
      const R = f.radius || 0.06;
      const isHero = f.layer !== undefined ? f.layer >= 2 : R >= heroThreshold;
      const frng = createPRNG((f.seed || (fi + 1) * 7919) ^ seed);
      const tilt = f.tilt || 0;
      const cosT = Math.cos(tilt);
      const sinT = Math.sin(tilt);
      const pCount = Math.max(10, Math.min(34, f.petalCount || (isHero ? 22 : 16)));

      if (isHero) {
        const hFrac = heroIdx / Math.max(1, heroFlowerTotal - 1);
        heroIdx++;
        const flowerBaseT = lerp(17.62, 20.55, hFrac);

        // 1. Back / Shadow Petal Ring
        for (let p = 0; p < pCount; p++) {
          const a = ((p + 0.5) / pCount) * Math.PI * 2 + frng.range(-0.08, 0.08);
          const r0 = R * frng.range(0.35, 0.40);
          const r1 = R * frng.range(0.90, 1.06);
          const curl = frng.range(-0.90, 0.90);
          const halfW = clamp(R * frng.range(0.084, 0.120), 0.0036, 0.0155);
          const tStart = flowerBaseT + (p / pCount) * 0.35 + frng.range(-0.038, 0.038);
          paintPetalStroke(
            f, cosT, sinT, a, r0, r1, curl, halfW, PROFILE_PETAL,
            tStart, frng.range(0.26, 0.40),
            frng.range(0.76, 0.90), frng.range(0.58, 0.78), 0, frng, false
          );
        }

        // 2. Main Front Thick Impasto Petal Ring
        for (let p = 0; p < pCount; p++) {
          const a = (p / pCount) * Math.PI * 2 + frng.range(-0.07, 0.07);
          const r0 = R * frng.range(0.38, 0.43);
          const r1 = R * frng.range(0.95, 1.11);
          const curl = frng.range(-1.00, 1.00);
          const halfW = clamp(R * frng.range(0.078, 0.112), 0.0034, 0.0145);
          const tStart = flowerBaseT + 0.325 + (p / pCount) * 0.45 + frng.range(-0.038, 0.038);
          paintPetalStroke(
            f, cosT, sinT, a, r0, r1, curl, halfW, PROFILE_PETAL,
            tStart, frng.range(0.26, 0.42),
            frng.range(0.88, 1.00), frng.range(0.72, 0.92), 1, frng, false
          );
        }

        // 3. Inner Short Collar Petals framing the seed disc
        const collarCount = Math.round(pCount * 0.65);
        for (let p = 0; p < collarCount; p++) {
          const a = ((p + 0.25) / collarCount) * Math.PI * 2 + frng.range(-0.12, 0.12);
          const r0 = R * frng.range(0.39, 0.44);
          const r1 = R * frng.range(0.60, 0.74);
          const curl = frng.range(-0.55, 0.55);
          const halfW = clamp(R * frng.range(0.052, 0.080), 0.0028, 0.0102);
          const tStart = flowerBaseT + 0.725 + (p / collarCount) * 0.275;
          paintPetalStroke(
            f, cosT, sinT, a, r0, r1, curl, halfW, PROFILE_IMPASTO,
            tStart, frng.range(0.22, 0.34),
            frng.range(0.85, 0.98), frng.range(0.68, 0.88), 2, frng, false
          );
        }

        // 4. Organic 3-Pass Sculpted Impasto Seed Disc (zero clock-tick dots!)
        paintOrganicSeedDisc(f, R, cosT, sinT, flowerBaseT + 0.90, true, frng);

        // 5. Layer 4 Sunlit Palette-Knife Crown Highlights on Hero Petals (t = 21.05..23.15s)
        const hlCount = Math.round(pCount * 0.56);
        for (let h = 0; h < hlCount; h++) {
          const sunAngle = Math.atan2(sunY - f.y, (sunX - f.x) * aspect) - tilt;
          const spread = (h / Math.max(1, hlCount - 1) - 0.5) * Math.PI * 1.40;
          const a = sunAngle + spread + frng.range(-0.15, 0.15);
          const r0 = R * frng.range(0.48, 0.64);
          const r1 = R * frng.range(0.94, 1.09);
          const curl = frng.range(-0.75, 0.75);
          const halfW = clamp(R * frng.range(0.044, 0.070), 0.0025, 0.0082);
          const tStart = clamp(lerp(21.05, 23.12, hFrac * 0.55 + (h / hlCount) * 0.45), 21.00, 23.15);

          paintPetalStroke(
            f, cosT, sinT, a, r0, r1, curl, halfW, PROFILE_KNIFE,
            tStart, frng.range(0.28, 0.44),
            frng.range(0.92, 1.00), frng.range(0.84, 0.95), 3, frng, true
          );
        }
      } else {
        // Mid-foreground sunflower (layer 1): completes cleanly BEFORE foreground heroes (t = 15.50..18.05s)
        const mFrac = midIdx / Math.max(1, midFlowerTotal - 1);
        midIdx++;
        const flowerBaseT = lerp(15.50, 17.05, mFrac);

        const midBack = Math.max(10, Math.round(pCount * 0.75));
        for (let p = 0; p < midBack; p++) {
          const a = ((p + 0.5) / midBack) * Math.PI * 2 + frng.range(-0.11, 0.11);
          const r0 = R * 0.36;
          const r1 = R * frng.range(0.90, 1.05);
          const halfW = clamp(R * frng.range(0.095, 0.135), 0.0026, 0.0080);
          const tStart = clamp(flowerBaseT + (p / midBack) * 0.30, 15.50, 17.88);
          paintPetalStroke(
            f, cosT, sinT, a, r0, r1, frng.range(-0.65, 0.65), halfW, PROFILE_PETAL,
            tStart, frng.range(0.24, 0.36),
            frng.range(0.70, 0.84), frng.range(0.56, 0.74), 0, frng, true
          );
        }

        for (let p = 0; p < pCount; p++) {
          const a = (p / pCount) * Math.PI * 2 + frng.range(-0.10, 0.10);
          const r0 = R * 0.39;
          const r1 = R * frng.range(0.94, 1.08);
          const halfW = clamp(R * frng.range(0.090, 0.130), 0.0025, 0.0076);
          const tStart = clamp(flowerBaseT + 0.25 + (p / pCount) * 0.35, 15.70, 18.05);
          paintPetalStroke(
            f, cosT, sinT, a, r0, r1, frng.range(-0.70, 0.70), halfW, PROFILE_PETAL,
            tStart, frng.range(0.24, 0.38),
            frng.range(0.78, 0.94), frng.range(0.64, 0.84), 1, frng, true
          );
        }

        // Organic mid-foreground seed disc
        paintOrganicSeedDisc(f, R, cosT, sinT, flowerBaseT + 0.55, false, frng);
      }
    }
  }

  // =========================================================================
  // LAYER 4B: JEWEL-LIKE PALETTE-KNIFE HIGHLIGHTS & BACKLIT CLOUD-RIM ACCENTS
  // t = 20.38s .. 23.68s (~440 luminous finishing strokes as raking light descends!)
  // =========================================================================
  {
    const targetAccents = 440;
    let added = 0;
    let attempts = 0;

    while (added < targetAccents && attempts < 9000) {
      attempts++;
      const nx = rng.range(0.01, 0.99);
      const ny = rng.range(0.01, 0.99);
      sampleFast(scene, nx, ny, s0);

      const reg = s0.region;
      const luma = s0.r * 0.299 + s0.g * 0.587 + s0.b * 0.114;

      let accept = false;
      let profile = PROFILE_KNIFE;
      let halfW = rng.range(0.0032, 0.0064);
      let len = rng.range(0.022, 0.052);
      let brighten = 0.52;
      let customThick;
      let customGloss;

      if (reg === REG_SUN_GLOW && luma > 0.64) {
        // Long, soft-tapered, organically blended sunlit cloud-billow sweeps (gentle 0.42..0.58 relief, ZERO zipper bars!)
        accept = rng.next() < 0.16;
        profile = PROFILE_FILBERT;
        halfW = rng.range(0.0048, 0.0080);
        len = rng.range(0.075, 0.145);
        brighten = 0.28;
        customThick = rng.range(0.42, 0.58);
        customGloss = rng.range(0.40, 0.58);
      } else if (reg === REG_MID_FIELD && s0.r > 0.62 && s0.g > 0.48 && s0.r > s0.b + 0.30) {
        // Luminous golden valley bloom sparkles (sleek curved flicks, never square dots!)
        accept = rng.next() < 0.48;
        profile = PROFILE_PETAL;
        halfW = rng.range(0.0024, 0.0044);
        len = rng.range(0.016, 0.034);
        brighten = 0.55;
      } else if (reg === REG_PETAL && luma > 0.52) {
        accept = rng.next() < 0.68;
        halfW = rng.range(0.0028, 0.0054);
        len = rng.range(0.020, 0.042);
        brighten = 0.65;
      } else if (reg === REG_FOLIAGE && s0.importance > 0.52 && luma > 0.26) {
        // Crisp sunlit chartreuse-gold leaf edges catching grazing light!
        accept = rng.next() < 0.55;
        profile = PROFILE_IMPASTO;
        halfW = rng.range(0.0028, 0.0052);
        len = rng.range(0.028, 0.058);
        brighten = 0.48;
      } else if (reg === REG_HILLS && s0.importance > 0.58 && luma > 0.36) {
        accept = rng.next() < 0.26;
        profile = PROFILE_FILBERT;
        halfW = rng.range(0.0032, 0.0056);
        len = rng.range(0.030, 0.062);
        brighten = 0.35;
        customThick = rng.range(0.42, 0.58);
        customGloss = rng.range(0.38, 0.54);
      }

      if (!accept) continue;

      const frac = added / targetAccents;
      const tStart = clamp(lerp(20.45, 23.15, frac) + rng.range(-0.20, 0.15), 20.38, 23.20);
      const tDur = rng.range(0.28, 0.48);

      traceSceneStroke(nx, ny, 4, halfW, len, profile, tStart, tDur, {
        brighten,
        thickness: customThick !== undefined ? customThick : rng.range(0.86, 1.0),
        gloss: customGloss !== undefined ? customGloss : rng.range(0.78, 0.95),
      });
      added++;
    }
  }

  // =========================================================================
  // DETERMINISTIC MONOTONIC SORT BY tStart (AND tEnd TIE-BREAKER)
  // =========================================================================
  const order = new Uint32Array(strokeCount);
  for (let i = 0; i < strokeCount; i++) order[i] = i;

  order.sort((a, b) => {
    const ta = rawStroke[a * 12 + 4];
    const tb = rawStroke[b * 12 + 4];
    if (ta !== tb) return ta - tb;
    const ea = rawStroke[a * 12 + 5];
    const eb = rawStroke[b * 12 + 5];
    if (ea !== eb) return ea - eb;
    return a - b;
  });

  const spineData = new Float32Array(strokeCount * POINTS_PER_STROKE * 4);
  const strokeData = new Float32Array(strokeCount * 12);
  const secondaryColorData = new Float32Array(strokeCount * 3);

  const SPINE_STRIDE = POINTS_PER_STROKE * 4;
  for (let dst = 0; dst < strokeCount; dst++) {
    const src = order[dst];

    const spSrc = src * SPINE_STRIDE;
    const spDst = dst * SPINE_STRIDE;
    for (let j = 0; j < SPINE_STRIDE; j++) {
      spineData[spDst + j] = rawSpine[spSrc + j];
    }

    const stSrc = src * 12;
    const stDst = dst * 12;
    for (let j = 0; j < 12; j++) {
      strokeData[stDst + j] = rawStroke[stSrc + j];
    }

    const secSrc = src * 3;
    const secDst = dst * 3;
    secondaryColorData[secDst] = rawSec[secSrc];
    secondaryColorData[secDst + 1] = rawSec[secSrc + 1];
    secondaryColorData[secDst + 2] = rawSec[secSrc + 2];
  }

  return {
    count: strokeCount,
    pointsPerStroke: POINTS_PER_STROKE,
    spineData,
    strokeData,
    secondaryColorData,
    phases: PHASES,
  };
}
