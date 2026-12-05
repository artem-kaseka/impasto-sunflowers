import { createPRNG, createNoise2D } from './prng.js';

export const SCENE_WIDTH = 960;
export const SCENE_HEIGHT = 540;

// Region IDs
export const REGION_SKY = 0;
export const REGION_SUN_GLOW = 1;
export const REGION_DISTANT_HILLS = 2;
export const REGION_MID_FIELD = 3;
export const REGION_FOLIAGE = 4;
export const REGION_PETAL = 5;
export const REGION_SEED_DISC = 6;

const TWO_PI = Math.PI * 2;
const GOLDEN_ANGLE = 2.399963229728653;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function setPixel(colorData, flowData, regionData, importanceData, idx, r, g, b, fx, fy, region, importance) {
  const cIdx = idx << 2;
  colorData[cIdx] = clamp((r * 255 + 0.5) | 0, 0, 255);
  colorData[cIdx + 1] = clamp((g * 255 + 0.5) | 0, 0, 255);
  colorData[cIdx + 2] = clamp((b * 255 + 0.5) | 0, 0, 255);
  colorData[cIdx + 3] = 255;

  const fIdx = idx << 1;
  const len = Math.sqrt(fx * fx + fy * fy);
  if (len > 1e-6) {
    const inv = 1 / len;
    flowData[fIdx] = fx * inv;
    flowData[fIdx + 1] = fy * inv;
  } else {
    flowData[fIdx] = 1.0;
    flowData[fIdx + 1] = 0.0;
  }

  regionData[idx] = region;
  importanceData[idx] = clamp01(importance);
}

function blendPixel(colorData, flowData, regionData, importanceData, idx, r, g, b, alpha, fx, fy, region, importance) {
  if (alpha <= 0.002) return;
  if (alpha >= 0.992) {
    setPixel(colorData, flowData, regionData, importanceData, idx, r, g, b, fx, fy, region, importance);
    return;
  }
  const cIdx = idx << 2;
  const inv = 1 - alpha;
  const nr = (colorData[cIdx] * (1 / 255)) * inv + r * alpha;
  const ng = (colorData[cIdx + 1] * (1 / 255)) * inv + g * alpha;
  const nb = (colorData[cIdx + 2] * (1 / 255)) * inv + b * alpha;
  colorData[cIdx] = clamp((nr * 255 + 0.5) | 0, 0, 255);
  colorData[cIdx + 1] = clamp((ng * 255 + 0.5) | 0, 0, 255);
  colorData[cIdx + 2] = clamp((nb * 255 + 0.5) | 0, 0, 255);
  colorData[cIdx + 3] = 255;

  if (alpha > 0.32) {
    const fIdx = idx << 1;
    const len = Math.sqrt(fx * fx + fy * fy);
    if (len > 1e-6) {
      const invLen = 1 / len;
      const ufx = fx * invLen;
      const ufy = fy * invLen;
      const bfx = flowData[fIdx] * inv + ufx * alpha;
      const bfy = flowData[fIdx + 1] * inv + ufy * alpha;
      const blen = Math.sqrt(bfx * bfx + bfy * bfy);
      if (blen > 1e-6) {
        flowData[fIdx] = bfx / blen;
        flowData[fIdx + 1] = bfy / blen;
      } else {
        flowData[fIdx] = ufx;
        flowData[fIdx + 1] = ufy;
      }
    }
    if (alpha > 0.46) {
      regionData[idx] = region;
    }
    const newImp = clamp01(importance * alpha + importanceData[idx] * inv * 0.5);
    if (newImp > importanceData[idx]) importanceData[idx] = newImp;
  }
}

/**
 * Generates the procedural reference oil painting and directional flow field
 * for "Impasto Sunflower Field".
 */
