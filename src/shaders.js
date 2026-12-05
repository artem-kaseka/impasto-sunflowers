// WebGL2 GLSL 300 es shaders for Impasto Sunflower Field
// Architecture:
//   1. Fullscreen quad vertex shader (gl_VertexID oversized triangle)
//   2. Primed Belgian linen canvas base shader (MRT: color + impasto height/gloss)
//   3. Exact FBO blit/copy shader (MRT: bakedFBO -> workFBO)
//   4. Hog-bristle impasto brush stroke vertex & fragment shaders (MRT: color + sculpted height)
//   5. Physically inspired relief lighting, micro-shadows & dramatic raking-light sweep shader

export const FULLSCREEN_VERT = `#version 300 es
precision highp float;

out vec2 vUV;

void main() {
  // Oversized triangle covering clip space (-1..1) with vUV in (0..1)
  float x = float((gl_VertexID & 1) << 2) - 1.0;
  float y = float((gl_VertexID & 2) << 1) - 1.0;
  vUV = vec2(x, y) * 0.5 + 0.5;
  gl_Position = vec4(x, y, 0.0, 1.0);
}
`;

export const CANVAS_BASE_FRAG = `#version 300 es
precision highp float;

in vec2 vUV;

uniform vec2 uResolution;
uniform float uHeightScale; // 1.0 for RGBA16F, 0.2 for RGBA8 fallback

layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outHeight;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    v += a * valueNoise(p);
    p = rot * p * 2.03 + vec2(17.1, 31.7);
    a *= 0.5;
  }
  return v;
}

void main() {
  float aspect = uResolution.x / max(1.0, uResolution.y);
  vec2 p = vec2(vUV.x * aspect, vUV.y);

  // Authentic medium-coarse Belgian linen warp & weft threads (~210 threads across height)
  vec2 threadCoord = p * vec2(215.0, 205.0);
  // Subtle organic linen tension drift
  float driftX = (valueNoise(p * 14.0) - 0.5) * 0.45;
  float driftY = (valueNoise(p * 14.0 + vec2(9.2, 4.7)) - 0.5) * 0.45;
  threadCoord += vec2(driftX, driftY);

  vec2 cell = floor(threadCoord);
  vec2 f = fract(threadCoord);

  // Thread slub variation (natural linen thickness irregularities)
  float warpSlub = 0.80 + 0.35 * valueNoise(vec2(cell.x * 0.85, p.y * 28.0));
  float weftSlub = 0.80 + 0.35 * valueNoise(vec2(p.x * 28.0, cell.y * 0.85));

  // Cross-section profiles of warp (vertical) and weft (horizontal) threads
  float warpProfile = sin(f.x * 3.14159265) * warpSlub;
  float weftProfile = sin(f.y * 3.14159265) * weftSlub;

  // Alternating over-under plain weave checkerboard
  float checker = mod(cell.x + cell.y, 2.0);
  float overWarp = warpProfile * (0.68 + 0.32 * checker);
  float overWeft = weftProfile * (0.68 + 0.32 * (1.0 - checker));
  float weave = max(overWarp, overWeft);
  float microPore = warpProfile * weftProfile;

  // Fine gesso priming tooth
  float gessoTooth = valueNoise(p * 340.0) * 0.14 + valueNoise(p * 120.0) * 0.10;

  // Warm raw-linen & ochre-umber imprimatura wash (museum ground)
  float washMacro = fbm(p * 3.2 + vec2(1.7, 4.3));
  float washBrush = fbm(vec2(p.x * 5.5, p.y * 16.0) + vec2(3.1, 0.9));

  vec3 linenBase = vec3(0.76, 0.67, 0.53);     // warm primed raw linen
  vec3 ochreWash = vec3(0.67, 0.55, 0.39);     // warm raw sienna imprimatura
  vec3 umberWash = vec3(0.49, 0.40, 0.30);     // subtle warm umber shadow ground

  vec3 col = mix(linenBase, ochreWash, 0.35 + 0.40 * washMacro);
  col = mix(col, umberWash, 0.18 * (1.0 - washBrush));

  // Subtle darkening in weave crevices & gentle brightening on thread crowns
  col *= (0.90 + 0.15 * weave + 0.04 * gessoTooth);

  // Gentle warm edge patina around stretcher bars
  vec2 edgeD = abs(vUV - 0.5) * 2.0;
  float edgeVignette = smoothstep(0.72, 1.05, max(edgeD.x, edgeD.y));
  col *= (1.0 - 0.12 * edgeVignette);

  // Base canvas relief height (subtle compared to thick impasto paint)
  float baseHeight = 0.055 + 0.075 * weave + 0.018 * gessoTooth + 0.012 * microPore;

  outColor = vec4(col, 1.0);
  // R = height, G = matte canvas gloss, B = micro weave tooth, A = 0.0 (unpainted linen)
  outHeight = vec4(baseHeight * uHeightScale, 0.07, clamp(weave * 0.65, 0.0, 1.0), 0.0);
}
`;

