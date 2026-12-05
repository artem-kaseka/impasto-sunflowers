/**
 * Deterministic PRNG (Mulberry32 / SplitMix32) and 2D gradient noise utilities.
 * Zero Math.random() usage anywhere.
 */

function hashSeed(seed) {
  let h = (seed === undefined || seed === null ? 0x9e3779b9 : Number(seed)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function createPRNG(seed = 1337) {
  let state = hashSeed(seed);
  let hasSpare = false;
  let spare = 0;

  function next() {
    // Mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function range(min, max) {
    return min + (max - min) * next();
  }

  function int(min, max) {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    return lo + Math.floor(next() * (hi - lo + 1));
  }

  function gaussian() {
    if (hasSpare) {
      hasSpare = false;
      return spare;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = next();
    v = next();
    const mag = Math.sqrt(-2.0 * Math.log(u));
    const angle = 2.0 * Math.PI * v;
    spare = mag * Math.sin(angle);
    hasSpare = true;
    return mag * Math.cos(angle);
  }

  function pick(arr) {
    if (!arr || arr.length === 0) return undefined;
    return arr[Math.floor(next() * arr.length)];
  }

  return { next, range, int, gaussian, pick };
}

// 16 evenly distributed unit gradients for isotropic 2D Perlin noise
const GRAD_COUNT = 16;
const GRAD_X = new Float64Array(GRAD_COUNT);
const GRAD_Y = new Float64Array(GRAD_COUNT);
for (let i = 0; i < GRAD_COUNT; i++) {
  const a = (i / GRAD_COUNT) * Math.PI * 2;
  GRAD_X[i] = Math.cos(a);
  GRAD_Y[i] = Math.sin(a);
}

export function createNoise2D(seed = 42) {
  const rng = createPRNG(seed);
  const perm = new Uint8Array(512);
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    const tmp = p[i];
    p[i] = p[j];
    p[j] = tmp;
  }
  for (let i = 0; i < 512; i++) {
    perm[i] = p[i & 255];
  }

  function noise(x, y) {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const xf = x - xi;
    const yf = y - yi;

    const X = xi & 255;
    const Y = yi & 255;

    // Quintic fade curve for C2-continuous derivatives
    const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
    const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);

    const aa = perm[perm[X] + Y] & 15;
    const ab = perm[perm[X] + Y + 1] & 15;
    const ba = perm[perm[X + 1] + Y] & 15;
    const bb = perm[perm[X + 1] + Y + 1] & 15;

    const x0 = xf;
    const x1 = xf - 1;
    const y0 = yf;
    const y1 = yf - 1;

    const n00 = GRAD_X[aa] * x0 + GRAD_Y[aa] * y0;
    const n10 = GRAD_X[ba] * x1 + GRAD_Y[ba] * y0;
    const n01 = GRAD_X[ab] * x0 + GRAD_Y[ab] * y1;
    const n11 = GRAD_X[bb] * x1 + GRAD_Y[bb] * y1;

    const nx0 = n00 + u * (n10 - n00);
    const nx1 = n01 + u * (n11 - n01);
    // Scale by ~1.414 so output spans roughly [-1, 1]
    return (nx0 + v * (nx1 - nx0)) * 1.4142135623730951;
  }

  function fbm(x, y, octaves = 4, lacunarity = 2.0, gain = 0.5) {
    let sum = 0;
    let amp = 1.0;
    let freq = 1.0;
    let norm = 0;
    for (let i = 0; i < octaves; i++) {
      sum += amp * noise(x * freq, y * freq);
      norm += amp;
      freq *= lacunarity;
      amp *= gain;
    }
    return norm > 0 ? sum / norm : 0;
  }

  function ridged(x, y, octaves = 4, lacunarity = 2.0, gain = 0.5) {
    let sum = 0;
    let amp = 0.5;
    let freq = 1.0;
    let norm = 0;
    let weight = 1.0;
    for (let i = 0; i < octaves; i++) {
      let n = 1.0 - Math.abs(noise(x * freq, y * freq));
      n = Math.max(0, Math.min(1, n));
      n = n * n * weight;
      weight = Math.max(0.2, Math.min(1.0, n * 1.6));
      sum += n * amp;
      norm += amp;
      freq *= lacunarity;
      amp *= gain;
    }
    return norm > 0 ? sum / norm : 0;
  }

  function curl(x, y, eps = 0.01) {
    const inv2e = 0.5 / eps;
    const dndy = (fbm(x, y + eps, 3) - fbm(x, y - eps, 3)) * inv2e;
    const dndx = (fbm(x + eps, y, 3) - fbm(x - eps, y, 3)) * inv2e;
    const fx = dndy;
    const fy = -dndx;
    const out = [fx, fy];
    out.x = fx;
    out.y = fy;
    return out;
  }

  return { noise, fbm, ridged, curl };
}