export function generateReferenceScene(seed = 20260428) {
  const width = SCENE_WIDTH;
  const height = SCENE_HEIGHT;
  const aspect = width / height;
  const totalPixels = width * height;

  const colorData = new Uint8ClampedArray(totalPixels * 4);
  const flowData = new Float32Array(totalPixels * 2);
  const regionData = new Uint8Array(totalPixels);
  const importanceData = new Float32Array(totalPixels);

  const rng = createPRNG(seed);
  const cloudNoise = createNoise2D(seed + 101);
  const warpNoise = createNoise2D(seed + 211);
  const landNoise = createNoise2D(seed + 307);
  const detailNoise = createNoise2D(seed + 419);

  // Golden storm sunbreak at upper-left-center
  const sunPos = {
    x: 0.31 + rng.range(-0.008, 0.008),
    y: 0.23 + rng.range(-0.006, 0.006),
  };

  // ---------------------------------------------------------------------------
  // 1. Precompute taller, sculptural rolling hills & varied cypress clusters
  // ---------------------------------------------------------------------------
  const farRidgeY = new Float32Array(width);
  const midRidgeY = new Float32Array(width);
  const fieldStartY = new Float32Array(width);
  const farSlope = new Float32Array(width);
  const midSlope = new Float32Array(width);
  const treeCanopyH = new Float32Array(width);

  // Asymmetric, organic cypress & hedgerow clusters (varied widths, heights, non-uniform spacing)
  const treeClusters = [
    { x: 0.075, w: 0.055, h: 0.036, spire: 1.0 },
    { x: 0.145, w: 0.022, h: 0.046, spire: 1.4 }, // slender tall cypress trio on left knoll
    { x: 0.175, w: 0.032, h: 0.024, spire: 0.6 },
    { x: 0.455, w: 0.018, h: 0.034, spire: 1.3 }, // lone distant cypress pair near valley saddle
    { x: 0.480, w: 0.026, h: 0.020, spire: 0.5 },
    { x: 0.615, w: 0.048, h: 0.032, spire: 0.8 },
    { x: 0.680, w: 0.026, h: 0.044, spire: 1.35 },
    { x: 0.840, w: 0.052, h: 0.030, spire: 0.7 },
  ];

  for (let x = 0; x < width; x++) {
    const nx = x / (width - 1);
    // Dramatic undulating distant hills framing a sweeping sunlit golden valley at x ~ 0.35
    const valleySaddle = Math.exp(-Math.pow((nx - 0.35) / 0.21, 2));
    const leftMassif = Math.exp(-Math.pow((nx - 0.09) / 0.24, 2)) * 0.068;
    const rightMassif = Math.exp(-Math.pow((nx - 0.72) / 0.32, 2)) * 0.062;
    const farSwell = Math.sin(nx * Math.PI * 2.6 + 0.6) * 0.016;

    const nFar = landNoise.fbm(nx * 3.6 + 1.4, 0.7, 3) * 0.024;
    const nMid = landNoise.fbm(nx * 5.0 + 6.1, 2.5, 3) * 0.020;
    const nField = landNoise.noise(nx * 5.8 + 9.1, 4.1) * 0.010;

    // Taller atmospheric blue-violet far ridge (y ~ 0.38..0.46)
    farRidgeY[x] = 0.452 - leftMassif - rightMassif + valleySaddle * 0.028 + farSwell + nFar;
    // Rolling warm ochre-olive mid hillside (y ~ 0.44..0.50)
    const midLift = Math.exp(-Math.pow((nx - 0.16) / 0.26, 2)) * 0.028
      + Math.exp(-Math.pow((nx - 0.66) / 0.28, 2)) * 0.032;
    midRidgeY[x] = Math.max(farRidgeY[x] + 0.024, 0.484 - midLift + valleySaddle * 0.016 + nMid * 0.75);
    fieldStartY[x] = midRidgeY[x] + 0.028 + (1 - valleySaddle) * 0.014 + nField * 0.5;

    // Painterly irregular cypress & oak silhouettes
    let treeH = 0;
    for (let c = 0; c < treeClusters.length; c++) {
      const tc = treeClusters[c];
      const dx = (nx - tc.x) / tc.w;
      if (dx > -2.2 && dx < 2.2) {
        const env = Math.exp(-dx * dx * 1.4);
        const foliage = 0.55 + 0.45 * detailNoise.noise(nx * 44.0 + c * 3.7, 1.5);
        const spires = Math.pow(Math.max(0, detailNoise.noise(nx * 105.0 + c * 7.1, 3.2)), 1.35) * tc.spire;
        const h = env * tc.h * (0.42 + foliage * 0.58 + spires * 0.55);
        if (h > treeH) treeH = h;
      }
    }
    treeCanopyH[x] = treeH;
  }

  for (let x = 0; x < width; x++) {
    const xm = x > 0 ? x - 1 : 0;
    const xp = x < width - 1 ? x + 1 : width - 1;
    farSlope[x] = (farRidgeY[xp] - farRidgeY[xm]) * (width * 0.5);
    midSlope[x] = (midRidgeY[xp] - midRidgeY[xm]) * (width * 0.5);
  }

  // ---------------------------------------------------------------------------
  // 2. Half-res multi-layered stormy sky cloud field + sculpted billows + curl flow
  // ---------------------------------------------------------------------------
  const hw = width >> 1; // 480
  const hh = Math.ceil((height * 0.54) / 2) + 2;
  const cloudDensity = new Float32Array(hw * hh);
  const cloudBillow = new Float32Array(hw * hh);
  const cloudWarmCrest = new Float32Array(hw * hh);
  const skyFlowX = new Float32Array(hw * hh);
  const skyFlowY = new Float32Array(hw * hh);

  for (let hy = 0; hy < hh; hy++) {
    const ny = (hy * 2) / (height - 1);
    const skyDepth = clamp01(1.0 - ny / 0.52);
    const syBase = ny * (1.40 + (1.0 - skyDepth) * 1.35);

    for (let hx = 0; hx < hw; hx++) {
      const nx = (hx * 2) / (width - 1);
      const sx = nx * aspect;

      // Swirling domain warp for organic Turner/Van Gogh turbulent clouds
      const wx = warpNoise.fbm(sx * 1.45 + 1.8, syBase * 1.55 + 0.5, 3) * 0.44;
      const wy = warpNoise.fbm(sx * 1.45 + 7.2, syBase * 1.55 + 4.3, 3) * 0.34;

      const mainCloud = cloudNoise.fbm((sx + wx) * 2.15, (syBase + wy) * 2.45, 4, 2.05, 0.52);
      const cumulus = cloudNoise.ridged((sx + wx * 0.8) * 3.1 + 3.4, (syBase + wy * 0.8) * 3.3, 3);
      const wisp = detailNoise.fbm((sx - wx * 0.55) * 4.4 + 9.0, (syBase + wy * 0.45) * 5.6, 2);

      // Compact, dramatic cloud rupture at sunPos (NOT an oversized flat yellow dome!)
      const dxS = (nx - sunPos.x) * aspect;
      const dyS = (ny - sunPos.y) * 1.55;
      const distS = Math.sqrt(dxS * dxS + dyS * dyS);
      const coreBreak = Math.exp(-distS * distS * (18.5 + mainCloud * 4.5));
      const outerBreak = Math.exp(-distS * distS * 5.2) * (0.35 + 0.65 * clamp01(0.32 - mainCloud));

      // Multi-layered brooding storm masses framing upper-left, top arch, and massive sculpted right thunderhead
      const topLeftCanopy = smoothstep(0.38, 0.0, nx) * smoothstep(0.28, 0.0, ny) * (0.64 + 0.25 * wisp);
      const topArch = smoothstep(0.22, 0.0, ny) * (0.50 + 0.22 * (0.5 + mainCloud));
      const rightThunderhead = smoothstep(0.34, 0.74, nx) * (0.36 + 0.28 * smoothstep(0.45, 0.04, ny));
      const leftEdgeBank = smoothstep(0.22, 0.0, nx) * smoothstep(0.42, 0.08, ny) * 0.46;

      // Dramatic ragged foreground storm cloud bars slicing boldly in front of the golden break!
      const finger1Y = 0.148 + 0.028 * Math.sin(nx * 5.2 + 0.4) + mainCloud * 0.025;
      const finger1 = Math.exp(-Math.pow((ny - finger1Y) / 0.038, 2))
        * smoothstep(-0.02, 0.06, nx) * (1 - smoothstep(0.28, 0.46, nx))
        * (0.76 + 0.24 * clamp01(0.5 + wisp));

      const finger2Y = 0.312 - 0.022 * Math.cos(nx * 5.5 - 0.2) + mainCloud * 0.022;
      const finger2 = Math.exp(-Math.pow((ny - finger2Y) / 0.036, 2))
        * smoothstep(0.24, 0.34, nx) * (1 - smoothstep(0.56, 0.78, nx))
        * (0.74 + 0.26 * clamp01(0.5 + cumulus * 0.6));

      const finger3Y = 0.228 + 0.018 * Math.sin(nx * 7.0 + 1.2) + wisp * 0.016;
      const finger3 = Math.exp(-Math.pow((ny - finger3Y) / 0.024, 2))
        * smoothstep(0.02, 0.10, nx) * (1 - smoothstep(0.20, 0.30, nx))
        * (0.72 + 0.22 * clamp01(0.5 + mainCloud));

      // Secondary sunlit cloud shelf breaking through the right thunderhead for volumetric depth
      const rightShelf = Math.exp(-Math.pow((ny - (0.20 + (nx - 0.68) * 0.16)) / 0.085, 2))
        * smoothstep(0.44, 0.66, nx) * (1 - smoothstep(0.84, 0.99, nx));

      // Compute background cloud deck with opening, then layer foreground ragged storm bars in front!
      const bgDensity = clamp01(
        0.54 + mainCloud * 0.44 + (cumulus - 0.38) * 0.34 + wisp * 0.16
        + topLeftCanopy + topArch + rightThunderhead + leftEdgeBank
        - coreBreak * 1.05 - outerBreak * 0.42
      );
      let density = clamp01(Math.max(bgDensity, finger1, finger2, finger3));

      const hIdx = hy * hw + hx;
      cloudDensity[hIdx] = density;
      cloudBillow[hIdx] = clamp01(cumulus * 0.68 + (0.5 + mainCloud * 0.5) * 0.32);
      // Warm side-lit cumulus crests inside the right & upper cloud banks
      cloudWarmCrest[hIdx] = clamp01(
        (cumulus * 0.85 + wisp * 0.35 - 0.22) * (0.45 + 0.95 * rightShelf + 0.55 * Math.exp(-distS * 1.6))
      );
    }
  }

  // Smooth, sweeping storm cloud flow (longer gentle sweeping arcs for billowing cloud ribbons!)
  for (let hy = 0; hy < hh; hy++) {
    const ny = (hy * 2) / (height - 1);
    const ym = hy > 0 ? hy - 1 : 0;
    const yp = hy < hh - 1 ? hy + 1 : hh - 1;
    for (let hx = 0; hx < hw; hx++) {
      const nx = (hx * 2) / (width - 1);
      const xm = hx > 0 ? hx - 1 : 0;
      const xp = hx < hw - 1 ? hx + 1 : hw - 1;

      const ddx = (cloudDensity[hy * hw + xp] - cloudDensity[hy * hw + xm]) * 6.5;
      const ddy = (cloudDensity[yp * hw + hx] - cloudDensity[ym * hw + hx]) * 6.5;

      // Curl follows cloud billow contours, blended strongly with sweeping horizontal wind strata
      let fx = ddy * 0.65 + 0.92;
      let fy = -ddx * 0.65 - 0.18 * Math.cos(nx * 4.2 + ny * 3.0) - (nx - sunPos.x) * 0.24;

      const dxS = nx - sunPos.x;
      const dyS = ny - sunPos.y;
      const rS = Math.sqrt(dxS * dxS + dyS * dyS) + 0.08;
      const swirlW = Math.exp(-rS * rS * 7.5) * 0.32;
      fx += (-dyS / rS) * swirlW;
      fy += (dxS / rS) * swirlW;

      const len = Math.sqrt(fx * fx + fy * fy) || 1;
      const hIdx = hy * hw + hx;
      skyFlowX[hIdx] = fx / len;
      skyFlowY[hIdx] = fy / len;
    }
  }

  // Half-res ground noise tables (for rich smooth painterly field variations)
  const gw = width >> 1; // 480
  const gh = (height >> 1) + 1; // 271
  const fieldPatch = new Float32Array(gw * gh);
  const fieldSparkle = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const ny = (gy * 2) / (height - 1);
    if (ny < 0.34) continue;
    for (let gx = 0; gx < gw; gx++) {
      const nx = (gx * 2) / (width - 1);
      const gIdx = gy * gw + gx;
      fieldPatch[gIdx] = landNoise.fbm(nx * 6.4 + 2.1, ny * 9.5 + 0.8, 3);
      fieldSparkle[gIdx] = detailNoise.noise(nx * 28.0 + 4.0, ny * 42.0 + 1.2);
    }
  }

  function sampleHalfSky(arr, x, y) {
    const fx = clamp(x * 0.5, 0, hw - 1.001);
    const fy = clamp(y * 0.5, 0, hh - 1.001);
    const ix = fx | 0;
    const iy = fy | 0;
    const tx = fx - ix;
    const ty = fy - iy;
    const r0 = iy * hw + ix;
    const r1 = r0 + hw;
    const v0 = arr[r0] + (arr[r0 + 1] - arr[r0]) * tx;
    const v1 = arr[r1] + (arr[r1 + 1] - arr[r1]) * tx;
    return v0 + (v1 - v0) * ty;
  }

  function sampleHalfGround(arr, x, y) {
    const fx = clamp(x * 0.5, 0, gw - 1.001);
    const fy = clamp(y * 0.5, 0, gh - 1.001);
    const ix = fx | 0;
    const iy = fy | 0;
    const tx = fx - ix;
    const ty = fy - iy;
    const r0 = iy * gw + ix;
    const r1 = r0 + gw;
    const v0 = arr[r0] + (arr[r0 + 1] - arr[r0]) * tx;
    const v1 = arr[r1] + (arr[r1 + 1] - arr[r1]) * tx;
    return v0 + (v1 - v0) * ty;
  }

  // ---------------------------------------------------------------------------
  // 3. Render Multi-Layered Stormy Sky, Undulating Hills, and Sweeping Valley Field
  // ---------------------------------------------------------------------------
  for (let y = 0; y < height; y++) {
    const ny = y / (height - 1);
    const rowOffset = y * width;

    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      const idx = rowOffset + x;
      const fRidge = farRidgeY[x];
      const mRidge = midRidgeY[x];
      const fStart = fieldStartY[x];
      const tTop = mRidge - treeCanopyH[x];

      // --------------------- A. MULTI-LAYERED STORMY GOLDEN SKY ---------------------
      if (ny < fRidge && ny < tTop) {
        const dens = sampleHalfSky(cloudDensity, x, y);
        const billow = sampleHalfSky(cloudBillow, x, y);
        const warmCrest = sampleHalfSky(cloudWarmCrest, x, y);
        const sfx = sampleHalfSky(skyFlowX, x, y);
        const sfy = sampleHalfSky(skyFlowY, x, y);

        const dxS = (nx - sunPos.x) * aspect;
        const dyS = ny - sunPos.y;
        const distSq = dxS * dxS + dyS * dyS;
        const distS = Math.sqrt(distSq);

        // Two-tap directional light marching toward sunbreak for fiery backlit cloud rims!
        const invDist = 1 / (distS + 0.04);
        const stepX = (dxS / aspect) * invDist;
        const stepY = dyS * invDist;
        const densNearSun = sampleHalfSky(cloudDensity, clamp(x - stepX * 14, 0, width - 1), clamp(y - stepY * 14, 0, height * 0.53));
        const densFarSun = sampleHalfSky(cloudDensity, clamp(x - stepX * 30, 0, width - 1), clamp(y - stepY * 30, 0, height * 0.53));

        const sunProx = Math.exp(-distSq * 2.4);
        const rimEdge = clamp01((dens - densNearSun) * 3.4 + (dens - densFarSun) * 1.45);
        const backlitRim = clamp01(rimEdge * smoothstep(0.18, 0.64, dens) * (1 - smoothstep(0.84, 0.99, dens)) * (0.48 + 1.40 * sunProx));

        // Soft warm golden light shafts slanting diagonally down-right toward the valley
        const shaftU = dxS * 0.52 - dyS * 0.85;
        const belowSun = smoothstep(-0.02, 0.16, dyS) * smoothstep(0.05, 0.17, distS) * Math.exp(-distS * 1.65);
        const shaftBands = 0.5 + 0.5 * Math.sin(shaftU * 19.0 + billow * 2.1);
        const shafts = belowSun * (0.25 + 0.75 * shaftBands * shaftBands) * (1 - dens * 0.58) * 0.42;

        // Open sky backdrop behind clouds: moody storm cerulean-slate -> rich amber-gold -> glowing warm core
        const hGrad = clamp01(ny / 0.46);
        let skyR = lerp(0.14, 0.52, hGrad);
        let skyG = lerp(0.22, 0.46, hGrad);
        let skyB = lerp(0.38, 0.42, hGrad);

        const sunCore = Math.exp(-distSq * 62.0);
        const sunHalo = Math.exp(-distSq * 15.0);
        const sunAura = Math.exp(-distSq * 3.8);

        // Rich amber-ochre -> warm Naples yellow -> luminous ivory-gold center
        skyR = lerp(skyR, 0.88, sunAura * 0.72);
        skyG = lerp(skyG, 0.58, sunAura * 0.68);
        skyB = lerp(skyB, 0.24, sunAura * 0.60);

        skyR = lerp(skyR, 0.97, sunHalo * 0.84);
        skyG = lerp(skyG, 0.79, sunHalo * 0.80);
        skyB = lerp(skyB, 0.38, sunHalo * 0.70);

        skyR = lerp(skyR, 1.00, sunCore * 0.94);
        skyG = lerp(skyG, 0.94, sunCore * 0.91);
        skyB = lerp(skyB, 0.72, sunCore * 0.85);

        // Sculptural storm cloud palette:
        // Deep Prussian blue, slate-indigo, Payne's grey midtones, smoky violet-umber undersides, warm ochre-catching billows
        const cloudThick = clamp01(dens * 0.80 + (1 - billow) * 0.28);
        let clR = lerp(0.36, 0.085, cloudThick);
        let clG = lerp(0.40, 0.135, cloudThick);
        let clB = lerp(0.50, 0.245, cloudThick);

        // Warm violet-umber / stormy mauve undersides along heavy cloud bellies
        const belly = smoothstep(0.12, 0.42, ny) * smoothstep(0.42, 0.85, dens);
        clR = lerp(clR, 0.30, belly * 0.56);
        clG = lerp(clG, 0.21, belly * 0.52);
        clB = lerp(clB, 0.30, belly * 0.44);

        // Volumetric side-lit cumulus crests inside the right & upper storm banks (breaks up flat navy!)
        const crestAmt = clamp01(warmCrest * (1 - cloudThick * 0.35));
        const crestR = lerp(0.54, 0.84, sunProx * 0.85);
        const crestG = lerp(0.48, 0.60, sunProx * 0.85);
        const crestB = lerp(0.54, 0.36, sunProx * 0.85);
        clR = lerp(clR, crestR, crestAmt * 0.62);
        clG = lerp(clG, crestG, crestAmt * 0.58);
        clB = lerp(clB, crestB, crestAmt * 0.52);

        // Fiery burnt-sienna / apricot-amber / Naples-gold backlit cloud rims!
        const rimT = clamp01(sunProx * 1.45);
        const rimR = lerp(0.84, 1.00, rimT);
        const rimG = lerp(0.44, 0.84, rimT);
        const rimB = lerp(0.18, 0.42, rimT);
        clR = lerp(clR, rimR, backlitRim * 0.94);
        clG = lerp(clG, rimG, backlitRim * 0.92);
        clB = lerp(clB, rimB, backlitRim * 0.86);

        const cloudAlpha = smoothstep(0.24, 0.74, dens);
        let r = lerp(skyR, clR, cloudAlpha);
        let g = lerp(skyG, clG, cloudAlpha);
        let b = lerp(skyB, clB, cloudAlpha);

        // Atmospheric golden light shafts + warm horizon atmospheric glow
        r += shafts * 0.40;
        g += shafts * 0.27;
        b += shafts * 0.09;

        const hMist = smoothstep(fRidge - 0.08, fRidge, ny) * (0.24 + 0.48 * sunAura);
        r = lerp(r, 0.84, hMist * 0.44);
        g = lerp(g, 0.64, hMist * 0.40);
        b = lerp(b, 0.36, hMist * 0.34);

        // Keep REGION_SUN_GLOW tightly focused on true radiant core & fiery backlit cloud rims!
        const isGlow = sunCore > 0.22 || sunHalo > 0.52 || backlitRim > 0.36;
        const region = isGlow ? REGION_SUN_GLOW : REGION_SKY;
        const importance = isGlow
          ? clamp01(0.60 + backlitRim * 0.26 + sunCore * 0.16)
          : clamp01(0.20 + crestAmt * 0.28 + (1 - Math.abs(cloudAlpha - 0.5) * 2) * 0.22);

        setPixel(colorData, flowData, regionData, importanceData, idx, clamp01(r), clamp01(g), clamp01(b), sfx, sfy, region, importance);
        continue;
      }

      // --------------------- B. TALLER UNDULATING HILLS & CYPRESS CLUSTERS ---------------------
      if (ny < fStart) {
        const sunHaze = Math.exp(-Math.pow((nx - sunPos.x) / 0.29, 2));
        const hillTex = sampleHalfGround(fieldPatch, x, y);

        // Varied painterly cypress & hedgerow clusters on the mid ridge
        if (ny >= tTop && ny < mRidge + 0.008 && treeCanopyH[x] > 0.004) {
          const depthT = clamp01((ny - tTop) / (treeCanopyH[x] + 0.008));
          const foli = sampleHalfGround(fieldSparkle, x, y);
          const rimLit = (1 - depthT) * (0.28 + 0.72 * sunHaze) * smoothstep(-0.25, 0.55, foli);
          let r = lerp(0.10, 0.42, rimLit) + foli * 0.025;
          let g = lerp(0.16, 0.38, rimLit) + foli * 0.025;
          let b = lerp(0.14, 0.17, rimLit);
          const baseBlend = smoothstep(0.68, 1.0, depthT);
          r = lerp(r, 0.34 + sunHaze * 0.26, baseBlend * 0.48);
          g = lerp(g, 0.36 + sunHaze * 0.18, baseBlend * 0.48);
          b = lerp(b, 0.17, baseBlend * 0.48);
          setPixel(colorData, flowData, regionData, importanceData, idx, clamp01(r), clamp01(g), clamp01(b), 0.16, -0.98, REGION_DISTANT_HILLS, 0.58);
          continue;
        }

        if (ny < mRidge) {
          // Far atmospheric blue-violet hills warming to dusty golden-mauve under sun shafts
          const ridgeT = clamp01((ny - fRidge) / (mRidge - fRidge + 0.001));
          const slopeLit = clamp01(0.45 - farSlope[x] * 0.28 + hillTex * 0.28);
          let r = lerp(0.19, 0.34, slopeLit * 0.6 + ridgeT * 0.4);
          let g = lerp(0.22, 0.34, slopeLit * 0.6 + ridgeT * 0.4);
          let b = lerp(0.36, 0.44, slopeLit * 0.5 + (1 - ridgeT) * 0.5);

          // Warm golden-amber atmospheric shaft bathing the valley saddle
          r = lerp(r, 0.74, sunHaze * 0.54);
          g = lerp(g, 0.56, sunHaze * 0.48);
          b = lerp(b, 0.35, sunHaze * 0.42);

          setPixel(colorData, flowData, regionData, importanceData, idx, clamp01(r), clamp01(g), clamp01(b), 1.0, farSlope[x] * 0.72, REGION_DISTANT_HILLS, 0.46);
        } else {
          // Warm ochre-olive sunlit rolling mid-hills with sienna shadow folds
          const midT = clamp01((ny - mRidge) / (fStart - mRidge + 0.001));
          const sunlitSlope = clamp01(0.40 + 0.52 * sunHaze - midSlope[x] * 0.22 + hillTex * 0.42);
          let r = lerp(0.24, 0.70, sunlitSlope);
          let g = lerp(0.28, 0.56, sunlitSlope);
          let b = lerp(0.15, 0.18, sunlitSlope);

          r = lerp(r, 0.66, midT * 0.34);
          g = lerp(g, 0.52, midT * 0.30);
          b = lerp(b, 0.14, midT * 0.26);

          setPixel(colorData, flowData, regionData, importanceData, idx, clamp01(r), clamp01(g), clamp01(b), 1.0, midSlope[x] * 0.75, REGION_DISTANT_HILLS, 0.52);
        }
        continue;
      }

      // --------------------- C. SWEEPING GOLDEN VALLEY & MIDGROUND FIELD ---------------------
      const depth = clamp01((ny - fStart) / (1.0 - fStart));
      const vanishX = 0.34;
      const dxV = nx - vanishX;
      // Graceful S-curve sweeping valley furrows leading the eye straight to the sunbreak!
      const curveOffset = Math.sin(depth * 2.6 + 0.4) * 0.08 * (1 - depth * 0.32);
      const uField = (dxV + curveOffset) / (0.12 + depth * 0.90);
      const vField = Math.log(depth + 0.06) * 2.1;

      const patch = sampleHalfGround(fieldPatch, x, y);
      const spark = sampleHalfGround(fieldSparkle, x, y);

      // Broader, smoother sweeping golden ribbons (avoids choppy high-frequency speckles!)
      const rowWave = Math.sin(uField * 9.5 + patch * 2.6);
      const crossDrift = Math.cos(vField * 2.8 + uField * 1.8 + patch * 2.0);

      // Chiaroscuro sunlight river pouring down the center-left valley, deeper cool-olive shadow flanks!
      const valleyRiver = Math.exp(-Math.pow((nx - (0.35 + depth * 0.14)) / (0.26 + depth * 0.16), 2));
      const rightSunCatch = smoothstep(0.50, 0.88, nx) * smoothstep(0.02, 0.38, depth) * 0.45;
      const leftCloudShadow = smoothstep(0.28, 0.0, nx) * smoothstep(0.08, 0.45, depth) * 0.42;
      const lightField = clamp01(0.42 + valleyRiver * 0.58 + rightSunCatch - leftCloudShadow + patch * 0.18);

      const crownSignal = 0.58 + rowWave * 0.22 + crossDrift * 0.12 + patch * 0.24 + spark * 0.16;
      const isCrown = smoothstep(0.30, 0.74, crownSignal);

      // Deep Prussian-olive & sap-green foliage troughs
      const folR = lerp(0.09, 0.27, lightField);
      const folG = lerp(0.18, 0.40, lightField);
      const folB = lerp(0.08, 0.13, lightField);

      // Rich warm ochre -> cadmium gold -> sunlit chrome yellow valley sea
      let goldR = lerp(0.58, 0.96, lightField);
      let goldG = lerp(0.38, 0.77, lightField);
      let goldB = lerp(0.07, 0.14, lightField);

      // Soft warm burnt-ochre flower-center tonal richness in distance
      const warmDapple = smoothstep(0.35, 0.82, spark) * isCrown * 0.35;
      goldR = lerp(goldR, 0.54, warmDapple * 0.45);
      goldG = lerp(goldG, 0.31, warmDapple * 0.45);
      goldB = lerp(goldB, 0.06, warmDapple * 0.45);

      let r = lerp(folR, goldR, isCrown);
      let g = lerp(folG, goldG, isCrown);
      let b = lerp(folB, goldB, isCrown);

      // Warm golden atmospheric perspective mist near far valley saddle
      const distMist = Math.pow(1 - depth, 3.0) * (0.34 + 0.42 * Math.exp(-Math.pow((nx - sunPos.x) / 0.32, 2)));
      r = lerp(r, 0.76, distMist * 0.48);
      g = lerp(g, 0.60, distMist * 0.44);
      b = lerp(b, 0.28, distMist * 0.38);

      // Deep Prussian-green & dark burnt-umber foreground shadow troughs along the base (y = 0.72..1.0)
      const bottomDepth = smoothstep(0.72, 0.97, ny);
      if (bottomDepth > 0.001) {
        // Keep the center-left valley sunlit slightly further down before entering foreground shadows
        const valleyOpen = Math.exp(-Math.pow((nx - 0.40) / 0.16, 2)) * (1 - smoothstep(0.82, 0.95, ny));
        const shadowDepth = clamp01(bottomDepth * (1 - valleyOpen * 0.65));
        const pocket = smoothstep(-0.35, 0.40, patch) * shadowDepth;
        const darkR = lerp(0.085, 0.035, pocket);
        const darkG = lerp(0.125, 0.065, pocket);
        const darkB = lerp(0.065, 0.048, pocket);
        const mixAmt = clamp01(shadowDepth * 0.88 + pocket * 0.12);
        r = lerp(r, darkR, mixAmt);
        g = lerp(g, darkG, mixAmt);
        b = lerp(b, darkB, mixAmt);
      }

      // Sweeping perspective furrow flow vectors (curved smoothly across the golden hills!)
      const furX = dxV * 0.92 + Math.cos(depth * 2.6 + 0.4) * 0.26 + patch * 0.22;
      const furY = -(0.32 + depth * 0.42) + Math.sin(uField * 2.8) * 0.12;

      const region = bottomDepth > 0.58 && Math.abs(nx - 0.40) > 0.12 ? REGION_FOLIAGE : REGION_MID_FIELD;
      const importance = clamp01(0.40 + isCrown * 0.22 + depth * 0.16);
      setPixel(colorData, flowData, regionData, importanceData, idx, clamp01(r), clamp01(g), clamp01(b), furX, furY, region, importance);
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Painterly Rasterization Helpers for Curving Stems, Sculptural Leaves & Blooms
  // ---------------------------------------------------------------------------
  function drawStem(x0, y0, cx, cy, x1, y1, radiusStartPx, radiusEndPx, litBias, shadeDark) {
    const maxR = Math.max(radiusStartPx, radiusEndPx) + 2;
    const minX = Math.max(0, Math.floor(Math.min(x0, cx, x1) - maxR));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, cx, x1) + maxR));
    const minY = Math.max(0, Math.floor(Math.min(y0, cy, y1) - maxR));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, cy, y1) + maxR));

    const approxLen = Math.hypot(cx - x0, cy - y0) + Math.hypot(x1 - cx, y1 - cy);
    const stepSize = Math.max(1.2, Math.min(radiusStartPx, radiusEndPx) * 0.62);
    const steps = Math.max(20, Math.min(180, Math.ceil(approxLen / stepSize)));

    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const mt = 1 - t;
      const px = mt * mt * x0 + 2 * mt * t * cx + t * t * x1;
      const py = mt * mt * y0 + 2 * mt * t * cy + t * t * y1;
      const tx = 2 * mt * (cx - x0) + 2 * t * (x1 - cx);
      const ty = 2 * mt * (cy - y0) + 2 * t * (y1 - cy);
      const tLen = Math.sqrt(tx * tx + ty * ty) || 1;
      const utx = tx / tLen;
      const uty = ty / tLen;
      const nxPerp = -uty;
      const nyPerp = utx;

      const rad = lerp(radiusStartPx, radiusEndPx, t);
      const radLim = rad + 1.2;
      const radLimSq = radLim * radLim;
      const ix0 = Math.max(minX, Math.floor(px - radLim));
      const ix1 = Math.min(maxX, Math.ceil(px + radLim));
      const iy0 = Math.max(minY, Math.floor(py - radLim));
      const iy1 = Math.min(maxY, Math.ceil(py + radLim));

      for (let iy = iy0; iy <= iy1; iy++) {
        const dy = iy - py;
        const dySq = dy * dy;
        const rowOff = iy * width;
        for (let ix = ix0; ix <= ix1; ix++) {
          const dx = ix - px;
          const dSq = dx * dx + dySq;
          if (dSq > radLimSq) continue;
          const dist = Math.sqrt(dSq);

          const edgeAlpha = clamp01(1 - (dist - (rad - 0.8)) / 1.8);
          const side = (dx * nxPerp + dy * nyPerp) / (rad + 0.1);
          const sunDot = clamp01(0.42 - side * 0.60 + litBias * 0.25);
          const heightShade = clamp01(1 - t * 0.56) * (1 - shadeDark * 0.45);
          const lit = clamp01(sunDot * heightShade);

          // Deep Prussian-green shadow side -> warm yellow-green sunlit rim
          const r = lerp(0.05, 0.40, lit);
          const g = lerp(0.11, 0.48, lit);
          const b = lerp(0.075, 0.14, lit);

          blendPixel(
            colorData, flowData, regionData, importanceData,
            rowOff + ix, r, g, b, edgeAlpha,
            utx, uty, REGION_FOLIAGE, 0.68
          );
        }
      }
    }
  }

  function drawLeaf(bx, by, angle, lengthPx, widthPx, curve, litFactor, leafSeed) {
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const reach = lengthPx * 1.18 + widthPx * 0.6;
    const minX = Math.max(0, Math.floor(bx - reach));
    const maxX = Math.min(width - 1, Math.ceil(bx + reach));
    const minY = Math.max(0, Math.floor(by - reach));
    const maxY = Math.min(height - 1, Math.ceil(by + reach));

    const toSunX = sunPos.x * width - bx;
    const toSunY = sunPos.y * height - by;
    const toSunLen = Math.sqrt(toSunX * toSunX + toSunY * toSunY) || 1;
    const sdx = toSunX / toSunLen;
    const sdy = toSunY / toSunLen;
    const invLen = 1 / lengthPx;

    for (let iy = minY; iy <= maxY; iy++) {
      const dy = iy - by;
      const rowOff = iy * width;
      for (let ix = minX; ix <= maxX; ix++) {
        const dx = ix - bx;
        const lx = dx * cosA + dy * sinA;
        const u = lx * invLen;
        if (u < -0.05 || u > 1.03) continue;

        const ly = -dx * sinA + dy * cosA;
        const uC = clamp01(u);
        const vCenter = curve * uC * uC * lengthPx;
        const dv = ly - vCenter;

        // Broad sculptural heart-shaped sunflower leaf plane (full heart base, tapered tip)
        const sU = Math.sqrt(uC);
        const lobe = Math.sin(sU * (0.40 + 0.60 * sU) * Math.PI);
        const halfW = widthPx * (0.10 + 0.90 * lobe);
        const maxV = halfW * (1 + 0.05 * Math.sin(uC * 24.0 + leafSeed * 7.0));
        const absV = dv < 0 ? -dv : dv;
        if (absV > maxV + 1.4) continue;

        const vNorm = dv / (maxV + 0.001);
        const edgeAlpha = clamp01(1 - (absV - (maxV - 1.0)) / 2.2) * smoothstep(-0.04, 0.05, u);
        if (edgeAlpha <= 0.01) continue;

        // Distinct folded-plane lighting across the central midrib (one half catches warm gold sun, other falls into deep Prussian shadow!)
        const veinWave = Math.sin((uC * 10.5 - Math.abs(vNorm) * 4.0) * Math.PI);
        const midrib = Math.exp(-vNorm * vNorm * 34.0);
        const planeFold = vNorm < 0 ? 0.16 : -0.18;
        const bladeDot = (cosA * sdx + sinA * sdy) * 0.36 + (-sinA * sdx + cosA * sdy) * (-vNorm * 0.62 + planeFold);
        const tipSun = smoothstep(0.16, 0.92, uC) * 0.34;
        const rimGlow = smoothstep(0.65, 0.98, Math.abs(vNorm)) * clamp01(0.45 + bladeDot) * 0.34;

        const lit = clamp01(litFactor * 0.56 + bladeDot * 0.44 + tipSun + midrib * 0.15 + veinWave * 0.045 + rimGlow);

        // Rich tonal span: deep Prussian-viridian shadow trough -> lush sap green -> warm chartreuse-gold sunlit plane
        let r, g, b;
        if (lit < 0.46) {
          const t = lit / 0.46;
          r = lerp(0.032, 0.135, t);
          g = lerp(0.088, 0.275, t);
          b = lerp(0.072, 0.105, t);
        } else {
          const t = (lit - 0.46) / 0.54;
          r = lerp(0.135, 0.62, t);
          g = lerp(0.275, 0.64, t);
          b = lerp(0.105, 0.14, t);
        }

        const spineDx = 1.0;
        const spineDy = 2.0 * curve * uC + vNorm * 0.30;
        const fx = spineDx * cosA - spineDy * sinA;
        const fy = spineDx * sinA + spineDy * cosA;

        const imp = clamp01(0.66 + rimGlow * 0.48 + midrib * 0.12);
        blendPixel(
          colorData, flowData, regionData, importanceData,
          rowOff + ix, r, g, b, edgeAlpha,
          fx, fy, REGION_FOLIAGE, imp
        );
      }
    }
  }

  function drawSunflower(flower, isHero) {
    const cx = flower.x * width;
    const cy = flower.y * height;
    const radPx = flower.radius * height;
    const scaleY = flower.scaleY;
    const invScaleY = 1 / scaleY;
    const tilt = flower.tilt;
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    const fRng = createPRNG(flower.seed);

    const toSunX = sunPos.x * width - cx;
    const toSunY = sunPos.y * height - cy;
    const toSunLen = Math.sqrt(toSunX * toSunX + toSunY * toSunY) || 1;
    const sunDirX = toSunX / toSunLen;
    const sunDirY = toSunY / toSunLen;

    const discRad = radPx * 0.43;

    // 1. Dark calyx cup behind tilted blooms (slightly offset opposite the flower's face normal for 3D depth!)
    if (radPx > 14) {
      const calyxShift = (1.0 - scaleY) * radPx * 0.22;
      const calX = cx - sinT * calyxShift;
      const calY = cy + cosT * calyxShift;
      const calyxRad = radPx * 0.54;
      const calyxSq = calyxRad * calyxRad;
      const cMinX = Math.max(0, Math.floor(calX - calyxRad - 2));
      const cMaxX = Math.min(width - 1, Math.ceil(calX + calyxRad + 2));
      const cMinY = Math.max(0, Math.floor(calY - calyxRad - 2));
      const cMaxY = Math.min(height - 1, Math.ceil(calY + calyxRad + 2));
      for (let iy = cMinY; iy <= cMaxY; iy++) {
        const dy = iy - calY;
        const rowOff = iy * width;
        for (let ix = cMinX; ix <= cMaxX; ix++) {
          const dx = ix - calX;
          const lx = dx * cosT + dy * sinT;
          const ly = (-dx * sinT + dy * cosT) * invScaleY;
          const dSq = lx * lx + ly * ly;
          if (dSq > calyxSq) continue;
          const a = smoothstep(calyxRad, calyxRad * 0.70, Math.sqrt(dSq)) * 0.88;
          blendPixel(colorData, flowData, regionData, importanceData, rowOff + ix, 0.08, 0.16, 0.07, a, lx, ly, REGION_FOLIAGE, 0.66);
        }
      }
    }

    // 2. Two concentric rings of sculpted pointed petals
    const outerCount = flower.petalCount;
    const innerCount = isHero ? Math.max(12, Math.round(outerCount * 0.88)) : (radPx > 16 ? Math.round(outerCount * 0.8) : 0);

    function drawPetalRing(count, isInner) {
      const baseAngleOffset = isInner ? (Math.PI / count) + fRng.range(-0.1, 0.1) : fRng.range(0, TWO_PI);

      for (let p = 0; p < count; p++) {
        const pAngle = baseAngleOffset + (p / count) * TWO_PI + fRng.range(-0.075, 0.075);
        const pLen = radPx * (isInner ? fRng.range(0.50, 0.63) : fRng.range(0.57, 0.72));
        const invPLen = 1 / pLen;
        const pWidth = radPx * (isInner ? fRng.range(0.115, 0.155) : fRng.range(0.13, 0.175));
        const pBend = fRng.range(-0.15, 0.15);
        const warmShift = fRng.range(-0.09, 0.09);

        const cosP = Math.cos(pAngle);
        const sinP = Math.sin(pAngle);

        const wDirX = cosP * cosT - (sinP * scaleY) * sinT;
        const wDirY = cosP * sinT + (sinP * scaleY) * cosT;
        const wDirLen = Math.sqrt(wDirX * wDirX + wDirY * wDirY) || 1;
        const sunAlign = (wDirX * sunDirX + wDirY * sunDirY) / wDirLen;

        const startR = discRad * (isInner ? 0.85 : 0.77);
        const endR = startR + pLen;

        const sx0 = cx + (startR * cosP) * cosT - (startR * sinP * scaleY) * sinT;
        const sy0 = cy + (startR * cosP) * sinT + (startR * sinP * scaleY) * cosT;
        const sx1 = cx + (endR * cosP) * cosT - (endR * sinP * scaleY) * sinT;
        const sy1 = cy + (endR * cosP) * sinT + (endR * sinP * scaleY) * cosT;
        const pad = pWidth * 1.35 + 2.5;
        const minX = Math.max(0, Math.floor(Math.min(sx0, sx1) - pad));
        const maxX = Math.min(width - 1, Math.ceil(Math.max(sx0, sx1) + pad));
        const minY = Math.max(0, Math.floor(Math.min(sy0, sy1) - pad));
        const maxY = Math.min(height - 1, Math.ceil(Math.max(sy0, sy1) + pad));

        const petalSun = clamp01(0.46 + sunAlign * 0.46 + (isInner ? 0.14 : -0.07) + warmShift);
        const tipSunScale = clamp01(0.35 + sunAlign * 0.65);

        for (let iy = minY; iy <= maxY; iy++) {
          const dy = iy - cy;
          const rowOff = iy * width;
          for (let ix = minX; ix <= maxX; ix++) {
            const dx = ix - cx;
            const lx = dx * cosT + dy * sinT;
            const ly = (-dx * sinT + dy * cosT) * invScaleY;

            const along = lx * cosP + ly * sinP;
            const u = (along - startR) * invPLen;
            if (u < -0.04 || u > 1.03) continue;

            const uC = clamp01(u);
            const across = -lx * sinP + ly * cosP - pBend * uC * uC * pLen;

            const sU = Math.sqrt(uC);
            const profile = Math.sin(sU * (0.42 + 0.58 * sU) * Math.PI) * (1.0 - 0.16 * uC);
            const halfW = pWidth * (0.12 + 0.88 * profile);
            const absV = across < 0 ? -across : across;
            if (absV > halfW + 1.1) continue;

            const vNorm = across / (halfW + 0.001);
            const alpha = clamp01(1 - (absV - (halfW - 0.85)) / 1.7) * smoothstep(-0.03, 0.05, u);
            if (alpha <= 0.01) continue;

            const baseAO = smoothstep(0.0, 0.28, uC);
            const ridge = 1.0 - Math.abs(vNorm) * 0.26 + 0.10 * Math.cos(vNorm * 6.283);
            const tipGlow = smoothstep(0.55, 0.98, uC) * tipSunScale;

            const tone = clamp01(baseAO * (0.26 + petalSun * 0.64) + tipGlow * 0.26 + (ridge - 0.85) * 0.24);

            let r, g, b;
            if (tone < 0.35) {
              const t = tone * (1 / 0.35);
              r = lerp(0.50, 0.86, t);
              g = lerp(0.20, 0.45, t);
              b = lerp(0.035, 0.055, t);
            } else if (tone < 0.76) {
              const t = (tone - 0.35) * (1 / 0.41);
              r = lerp(0.86, 0.98, t);
              g = lerp(0.45, 0.80, t);
              b = lerp(0.055, 0.11, t);
            } else {
              const t = (tone - 0.76) * (1 / 0.24);
              r = lerp(0.98, 1.00, t);
              g = lerp(0.80, 0.94, t);
              b = lerp(0.11, 0.44, t);
            }

            if (!isInner) {
              r *= 0.91;
              g *= 0.86;
              b *= 0.84;
            }

            const localFx = cosP - sinP * (2.0 * pBend * uC);
            const localFy = sinP + cosP * (2.0 * pBend * uC);
            const fx = localFx * cosT - (localFy * scaleY) * sinT;
            const fy = localFx * sinT + (localFy * scaleY) * cosT;

            const imp = isHero ? clamp01(0.86 + tipGlow * 0.12) : clamp01(0.68 + tipGlow * 0.12);
            blendPixel(
              colorData, flowData, regionData, importanceData,
              rowOff + ix, clamp01(r), clamp01(g), clamp01(b), alpha,
              fx, fy, REGION_PETAL, imp
            );
          }
        }
      }
    }

    drawPetalRing(outerCount, false);
    if (innerCount > 0) drawPetalRing(innerCount, true);

    // 3. Rich Fibonacci-spiral seed disc with golden-ochre pollen ring & spiral flow
    const discLim = discRad + 1.4;
    const discLimSq = discLim * discLim;
    const invDisc = 1 / (discRad + 0.01);
    const dMinX = Math.max(0, Math.floor(cx - discRad - 2));
    const dMaxX = Math.min(width - 1, Math.ceil(cx + discRad + 2));
    const dMinY = Math.max(0, Math.floor(cy - discRad - 2));
    const dMaxY = Math.min(height - 1, Math.ceil(cy + discRad + 2));

    for (let iy = dMinY; iy <= dMaxY; iy++) {
      const dy = iy - cy;
      const rowOff = iy * width;
      for (let ix = dMinX; ix <= dMaxX; ix++) {
        const dx = ix - cx;
        const lx = dx * cosT + dy * sinT;
        const ly = (-dx * sinT + dy * cosT) * invScaleY;
        const dSq = lx * lx + ly * ly;
        if (dSq > discLimSq) continue;
        const dist = Math.sqrt(dSq);

        const rNorm = dist * invDisc;
        const alpha = clamp01(1 - (dist - (discRad - 0.9)) / 1.9);
        if (alpha <= 0.01) continue;

        const ang = Math.atan2(ly, lx);
        const wnx = (lx * invDisc) * cosT - (ly * invDisc * scaleY) * sinT;
        const wny = (lx * invDisc) * sinT + (ly * invDisc * scaleY) * cosT;
        const sunSide = clamp01(0.45 + (wnx * sunDirX + wny * sunDirY) * 0.55);

        const sp1 = Math.sin(rNorm * 22.0 + ang * 13.0 + flower.seed);
        const sp2 = Math.sin(rNorm * 28.0 - ang * 21.0 + flower.seed * 0.5);
        const floret = clamp01(0.5 + sp1 * sp2 * 0.55);

        const drP = (rNorm - 0.76) * (1 / 0.17);
        const pollenRing = Math.exp(-drP * drP);
        const rimDark = smoothstep(0.89, 1.0, rNorm);
        const coreGreen = Math.exp(-rNorm * rNorm * 7.5);

        let r = lerp(0.12, 0.29, sunSide * 0.75 + floret * 0.25);
        let g = lerp(0.075, 0.18, sunSide * 0.75 + floret * 0.25);
        let b = lerp(0.038, 0.068, sunSide * 0.75 + floret * 0.25);

        r = lerp(r, 0.17, coreGreen * 0.55);
        g = lerp(g, 0.18, coreGreen * 0.62);
        b = lerp(b, 0.065, coreGreen * 0.45);

        const pollenLit = pollenRing * (0.48 + 0.52 * sunSide) * (0.65 + 0.35 * floret);
        r = lerp(r, 0.82, pollenLit * 0.88);
        g = lerp(g, 0.54, pollenLit * 0.84);
        b = lerp(b, 0.10, pollenLit * 0.74);

        r = lerp(r, 0.08, rimDark * 0.60);
        g = lerp(g, 0.045, rimDark * 0.60);
        b = lerp(b, 0.025, rimDark * 0.60);

        const spirX = -Math.sin(ang) * 0.88 + Math.cos(ang) * 0.47;
        const spirY = Math.cos(ang) * 0.88 + Math.sin(ang) * 0.47;
        const fx = spirX * cosT - (spirY * scaleY) * sinT;
        const fy = spirX * sinT + (spirY * scaleY) * cosT;

        const imp = isHero ? clamp01(0.90 + pollenRing * 0.10) : clamp01(0.74 + pollenRing * 0.12);
        blendPixel(
          colorData, flowData, regionData, importanceData,
          rowOff + ix, clamp01(r), clamp01(g), clamp01(b), alpha,
          fx, fy, REGION_SEED_DISC, imp
        );
      }
    }

    // 4. Crisp organic Fibonacci pollen/seed accents on hero blooms
    if (isHero && discRad > 14) {
      const dotCount = Math.min(110, Math.floor(discRad * 2.2));
      for (let i = 0; i < dotCount; i++) {
        const f = (i + 0.5) / dotCount;
        const rr = Math.sqrt(f) * discRad * 0.90;
        const th = i * GOLDEN_ANGLE + flower.seed;
        const lx = Math.cos(th) * rr;
        const ly = Math.sin(th) * rr;
        const px = Math.round(cx + lx * cosT - (ly * scaleY) * sinT);
        const py = Math.round(cy + lx * sinT + (ly * scaleY) * cosT);
        if (px < 1 || px >= width - 1 || py < 1 || py >= height - 1) continue;

        const isPollen = f > 0.44 && f < 0.82;
        const dr = isPollen ? 0.90 : 0.28;
        const dg = isPollen ? 0.64 : 0.18;
        const db = isPollen ? 0.14 : 0.06;

        const spirX = -Math.sin(th);
        const spirY = Math.cos(th);
        const fx = spirX * cosT - (spirY * scaleY) * sinT;
        const fy = spirX * sinT + (spirY * scaleY) * cosT;

        for (let oy = -1; oy <= 1; oy++) {
          for (let ox = -1; ox <= 1; ox++) {
            const w = ox === 0 && oy === 0 ? 0.72 : 0.26;
            blendPixel(
              colorData, flowData, regionData, importanceData,
              (py + oy) * width + (px + ox), dr, dg, db, w,
              fx, fy, REGION_SEED_DISC, 0.98
            );
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Dense Rolling Midground Sunflower Drifts (~115 painterly field blooms)
  // ---------------------------------------------------------------------------
  const midBlooms = [];
  for (let i = 0; i < 115; i++) {
    const tDepth = Math.pow(rng.next(), 1.3);
    const nx = rng.range(0.01, 0.99);
    const xIdx = clamp(Math.round(nx * (width - 1)), 0, width - 1);
    const startY = fieldStartY[xIdx] + 0.012;
    const ny = lerp(startY, 0.81, tDepth);
    const rad = lerp(0.008, 0.032, Math.pow(tDepth, 1.25)) * rng.range(0.84, 1.18);
    midBlooms.push({
      x: nx,
      y: ny,
      radius: rad,
      tilt: rng.range(-0.48, 0.48),
      scaleY: rng.range(0.50, 0.78),
      layer: 0,
      petalCount: rng.int(10, 14),
      seed: seed + 1000 + i * 37,
    });
  }
  midBlooms.sort((a, b) => a.y - b.y);

  for (const mb of midBlooms) {
    drawSunflower(mb, false);
  }

  // ---------------------------------------------------------------------------
  // 6. Curated Mid-Foreground & Foreground Hero Sunflowers
  //    Clear commanding size hierarchy, rich 3D tilt/foreshortening variety,
  //    wide sweeping golden center-left valley vista!
  // ---------------------------------------------------------------------------
  const midForegroundSpecs = [
    { x: 0.08, y: 0.59, radius: 0.046, tilt: 0.34, scaleY: 0.68, layer: 1, petalCount: 16 },
    { x: 0.21, y: 0.66, radius: 0.052, tilt: 0.22, scaleY: 0.72, layer: 1, petalCount: 16 },
    { x: 0.31, y: 0.74, radius: 0.044, tilt: 0.14, scaleY: 0.66, layer: 1, petalCount: 15 },
    { x: 0.44, y: 0.88, radius: 0.068, tilt: -0.16, scaleY: 0.66, layer: 1, petalCount: 18 }, // low valley accent
    { x: 0.48, y: 0.72, radius: 0.046, tilt: -0.26, scaleY: 0.70, layer: 1, petalCount: 15 },
    { x: 0.55, y: 0.61, radius: 0.048, tilt: -0.32, scaleY: 0.68, layer: 1, petalCount: 16 },
    { x: 0.66, y: 0.55, radius: 0.054, tilt: -0.36, scaleY: 0.66, layer: 1, petalCount: 17 },
    { x: 0.83, y: 0.64, radius: 0.054, tilt: -0.22, scaleY: 0.72, layer: 1, petalCount: 17 },
    { x: 0.53, y: 0.83, radius: 0.060, tilt: -0.24, scaleY: 0.74, layer: 1, petalCount: 18 },
    { x: 0.19, y: 0.87, radius: 0.056, tilt: 0.26, scaleY: 0.72, layer: 1, petalCount: 17 },
    { x: 0.76, y: 0.92, radius: 0.060, tilt: 0.14, scaleY: 0.70, layer: 1, petalCount: 18 },
  ];

  // 9 Sculptural Foreground Hero Sunflowers (layer: 2)
  // 3 Commanding Monarchs (0.128..0.140) + 6 expressive 3D-foreshortened companions (scaleY 0.58..0.76)
  const heroSpecs = [
    // Far-left 3/4 profile framing bloom
    { x: 0.03, y: 0.60, radius: 0.088, tilt: 0.46, scaleY: 0.62, layer: 2, petalCount: 20 },
    // Tall Upper-Right 3/4 Companion leaning gracefully left into the dark storm clouds
    { x: 0.91, y: 0.43, radius: 0.100, tilt: -0.46, scaleY: 0.64, layer: 2, petalCount: 22 },
    // Mid-right angled bridge bloom facing the sunbreak
    { x: 0.56, y: 0.68, radius: 0.078, tilt: -0.36, scaleY: 0.68, layer: 2, petalCount: 20 },
    // Far-right steep-profile edge bloom
    { x: 0.97, y: 0.68, radius: 0.088, tilt: -0.52, scaleY: 0.58, layer: 2, petalCount: 20 },
    // COMMANDING MONARCH #1: Towering Right Hero soaring boldly into the brooding Prussian-indigo storm sky!
    { x: 0.77, y: 0.53, radius: 0.140, tilt: -0.24, scaleY: 0.88, layer: 2, petalCount: 24 },
    // COMMANDING MONARCH #2: Lush Lower-Left Hero turned warmly up-right toward the sunbreak
    { x: 0.15, y: 0.75, radius: 0.128, tilt: 0.28, scaleY: 0.84, layer: 2, petalCount: 23 },
    // COMMANDING MONARCH #3: Sculptural Foreground Right-Center Queen tilted toward the light
    { x: 0.65, y: 0.79, radius: 0.138, tilt: -0.30, scaleY: 0.78, layer: 2, petalCount: 24 },
    // Lower-Right Angled Companion
    { x: 0.86, y: 0.83, radius: 0.106, tilt: 0.28, scaleY: 0.70, layer: 2, petalCount: 22 },
    // Lower-Left Front Anchor (leaves center-left golden valley x=0.30..0.52 gloriously open!)
    { x: 0.28, y: 0.89, radius: 0.104, tilt: 0.16, scaleY: 0.74, layer: 2, petalCount: 22 },
  ];

  const flowers = [];
  const allCurated = [...midForegroundSpecs, ...heroSpecs];

  for (let i = 0; i < allCurated.length; i++) {
    const spec = allCurated[i];
    const jitter = spec.layer === 2 ? 0.006 : 0.010;
    flowers.push({
      x: clamp(spec.x + rng.range(-jitter, jitter), 0.02, 0.98),
      y: clamp(spec.y + rng.range(-jitter * 0.8, jitter * 0.8), 0.40, 0.95),
      radius: spec.radius * rng.range(0.96, 1.04),
      tilt: spec.tilt + rng.range(-0.04, 0.04),
      scaleY: clamp(spec.scaleY + rng.range(-0.025, 0.025), 0.54, 0.94),
      layer: spec.layer,
      petalCount: spec.petalCount,
      seed: seed + 5000 + i * 131,
    });
  }

  flowers.sort((a, b) => (a.layer - b.layer) || (a.y - b.y));

  function drawFlowerStemAndLeaves(f, isHero) {
    const fRng = createPRNG(f.seed + 77);
    const fx = f.x * width;
    const fy = f.y * height;
    const radPx = f.radius * height;

    // Curvier, graceful organic stems leaning naturally away from/into the breeze (no stiff vertical fence!)
    const swaySign = f.x > 0.52 ? 1 : -1;
    const baseOffsetX = swaySign * fRng.range(28, 72) + fRng.range(-18, 18);
    const stemEndX = fx + baseOffsetX;
    const stemEndY = height + 26;
    const ctrlX = lerp(fx, stemEndX, 0.42) - swaySign * fRng.range(18, 42);
    const ctrlY = lerp(fy, stemEndY, 0.46);
    const stemR = Math.max(2.4, radPx * (isHero ? 0.125 : 0.11));

    drawStem(
      fx, fy + radPx * 0.20,
      ctrlX, ctrlY,
      stemEndX, stemEndY,
      stemR * 0.82, stemR * 1.32,
      isHero ? 0.28 : 0.05,
      isHero ? 0.14 : 0.38
    );

    const leafCount = isHero ? 3 : 2;
    for (let l = 0; l < leafCount; l++) {
      const tStem = lerp(0.24, 0.80, (l + 0.5) / leafCount) + fRng.range(-0.05, 0.05);
      const mt = 1 - tStem;
      const lx = mt * mt * fx + 2 * mt * tStem * ctrlX + tStem * tStem * stemEndX;
      const ly = mt * mt * (fy + radPx * 0.20) + 2 * mt * tStem * ctrlY + tStem * tStem * stemEndY;
      if (ly > height + 10) continue;

      // Sweeping diagonal broad heart-shaped leaf planes (creating distinct dark shadow troughs & sunlit planes!)
      const side = (l % 2 === 0 ? 1 : -1) * (f.x > 0.52 ? -1 : 1);
      const baseAngle = side > 0 ? fRng.range(0.10, 0.72) : Math.PI - fRng.range(0.10, 0.72);
      const leafLen = radPx * fRng.range(isHero ? 1.10 : 0.88, isHero ? 1.62 : 1.24);
      const leafWid = leafLen * fRng.range(0.40, 0.52);
      const curve = side * fRng.range(0.20, 0.38);
      // Higher leaves catch rich warm sunlight; lower leaves nestle into deep Prussian-green troughs!
      const litFactor = clamp01((isHero ? 0.72 : 0.45) - tStem * 0.42 + (side < 0 ? 0.16 : -0.10));

      drawLeaf(lx, ly, baseAngle, leafLen, leafWid, curve, litFactor, f.seed + l * 19);
    }
  }

  for (const f of flowers) {
    if (f.layer < 2) {
      drawFlowerStemAndLeaves(f, false);
      drawSunflower(f, false);
    }
  }

  // Hero stems & sculptural leaves first
  for (const f of flowers) {
    if (f.layer >= 2) {
      drawFlowerStemAndLeaves(f, true);
    }
  }

  // Low sweeping broad sunlit & shadowed heart-shaped leaves along the bottom corners framing the dark troughs
  const foregroundLeafPlanes = [
    { x: 0.01, y: 0.96, ang: -0.22, len: 138, wid: 58, curve: 0.30, lit: 0.56 },
    { x: 0.12, y: 1.03, ang: -0.72, len: 102, wid: 44, curve: 0.26, lit: 0.24 },
    { x: 0.56, y: 1.02, ang: -1.18, len: 108, wid: 46, curve: -0.26, lit: 0.64 },
    { x: 0.74, y: 1.03, ang: -2.05, len: 112, wid: 48, curve: 0.24, lit: 0.28 },
    { x: 0.99, y: 0.95, ang: Math.PI + 0.25, len: 140, wid: 58, curve: -0.28, lit: 0.52 },
  ];
  for (let i = 0; i < foregroundLeafPlanes.length; i++) {
    const fl = foregroundLeafPlanes[i];
    drawLeaf(fl.x * width, fl.y * height, fl.ang, fl.len, fl.wid, fl.curve, fl.lit, seed + 9000 + i * 29);
  }

  // Draw all commanding hero blooms proudly in front of foliage!
  for (const f of flowers) {
    if (f.layer >= 2) {
      drawSunflower(f, true);
    }
  }

  return {
    width,
    height,
    colorData,
    flowData,
    regionData,
    importanceData,
    sunPos,
    flowers,
  };
}

/**
 * Samples the reference scene at normalized coordinates (nx, ny) in [0..1].
 * Uses region-aware bilinear filtering so smooth gradients interpolate cleanly
 * while sharp petal/sky/disc boundaries never bleed muddy colors.
 */
export function sampleScene(scene, nx, ny) {
  const { width, height, colorData, flowData, regionData, importanceData } = scene;
  const cx = Number.isFinite(nx) ? clamp01(nx) : 0.5;
  const cy = Number.isFinite(ny) ? clamp01(ny) : 0.5;

  const px = cx * (width - 1);
  const py = cy * (height - 1);
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const x1 = x0 < width - 1 ? x0 + 1 : x0;
  const y1 = y0 < height - 1 ? y0 + 1 : y0;
  const tx = px - x0;
  const ty = py - y0;

  const nxIdx = Math.round(px);
  const nyIdx = Math.round(py);
  const nearestIdx = nyIdx * width + nxIdx;
  const region = regionData[nearestIdx];

  const i00 = y0 * width + x0;
  const i10 = y0 * width + x1;
  const i01 = y1 * width + x0;
  const i11 = y1 * width + x1;

  if (
    regionData[i00] === region &&
    regionData[i10] === region &&
    regionData[i01] === region &&
    regionData[i11] === region
  ) {
    const w00 = (1 - tx) * (1 - ty);
    const w10 = tx * (1 - ty);
    const w01 = (1 - tx) * ty;
    const w11 = tx * ty;

    const c00 = i00 << 2;
    const c10 = i10 << 2;
    const c01 = i01 << 2;
    const c11 = i11 << 2;

    const r = (colorData[c00] * w00 + colorData[c10] * w10 + colorData[c01] * w01 + colorData[c11] * w11) * (1 / 255);
    const g = (colorData[c00 + 1] * w00 + colorData[c10 + 1] * w10 + colorData[c01 + 1] * w01 + colorData[c11 + 1] * w11) * (1 / 255);
    const b = (colorData[c00 + 2] * w00 + colorData[c10 + 2] * w10 + colorData[c01 + 2] * w01 + colorData[c11 + 2] * w11) * (1 / 255);

    const f00 = i00 << 1;
    const f10 = i10 << 1;
    const f01 = i01 << 1;
    const f11 = i11 << 1;

    let fx = flowData[f00] * w00 + flowData[f10] * w10 + flowData[f01] * w01 + flowData[f11] * w11;
    let fy = flowData[f00 + 1] * w00 + flowData[f10 + 1] * w10 + flowData[f01 + 1] * w01 + flowData[f11 + 1] * w11;
    const len = Math.sqrt(fx * fx + fy * fy);
    if (len > 1e-6) {
      const inv = 1 / len;
      fx *= inv;
      fy *= inv;
    } else {
      fx = flowData[nearestIdx << 1];
      fy = flowData[(nearestIdx << 1) + 1];
    }

    const importance =
      importanceData[i00] * w00 +
      importanceData[i10] * w10 +
      importanceData[i01] * w01 +
      importanceData[i11] * w11;

    return { r, g, b, fx, fy, region, importance };
  }

  const cIdx = nearestIdx << 2;
  const fIdx = nearestIdx << 1;
  return {
    r: colorData[cIdx] * (1 / 255),
    g: colorData[cIdx + 1] * (1 / 255),
    b: colorData[cIdx + 2] * (1 / 255),
    fx: flowData[fIdx],
    fy: flowData[fIdx + 1],
    region,
    importance: importanceData[nearestIdx],
  };
}