export const COPY_FRAG = `#version 300 es
precision highp float;

uniform sampler2D uColorTex;
uniform sampler2D uHeightTex;

layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outHeight;

void main() {
  ivec2 coord = ivec2(gl_FragCoord.xy);
  outColor = texelFetch(uColorTex, coord, 0);
  outHeight = texelFetch(uHeightTex, coord, 0);
}
`;

export const STROKE_VERT = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPos;      // NDC (-1..1)
layout(location = 1) in vec2 aUV;       // u (0..1 along stroke), v (-1..1 across width)
layout(location = 2) in vec4 aColor;    // primary RGB + opacity
layout(location = 3) in vec4 aColor2;   // secondary RGB + colorVar
layout(location = 4) in vec4 aTiming;   // tStart, tEnd, strokeSeed, pressure
layout(location = 5) in vec4 aImpasto;  // thickness, bristleFreq, bristleDepth, gloss
layout(location = 6) in vec2 aTangent;  // unit screen-space tangent (tx, ty)

uniform float uTime;
uniform float uUseAnim; // 0.0 = baked full stroke, 1.0 = live growing stroke

out vec2 vUV;
out vec4 vColor;
out vec4 vColor2;
out vec4 vTiming;
out vec4 vImpasto;
out vec2 vTangent;
out float vProg;

void main() {
  float tStart = aTiming.x;
  float tEnd = aTiming.y;

  float prog = 1.0;
  if (uUseAnim > 0.5) {
    float raw = clamp((uTime - tStart) / max(0.0001, tEnd - tStart), 0.0, 1.0);
    // Natural physical wrist flick: brisk stroke entry, slight smooth deceleration at lift-off
    prog = mix(raw, raw * (2.0 - raw), 0.35);
    if (uTime <= tStart) {
      // Clip stroke completely before it begins
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vUV = aUV;
      vColor = aColor;
      vColor2 = aColor2;
      vTiming = aTiming;
      vImpasto = aImpasto;
      vTangent = aTangent;
      vProg = 0.0;
      return;
    }
  }

  vUV = aUV;
  vColor = aColor;
  vColor2 = aColor2;
  vTiming = aTiming;
  vImpasto = aImpasto;
  vTangent = aTangent;
  vProg = prog;

  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

export const STROKE_FRAG = `#version 300 es
precision highp float;

in vec2 vUV;
in vec4 vColor;
in vec4 vColor2;
in vec4 vTiming;
in vec4 vImpasto;
in vec2 vTangent;
in float vProg;

uniform float uHeightScale; // 1.0 for RGBA16F, 0.2 for RGBA8 fallback

layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outHeight;

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.53);
  return fract(p.x * p.y);
}

float noise1D(float x) {
  float i = floor(x);
  float f = fract(x);
  float u = f * f * (3.0 - 2.0 * f);
  return mix(hash11(i), hash11(i + 1.0), u);
}

float noise2D(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

void main() {
  float u = vUV.x;
  float v = vUV.y;
  float av = abs(v);

  float seed = vTiming.z;
  float pressure = clamp(vTiming.w, 0.05, 1.0);

  float thickness = clamp(vImpasto.x, 0.05, 1.0);
  float bristleFreq = clamp(vImpasto.y, 3.0, 32.0);
  float bristleDepth = clamp(vImpasto.z, 0.15, 1.0);
  float gloss = clamp(vImpasto.w, 0.10, 1.0);

  // Subtle organic bristle splay/drift along stroke length
  float splay = (noise2D(vec2(u * 3.5 + seed * 17.3, v * 2.2 + seed * 9.1)) - 0.5) * 0.10;
  float vDrifted = v + splay * (0.35 + 0.65 * u);

  // Multi-harmonic hog-bristle structure across brush width
  float phase0 = seed * 61.7;
  float bCoord = vDrifted * bristleFreq + phase0;

  float bCoarse = noise1D(bCoord * 0.52 + u * 0.35);
  float bPrimary = noise1D(bCoord * 1.05 + u * 0.55);
  float bFine = noise1D(bCoord * 2.25 + u * 0.80 + 13.7);
  // Subtle sinusoidal groove coherence for crisp raised ridges
  float bSine = 0.5 + 0.5 * sin(bCoord * 3.14159265 + (bCoarse - 0.5) * 2.4);

  // Combined bristle ridge height (0 = deep bristle furrow, 1 = sharp paint crest)
  float bristleRidge = bPrimary * 0.42 + bCoarse * 0.24 + bFine * 0.16 + bSine * 0.18;
  // Sharpen ridge peaks slightly so impasto grooves catch dramatic raking light
  bristleRidge = clamp(mix(bristleRidge, smoothstep(0.18, 0.88, bristleRidge), 0.45), 0.0, 1.0);

  // Per-bristle longitudinal paint depletion (dry-brush streaking along tail)
  float streakNoise = noise2D(vec2(u * 7.0 + seed * 11.1, vDrifted * bristleFreq * 0.65 + phase0));
  float bristleTipJitter = (bPrimary - 0.5) * 0.8 + (bCoarse - 0.5) * 0.4;

  // Animated leading wet brush tip (when stroke is actively painting onto canvas)
  float tipMask = 1.0;
  float wetTipBead = 0.0;
  if (vProg < 0.999) {
    float tipPos = vProg * 1.04 - bristleTipJitter * 0.045;
    tipMask = 1.0 - smoothstep(tipPos - 0.060, tipPos + 0.008, u);
    if (tipMask <= 0.004) discard;
    // Wet paint wave pushed immediately ahead of/under the moving bristle tips
    float dTip = (tipPos - 0.024 - u) / 0.036;
    wetTipBead = exp(-dTip * dTip) * smoothstep(0.0, 0.08, vProg);
  }

  // Organic filbert-brush entry & dry-bristle feathered exit
  float entryOffset = bristleTipJitter * 0.038;
  float entryRound = 0.036 * av * av;
  float entryMask = smoothstep(0.0 + entryOffset + entryRound, 0.115 + entryOffset + entryRound, u);

  // Thick impasto & palette-knife strokes stay bolder longer before tapering
  float tailStart = mix(0.66, 0.84, thickness) + bristleTipJitter * 0.11 - 0.035 * av * av;
  float tailMask = 1.0 - smoothstep(tailStart, 1.0, u);
  // Dry-brush bristle splits near the tail and under lighter pressure
  float dryThresh = (1.0 - pressure) * 0.38 + smoothstep(0.62, 0.98, u) * 0.42 * bristleDepth;
  float dryBreakup = smoothstep(dryThresh - 0.18, dryThresh + 0.24, bristleRidge * 0.72 + streakNoise * 0.40);

  // Organic lateral brush edge (slightly ragged hog-bristle edge, never razor-straight)
  float edgeJitter = (noise2D(vec2(u * 8.5 + seed * 23.0, sign(v) * 4.1 + seed * 7.0)) - 0.5) * 0.16;
  float lateralLimit = 0.96 - edgeJitter * (0.5 + 0.5 * bristleDepth);
  float edgeMask = 1.0 - smoothstep(lateralLimit - 0.18, lateralLimit + 0.03, av);

  // Overall paint coverage mask
  float mask = entryMask * tailMask * edgeMask * tipMask * mix(1.0, dryBreakup, 0.65);
  // Also carve deep bristle troughs slightly so underlying paint/linen peeks through subtly
  float troughCut = mix(1.0, smoothstep(0.04, 0.34, bristleRidge), bristleDepth * (0.45 - 0.25 * thickness));
  mask *= troughCut;

  if (mask <= 0.008) discard;

  // Multi-loaded oil brush pigment mixing (primary + secondary pigment streaked along bristles!)
  float colorVar = clamp(vColor2.a, 0.0, 1.0);
  // Coherent streaks of secondary color carried on subsets of bristles
  float strandMix = smoothstep(0.28, 0.78, bCoarse * 0.55 + bPrimary * 0.35 + (v * 0.22 + 0.11));
  // Gentle longitudinal blending as pigments mix along the stroke
  strandMix = mix(strandMix, 0.5, u * 0.22);
  vec3 pigment = mix(vColor.rgb, vColor2.rgb, strandMix * colorVar);

  // Subtle hand-mixed micro tonal shift on raised crests vs troughs (real oil pigment sheen/depth)
  float crestShade = (bristleRidge - 0.5) * 0.075 * bristleDepth;
  pigment = clamp(pigment + vec3(crestShade * 1.05, crestShade * 0.98, crestShade * 0.85), 0.0, 1.0);

  // Slight rich loading at stroke entry/middle, subtle warm-translucent thinness at tail
  float opacity = clamp(vColor.a * mask * (0.86 + 0.18 * pressure), 0.0, 1.0);

  // === PHYSICAL IMPASTO HEIGHT PROFILE ===
  // 1. Rounded crown across the brush belly
  float centerCrown = pow(max(0.0, 1.0 - av * av), 0.42);

  // 2. Signature squeezed-out lateral paint bead along both flanks of thick impasto strokes
  float beadPos = 0.78;
  float beadD = (av - beadPos) / 0.15;
  float edgeBead = exp(-beadD * beadD) * smoothstep(0.06, 0.20, u) * smoothstep(1.0, 0.72, u);
  float beadThickness = smoothstep(0.24, 0.92, thickness);

  // 3. Terminal lift-off paint ridge where loaded brush lifts off the canvas
  float liftD = (u - 0.86) / 0.105;
  float liftBead = exp(-liftD * liftD) * (1.0 - 0.35 * av) * smoothstep(0.38, 0.95, thickness);

  // 4. Deep physical hog-bristle grooves and raised crests
  float ridgeProfile = (bristleRidge - 0.32) * bristleDepth;

  // 5. Progressive fat-over-lean elevation (later sculptural & accent layers sit prouder!)
  float layerElevation = smoothstep(0.0, 23.0, vTiming.x) * 0.48 * thickness;

  // Combine into physical impasto height (units: ~0.15 for thin wash up to ~3.8+ for hero impasto crests!)
  float bodyHeight = 0.15 + thickness * 2.28;
  float profile = 0.48 * centerCrown
                + 0.54 * edgeBead * (0.20 + 0.80 * beadThickness)
                + 0.34 * liftBead
                + 0.64 * ridgeProfile * (0.45 + 0.55 * beadThickness)
                + 0.28 * wetTipBead;

  float strokeHeight = max(0.06, bodyHeight * (0.48 + 0.52 * pressure) * max(0.18, profile) + layerElevation);

  // Wet linseed-oil gloss pools gently on smooth raised bristle crests & edge beads
  float strokeGloss = clamp(
    gloss * (0.72 + 0.38 * bristleRidge + 0.24 * edgeBead + 0.18 * wetTipBead),
    0.06,
    1.0
  );

  // High-frequency micro-ridge signal for specular micro-glints & fine relief
  float microRidge = clamp(
    (bristleRidge * 0.78 + edgeBead * 0.35 + liftBead * 0.25) * (0.35 + 0.65 * thickness),
    0.0,
    1.0
  );

  // Height-buffer blend alpha: thick opaque strokes decisively sculpt & impress over wet paint below,
  // while thin washes let underlying linen weave & earlier texture gently show through!
  float heightAlpha = clamp(mask * (0.36 + 0.58 * thickness) * (0.55 + 0.45 * vColor.a), 0.0, 0.96);

  outColor = vec4(pigment, opacity);
  outHeight = vec4(strokeHeight * uHeightScale, strokeGloss, microRidge, heightAlpha);
}
`;

export const LIGHTING_FRAG = `#version 300 es
precision highp float;

in vec2 vUV;

uniform sampler2D uColorTex;
uniform sampler2D uHeightTex;
uniform vec2 uResolution;
uniform float uTime;
uniform float uHeightUnpack; // 1.0 for RGBA16F, 5.0 for RGBA8 fallback
uniform vec3 uCustomLight;   // (azimuthRad, elevationRad, enabled 0/1)

out vec4 fragColor;

const float PI = 3.14159265359;

// Interleaved gradient noise (eliminates raymarch shadow banding cleanly & deterministically)
float ign(vec2 p) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(p, magic.xy)));
}

float sampleH(vec2 uv) {
  return texture(uHeightTex, clamp(uv, vec2(0.0005), vec2(0.9995))).r * uHeightUnpack;
}

float smootherstep(float e0, float e1, float x) {
  float t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

// Compute choreographed museum/raking light direction (in right=+x, up=+y, out=+z space)
void getLightingParams(
  float t,
  out vec3 lightDir,
  out float elevation,
  out float sweepIntensity,
  out vec2 spotCenter
) {
  float az;
  float el;
  sweepIntensity = 0.0;

  if (uCustomLight.z > 0.5) {
    az = uCustomLight.x;
    el = uCustomLight.y;
    sweepIntensity = clamp(1.0 - (el - 0.24) / 0.55, 0.0, 1.0);
  } else {
    // Phase A (0.0 .. 20.5s): Rich museum/studio side-top key light from upper-left
    // aligning naturally with the golden storm sunbreak (x=0.30, y=0.22)
    float buildT = clamp(t / 20.5, 0.0, 1.0);
    float azBase = mix(2.26, 2.38, buildT); // ~130 deg -> 136 deg (upper-left)
    float elBase = mix(0.84, 0.72, buildT); // ~48 deg -> 41 deg

    // Phase B (20.5 .. 30.0s): THE SIGNATURE DRAMATIC 9.5s RAKING LIGHT SWEEP!
    float sRaw = clamp((t - 20.5) / 9.5, 0.0, 1.0);
    float s = mix(sRaw * sRaw * (3.0 - 2.0 * sRaw), smootherstep(0.0, 1.0, sRaw), 0.5);

    // Azimuth sweeps smoothly in a grand ~225-degree arc:
    // upper-left (136 deg) -> lower-left (210 deg) -> front-bottom (270 deg) -> lower-right (330 deg) -> golden upper-right (385 deg = 25 deg)
    az = azBase + s * 3.92;

    // Elevation drops dramatically down to grazing ~14.5 deg mid-sweep, then settles at dramatic ~20.5 deg raking light
    float dipBell = sin(s * PI);
    float settleEl = mix(elBase, 0.36, smootherstep(0.0, 0.75, s)); // 0.36 rad ~ 20.6 deg
    el = settleEl - 0.145 * pow(max(0.0, dipBell), 0.85);
    el = max(0.245, el); // floor at ~14 deg grazing raking angle

    sweepIntensity = smootherstep(0.0, 0.24, sRaw);
  }

  elevation = el;
  float cosEl = cos(el);
  lightDir = normalize(vec3(cos(az) * cosEl, sin(az) * cosEl, sin(el)));

  // Sweeping gallery beam center glides physically across the painting during the 20.5..30.0s raking sweep
  if (uCustomLight.z > 0.5) {
    spotCenter = vec2(0.5, 0.5) + vec2(cos(az), sin(az)) * 0.30;
  } else {
    float sRaw = clamp((t - 20.5) / 9.5, 0.0, 1.0);
    float sBeam = smootherstep(0.0, 1.0, sRaw);
    // Glides from upper-left sunbreak (0.24, 0.72) -> center foreground blooms (0.52, 0.34) -> right hero cluster & sky (0.78, 0.54)
    vec2 p0 = vec2(0.24, 0.72);
    vec2 p1 = vec2(0.52, 0.30);
    vec2 p2 = vec2(0.78, 0.54);
    vec2 q0 = mix(p0, p1, sBeam);
    vec2 q1 = mix(p1, p2, sBeam);
    spotCenter = mix(q0, q1, sBeam);
  }
}

// Gentle ACES filmic gallery tone mapper (preserves rich golden yellows & deep blues without harsh clipping)
vec3 galleryToneMap(vec3 c) {
  vec3 a = c * (2.51 * c + 0.03);
  vec3 b = c * (2.43 * c + 0.59) + 0.14;
  return clamp(a / b, 0.0, 1.0);
}

void main() {
  vec2 texel = 1.0 / uResolution;
  vec4 colSample = texture(uColorTex, vUV);
  vec4 hSample = texture(uHeightTex, vUV);

  float hCenter = hSample.r * uHeightUnpack;
  float gloss = clamp(hSample.g, 0.05, 1.0);
  float microRidge = clamp(hSample.b, 0.0, 1.0);
  float paintCoverage = clamp(hSample.a, 0.0, 1.0);

  // === 1. MULTI-SCALE 3D SURFACE NORMAL FROM IMPASTO HEIGHTFIELD ===
  // Fine 1.0px Sobel gradient (sharp hog-bristle grooves & linen weave)
  float hTL = sampleH(vUV + vec2(-texel.x,  texel.y));
  float hT  = sampleH(vUV + vec2(     0.0,  texel.y));
  float hTR = sampleH(vUV + vec2( texel.x,  texel.y));
  float hL  = sampleH(vUV + vec2(-texel.x,      0.0));
  float hR  = sampleH(vUV + vec2( texel.x,      0.0));
  float hBL = sampleH(vUV + vec2(-texel.x, -texel.y));
  float hB  = sampleH(vUV + vec2(     0.0, -texel.y));
  float hBR = sampleH(vUV + vec2( texel.x, -texel.y));

  float gxFine = (hTR + 2.0 * hR + hBR) - (hTL + 2.0 * hL + hBL);
  float gyFine = (hTL + 2.0 * hT + hTR) - (hBL + 2.0 * hB + hBR);

  // Medium 2.6px gradient (sculptural edge beads & petal curvature)
  vec2 tMed = texel * 2.6;
  float gxMed = sampleH(vUV + vec2(tMed.x, 0.0)) - sampleH(vUV - vec2(tMed.x, 0.0));
  float gyMed = sampleH(vUV + vec2(0.0, tMed.y)) - sampleH(vUV - vec2(0.0, tMed.y));

  // Broad 5.5px gradient (large impasto mounds & flower crown relief)
  vec2 tWide = texel * 5.5;
  float gxWide = sampleH(vUV + vec2(tWide.x, 0.0)) - sampleH(vUV - vec2(tWide.x, 0.0));
  float gyWide = sampleH(vUV + vec2(0.0, tWide.y)) - sampleH(vUV - vec2(0.0, tWide.y));

  // Resolution-normalized & height-aware relief scale:
  // thin sky washes stay buttery & painterly, while thick foreground impasto pops with crisp 3D relief
  float resScale = uResolution.y / 1080.0;
  float impastoFactor = smoothstep(0.22, 1.35, hCenter);
  float reliefStrength = mix(0.68, 1.08, impastoFactor) * mix(0.84, 1.0, min(1.0, resScale));

  float dHdx = (gxFine * 0.19 + gxMed * 0.44 + gxWide * 0.17) * reliefStrength;
  float dHdy = (gyFine * 0.19 + gyMed * 0.44 + gyWide * 0.17) * reliefStrength;

  // Extra subtle woven-linen crispness where paint is thin
  float linenBoost = 1.0 + (1.0 - paintCoverage) * 0.45;
  vec3 N = normalize(vec3(-dHdx * linenBoost, -dHdy * linenBoost, 1.0));

  // === 2. CAVITY AMBIENT OCCLUSION & CREST CATCHLIGHT ===
  float avgNear = 0.25 * (hT + hB + hL + hR);
  float avgMed = 0.25 * (
    sampleH(vUV + vec2( tMed.x,  tMed.y)) +
    sampleH(vUV + vec2(-tMed.x,  tMed.y)) +
    sampleH(vUV + vec2( tMed.x, -tMed.y)) +
    sampleH(vUV + vec2(-tMed.x, -tMed.y))
  );
  float avgWide = 0.25 * (
    sampleH(vUV + vec2( tWide.x,  0.0)) +
    sampleH(vUV + vec2(-tWide.x,  0.0)) +
    sampleH(vUV + vec2( 0.0,  tWide.y)) +
    sampleH(vUV + vec2( 0.0, -tWide.y))
  );
  float localAvg = avgNear * 0.35 + avgMed * 0.40 + avgWide * 0.25;
  float cavity = hCenter - localAvg;

  // Deep bristle troughs darken subtly; proud ridges stay luminous
  float ao = clamp(1.0 + cavity * 0.52, 0.58, 1.12);
  float crestFactor = clamp(cavity * 1.4, 0.0, 1.0);

  // === 3. CHOREOGRAPHED RAKING LIGHT PARAMETERS ===
  vec3 L;
  float elevation;
  float sweepIntensity;
  vec2 spotCenter;
  getLightingParams(uTime, L, elevation, sweepIntensity, spotCenter);

  // === 4. DIRECTIONAL HEIGHTFIELD MICRO-SHADOWS (12-TAP RAYMARCH) ===
  // March toward the light in screen space checking if neighboring impasto ridges cast shadows
  vec2 lightXY = normalize(L.xy + vec2(1e-5));
  float tanEl = L.z / max(0.08, length(L.xy));
  // Height-to-pixel physical scale: calibrated so thick impasto casts crisp 4-18px grazing shadows
  float shadowSlope = tanEl * 0.145;

  float jitter = ign(gl_FragCoord.xy);
  float shadowOcc = 0.0;
  float stepPx = mix(1.35, 1.85, sweepIntensity) * max(0.65, resScale);

  for (int i = 1; i <= 12; i++) {
    float fi = float(i) - 0.45 + jitter * 0.75;
    float distPx = fi * stepPx * (1.0 + 0.055 * fi);
    vec2 tapUV = vUV + lightXY * distPx * texel;
    float tapH = sampleH(tapUV);
    float deltaH = tapH - hCenter;
    float rayH = distPx * shadowSlope;
    float excess = deltaH - rayH;
    if (excess > 0.0) {
      // Distance attenuation so nearby thick ridges cast crisp shadows and distant ones soften naturally
      float weight = 1.0 - float(i) / 14.5;
      float occ = smoothstep(0.0, 0.22 + 0.025 * distPx, excess) * weight;
      shadowOcc = max(shadowOcc, occ);
    }
  }
  // Keep shadowed paint crevices richly illuminated by gallery bounce; softer micro-shadow on thin sky washes
  float shadowStrength = mix(0.46, 0.78, sweepIntensity) * mix(0.58, 1.0, impastoFactor);
  float shadow = 1.0 - shadowOcc * shadowStrength;

  // === 5. PHYSICALLY INSPIRED OIL PAINT LIGHTING ===
  vec3 albedo = pow(clamp(colSample.rgb, 0.0, 1.0), vec3(2.2));
  float lumaAlbedo = dot(albedo, vec3(0.299, 0.587, 0.114));
  vec3 V = vec3(0.0, 0.0, 1.0);
  vec3 H = normalize(L + V);

  float NdotL = dot(N, L);
  float NdotH = max(0.0, dot(N, H));
  float NdotV = max(0.001, dot(N, V));
  float VdotH = max(0.0, dot(V, H));

  // Wrapped diffuse for rich oil pigment scattering (softer terminator than bare plastic)
  float wrap = 0.15;
  float diff = clamp((NdotL + wrap) / (1.0 + wrap), 0.0, 1.0);
  // Energy-conserving grazing exposure compensation so low raking angles stay luminous & dramatic
  float grazingExposure = mix(1.0, 1.0 / max(0.46, L.z * 1.48), sweepIntensity);
  float reliefContrast = mix(1.0, 1.16, sweepIntensity) * grazingExposure;
  diff = pow(diff, mix(0.96, 1.14, sweepIntensity));

  // Dramatic sweeping gallery raking beam + directional illumination gradient (20.5..30.0s)
  vec2 aspectVec = vec2(uResolution.x / max(1.0, uResolution.y), 1.0);
  vec2 centeredUV = (vUV - 0.5) * aspectVec;
  float dirGrad = dot(centeredUV, lightXY);
  float spotDist = length((vUV - spotCenter) * aspectVec);
  float beamCore = exp(-spotDist * spotDist * 1.10);
  float sweepBeam = 0.68 + 0.38 * beamCore + 0.24 * smoothstep(-0.78, 0.78, dirGrad);
  float spotFalloff = mix(1.0, sweepBeam, sweepIntensity * 0.92);

  // Gentle highlight headroom protection so bright sky sunbreak stays rich cream-gold without clipping
  float brightGuard = mix(1.0, 0.86, smoothstep(0.45, 0.90, lumaAlbedo) * sweepIntensity);

  // Warm golden museum key light (warmer amber raking glow during sweep)
  vec3 keyColor = mix(vec3(1.13, 1.05, 0.93), vec3(1.32, 1.09, 0.80), sweepIntensity) * spotFalloff * brightGuard;
  // Soft cool stormy-sky ambient fill + warm canvas bounce (slightly cooler during sweep for warm-cool chiaroscuro)
  vec3 skyAmbient = mix(vec3(0.25, 0.30, 0.40), vec3(0.20, 0.26, 0.39), sweepIntensity);
  vec3 warmBounce = mix(vec3(0.27, 0.21, 0.15), vec3(0.23, 0.18, 0.13), sweepIntensity);
  float hemi = 0.5 + 0.5 * N.y;
  vec3 ambientColor = mix(warmBounce, skyAmbient, hemi) * mix(0.92, 0.76, sweepIntensity);

  // Subtle translucent oil-glaze subsurface glow on bright warm pigments (cadmium yellow/gold)
  float warmness = clamp(albedo.r * 0.7 + albedo.g * 0.45 - albedo.b * 0.6, 0.0, 1.0);
  float sssFactor = pow(clamp(NdotL * 0.5 + 0.5, 0.0, 1.0), 1.8) * warmness * (0.14 + 0.14 * sweepIntensity);
  vec3 subsurface = albedo * vec3(1.25, 0.95, 0.52) * sssFactor * (0.45 + 0.55 * shadow);

  // Authentic dual-lobe linseed-oil varnish specular:
  // Dark low-gloss sky stays velvety matte-satin oil; thick high-gloss impasto petals & rims gleam warmly!
  float fresnel = 0.04 + 0.96 * pow(1.0 - VdotH, 5.0);
  float glossRich = smoothstep(0.34, 0.86, gloss);
  float darkVelvetGate = mix(0.24, 1.0, smoothstep(0.03, 0.24, lumaAlbedo));
  float impastoSheenGate = smoothstep(0.32, 1.25, hCenter);
  float grazingBoost = 1.0 + 1.05 * sweepIntensity * glossRich * spotFalloff;

  // Lobe 1: Broad velvety satin oil sheen across slopes
  float broadExp = mix(14.0, 34.0, gloss);
  float specBroad = pow(NdotH, broadExp) * (0.035 + 0.105 * gloss) * mix(0.30, 1.0, glossRich) * mix(0.45, 1.0, darkVelvetGate);

  // Lobe 2: Crisp warm wet-linseed glint reserved for raised glossy impasto crests & highlights
  float sharpExp = mix(68.0, 195.0, gloss);
  float specSharp = pow(NdotH, sharpExp)
                  * (0.12 + 0.54 * gloss)
                  * (0.35 + 0.85 * microRidge + 0.50 * crestFactor)
                  * glossRich * impastoSheenGate * darkVelvetGate;

  // Mask specular cleanly on shadowed troughs & matte unpainted linen
  float specMask = smoothstep(-0.04, 0.24, NdotL) * (0.18 + 0.82 * shadow) * mix(0.18, 1.0, paintCoverage);
  // Warm golden oil-varnish sheen (harmonized subtly with pigment so dark clouds never glint cold white)
  vec3 warmVarnish = mix(vec3(1.06, 0.95, 0.77), vec3(1.16, 0.96, 0.68), sweepIntensity);
  vec3 specColor = mix(warmVarnish, albedo * 0.65 + vec3(0.44, 0.37, 0.26), 0.24);
  vec3 specular = specColor * (specBroad + specSharp) * (0.45 + 1.85 * fresnel) * grazingBoost * specMask;

  // Subtle warm catchlight on steep thick impasto ridges facing the grazing light
  float slopeMag = length(N.xy);
  float rimCatch = smoothstep(0.18, 0.65, slopeMag) * max(0.0, NdotL) * shadow
                 * (0.05 + 0.12 * sweepIntensity) * impastoFactor * spotFalloff;
  vec3 rimGlow = mix(albedo, vec3(1.05, 0.91, 0.66), 0.35) * rimCatch;

  // Combine all physically inspired lighting terms
  vec3 directLit = albedo * keyColor * diff * shadow * reliefContrast;
  vec3 ambientLit = albedo * ambientColor * ao;

  // Preserve slight local painting luminosity (prevent overly heavy dark shadows on bright sky/sun)
  vec3 colorLinear = ambientLit + directLit + subsurface + specular * ao + rimGlow;

  // Balanced exposure + gallery filmic tone mapping
  colorLinear *= mix(1.04, 1.09, sweepIntensity);
  vec3 mapped = galleryToneMap(colorLinear);

  // Convert back to sRGB
  vec3 finalSRGB = pow(clamp(mapped, 0.0, 1.0), vec3(1.0 / 2.2));

  // Very subtle warm museum edge vignette (enhances focal framing without darkening sky)
  vec2 vigUV = vUV * 2.0 - 1.0;
  float vig = 1.0 - dot(vigUV * vec2(0.42, 0.48), vigUV * vec2(0.42, 0.48)) * 0.22;
  finalSRGB *= clamp(vig, 0.84, 1.0);

  fragColor = vec4(finalSRGB, 1.0);
}
`;
