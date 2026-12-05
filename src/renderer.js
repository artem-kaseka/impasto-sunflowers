import {
  FULLSCREEN_VERT,
  CANVAS_BASE_FRAG,
  COPY_FRAG,
  STROKE_VERT,
  STROKE_FRAG,
  LIGHTING_FRAG,
} from './shaders.js';

function compileShader(gl, type, source, label) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || 'Unknown shader compile error';
    gl.deleteShader(shader);
    throw new Error(`[ImpastoRenderer] Failed to compile ${label}: ${log}`);
  }
  return shader;
}

function createProgram(gl, vertSrc, fragSrc, label) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc, `${label} VERT`);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc, `${label} FRAG`);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || 'Unknown link error';
    gl.deleteProgram(prog);
    throw new Error(`[ImpastoRenderer] Failed to link ${label}: ${log}`);
  }
  return prog;
}

function createTexture(gl, width, height, internalFormat, format, type) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, type, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return tex;
}

function createMRTFBO(gl, width, height, useFloat) {
  const internalFormat = useFloat ? gl.RGBA16F : gl.RGBA8;
  const type = useFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;

  const colorTex = createTexture(gl, width, height, internalFormat, gl.RGBA, type);
  const heightTex = createTexture(gl, width, height, internalFormat, gl.RGBA, type);

  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTex, 0);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, heightTex, 0);
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);

  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(colorTex);
    gl.deleteTexture(heightTex);
    return null;
  }

  return { fbo, colorTex, heightTex };
}

function destroyMRTFBO(gl, target) {
  if (!target) return;
  gl.deleteFramebuffer(target.fbo);
  gl.deleteTexture(target.colorTex);
  gl.deleteTexture(target.heightTex);
}

export class ImpastoRenderer {
  constructor(canvas, strokes, options = {}) {
    this.canvas = canvas;
    this.strokes = strokes;
    this.width = options.width || canvas.width || 1920;
    this.height = options.height || canvas.height || 1080;

    canvas.width = this.width;
    canvas.height = this.height;

    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('[ImpastoRenderer] WebGL2 context initialization failed.');
    }
    this.gl = gl;

    // Enable floating-point color buffers for artifact-free 16-bit impasto height & normals
    const extFloat = gl.getExtension('EXT_color_buffer_float');
    const extHalfFloat = gl.getExtension('EXT_color_buffer_half_float');
    this.useFloatFBO = Boolean(extFloat || extHalfFloat);
    this.heightScale = 1.0;
    this.heightUnpack = 1.0;

    // Interactive custom raking light override (azimuthRad, elevationRad, enabled)
    this.customLight = [2.35, 0.42, 0.0];

    // Incremental baking state
    this.bakedCount = 0;
    this.maxBakedEnd = -Infinity;
    this.needsBaseReset = true;
    this.lastRenderedTime = -Infinity;

    // Compile shader programs
    this.baseProg = createProgram(gl, FULLSCREEN_VERT, CANVAS_BASE_FRAG, 'CanvasBase');
    this.copyProg = createProgram(gl, FULLSCREEN_VERT, COPY_FRAG, 'FBOCopy');
    this.strokeProg = createProgram(gl, STROKE_VERT, STROKE_FRAG, 'ImpastoStroke');
    this.lightProg = createProgram(gl, FULLSCREEN_VERT, LIGHTING_FRAG, 'ImpastoLighting');

    this._cacheUniforms();

    // Empty VAO for fullscreen triangle passes (gl_VertexID)
    this.emptyVAO = gl.createVertexArray();

    // Create dual MRT FBOs (bakedFBO + workFBO)
    this._initFBOs(this.width, this.height);

    // Build static ribbon geometry for all strokes once
    this._buildStrokeGeometry(strokes);

    // Configure persistent GL state
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA
    );
  }

  _cacheUniforms() {
    const gl = this.gl;
    this.uBase = {
      resolution: gl.getUniformLocation(this.baseProg, 'uResolution'),
      heightScale: gl.getUniformLocation(this.baseProg, 'uHeightScale'),
    };
    this.uCopy = {
      colorTex: gl.getUniformLocation(this.copyProg, 'uColorTex'),
      heightTex: gl.getUniformLocation(this.copyProg, 'uHeightTex'),
    };
    this.uStroke = {
      time: gl.getUniformLocation(this.strokeProg, 'uTime'),
      useAnim: gl.getUniformLocation(this.strokeProg, 'uUseAnim'),
      heightScale: gl.getUniformLocation(this.strokeProg, 'uHeightScale'),
    };
    this.uLight = {
      colorTex: gl.getUniformLocation(this.lightProg, 'uColorTex'),
      heightTex: gl.getUniformLocation(this.lightProg, 'uHeightTex'),
      resolution: gl.getUniformLocation(this.lightProg, 'uResolution'),
      time: gl.getUniformLocation(this.lightProg, 'uTime'),
      heightUnpack: gl.getUniformLocation(this.lightProg, 'uHeightUnpack'),
      customLight: gl.getUniformLocation(this.lightProg, 'uCustomLight'),
    };
  }

  _initFBOs(width, height) {
    const gl = this.gl;
    destroyMRTFBO(gl, this.bakedFBO);
    destroyMRTFBO(gl, this.workFBO);

    let baked = null;
    let work = null;

    if (this.useFloatFBO) {
      baked = createMRTFBO(gl, width, height, true);
      work = baked ? createMRTFBO(gl, width, height, true) : null;
      if (!baked || !work) {
        destroyMRTFBO(gl, baked);
        destroyMRTFBO(gl, work);
        this.useFloatFBO = false;
      }
    }

    if (!this.useFloatFBO) {
      this.heightScale = 0.2;
      this.heightUnpack = 5.0;
      baked = createMRTFBO(gl, width, height, false);
      work = createMRTFBO(gl, width, height, false);
      if (!baked || !work) {
        throw new Error('[ImpastoRenderer] Unable to allocate MRT framebuffers.');
      }
    } else {
      this.heightScale = 1.0;
      this.heightUnpack = 1.0;
    }

    this.bakedFBO = baked;
    this.workFBO = work;
    this.needsBaseReset = true;
    this.bakedCount = 0;
    this.maxBakedEnd = -Infinity;
  }

  _buildStrokeGeometry(strokes) {
    const gl = this.gl;
    const count = strokes.count;
    const P = strokes.pointsPerStroke || 12;
    const spineData = strokes.spineData;
    const strokeData = strokes.strokeData;
    const secondaryColorData = strokes.secondaryColorData;

    this.strokeCount = count;
    this.pointsPerStroke = P;
    this.indicesPerStroke = (P - 1) * 6;

    // Store lightweight timing arrays for O(log N) binary search & incremental baking
    const strokeStart = new Float32Array(count);
    const strokeEnd = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const sOff = i * 12;
      strokeStart[i] = strokeData[sOff + 4];
      strokeEnd[i] = strokeData[sOff + 5];
    }
    this.strokeStart = strokeStart;
    this.strokeEnd = strokeEnd;

    // 22 floats per vertex:
    //   0..1:   aPos (ndcX, ndcY)
    //   2..3:   aUV (u, v)
    //   4..7:   aColor (r, g, b, opacity)
    //   8..11:  aColor2 (r2, g2, b2, colorVar)
    //   12..15: aTiming (tStart, tEnd, strokeSeed, pressure)
    //   16..19: aImpasto (thickness, bristleFreq, bristleDepth, gloss)
    //   20..21: aTangent (tx, ty)
    const FLOATS_PER_VERT = 22;
    const vertsPerStroke = P * 2;
    const vertices = new Float32Array(count * vertsPerStroke * FLOATS_PER_VERT);
    const indices = new Uint32Array(count * this.indicesPerStroke);

    // Canvas aspect ratio (16:9) for isotropic brush widths
    const aspect = this.width / Math.max(1, this.height);
    const invAspect = 1.0 / aspect;

    let vCursor = 0;
    let iCursor = 0;

    for (let s = 0; s < count; s++) {
      const sOff = s * 12;
      const r = strokeData[sOff + 0];
      const g = strokeData[sOff + 1];
      const b = strokeData[sOff + 2];
      const opacity = strokeData[sOff + 3];
      const tStart = strokeData[sOff + 4];
      const tEnd = strokeData[sOff + 5];
      const thickness = strokeData[sOff + 6];
      const bristleFreq = strokeData[sOff + 7];
      const bristleDepth = strokeData[sOff + 8];
      const gloss = strokeData[sOff + 9];
      const colorVar = strokeData[sOff + 10];
      const strokeSeed = strokeData[sOff + 11];

      const c2Off = s * 3;
      const r2 = secondaryColorData[c2Off + 0];
      const g2 = secondaryColorData[c2Off + 1];
      const b2 = secondaryColorData[c2Off + 2];

      const spBase = s * P * 4;
      const baseVert = s * vertsPerStroke;

      let lastTx = 1.0;
      let lastTy = 0.0;

      for (let j = 0; j < P; j++) {
        const jOff = spBase + j * 4;
        const nx = spineData[jOff + 0];
        const ny = spineData[jOff + 1];
        const halfW = spineData[jOff + 2];
        const pressure = spineData[jOff + 3];

        // Compute smooth central-difference tangent in isotropic (height-normalized) space
        const jPrev = j > 0 ? j - 1 : 0;
        const jNext = j < P - 1 ? j + 1 : P - 1;
        const pOff = spBase + jPrev * 4;
        const nOff = spBase + jNext * 4;

        let dx = (spineData[nOff + 0] - spineData[pOff + 0]) * aspect;
        let dy = spineData[nOff + 1] - spineData[pOff + 1];
        const len = Math.hypot(dx, dy);
        if (len > 1e-6) {
          lastTx = dx / len;
          lastTy = dy / len;
        }

        // Perpendicular unit vector in isotropic space
        const px = -lastTy;
        const py = lastTx;

        // Screen-space tangent (right=+x, up=+y)
        const scrTx = lastTx;
        const scrTy = -lastTy;

        const u = j / (P - 1);

        // Expand slightly at entry/exit caps by halfW * 0.25 so rounded bristle tips never clip
        const ox = px * halfW * invAspect;
        const oy = py * halfW;

        // Left vertex (v = -1)
        const lx = (nx - ox) * 2.0 - 1.0;
        const ly = 1.0 - (ny - oy) * 2.0;

        vertices[vCursor + 0] = lx;
        vertices[vCursor + 1] = ly;
        vertices[vCursor + 2] = u;
        vertices[vCursor + 3] = -1.0;
        vertices[vCursor + 4] = r;
        vertices[vCursor + 5] = g;
        vertices[vCursor + 6] = b;
        vertices[vCursor + 7] = opacity;
        vertices[vCursor + 8] = r2;
        vertices[vCursor + 9] = g2;
        vertices[vCursor + 10] = b2;
        vertices[vCursor + 11] = colorVar;
        vertices[vCursor + 12] = tStart;
        vertices[vCursor + 13] = tEnd;
        vertices[vCursor + 14] = strokeSeed;
        vertices[vCursor + 15] = pressure;
        vertices[vCursor + 16] = thickness;
        vertices[vCursor + 17] = bristleFreq;
        vertices[vCursor + 18] = bristleDepth;
        vertices[vCursor + 19] = gloss;
        vertices[vCursor + 20] = scrTx;
        vertices[vCursor + 21] = scrTy;
        vCursor += FLOATS_PER_VERT;

        // Right vertex (v = +1)
        const rx = (nx + ox) * 2.0 - 1.0;
        const ry = 1.0 - (ny + oy) * 2.0;

        vertices[vCursor + 0] = rx;
        vertices[vCursor + 1] = ry;
        vertices[vCursor + 2] = u;
        vertices[vCursor + 3] = 1.0;
        vertices[vCursor + 4] = r;
        vertices[vCursor + 5] = g;
        vertices[vCursor + 6] = b;
        vertices[vCursor + 7] = opacity;
        vertices[vCursor + 8] = r2;
        vertices[vCursor + 9] = g2;
        vertices[vCursor + 10] = b2;
        vertices[vCursor + 11] = colorVar;
        vertices[vCursor + 12] = tStart;
        vertices[vCursor + 13] = tEnd;
        vertices[vCursor + 14] = strokeSeed;
        vertices[vCursor + 15] = pressure;
        vertices[vCursor + 16] = thickness;
        vertices[vCursor + 17] = bristleFreq;
        vertices[vCursor + 18] = bristleDepth;
        vertices[vCursor + 19] = gloss;
        vertices[vCursor + 20] = scrTx;
        vertices[vCursor + 21] = scrTy;
        vCursor += FLOATS_PER_VERT;
      }

      // Triangulate ribbon quads
      for (let j = 0; j < P - 1; j++) {
        const v0 = baseVert + j * 2;
        const v1 = v0 + 1;
        const v2 = v0 + 2;
        const v3 = v0 + 3;
        indices[iCursor + 0] = v0;
        indices[iCursor + 1] = v1;
        indices[iCursor + 2] = v2;
        indices[iCursor + 3] = v1;
        indices[iCursor + 4] = v3;
        indices[iCursor + 5] = v2;
        iCursor += 6;
      }
    }

    // Upload single static VBO + IBO
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);

    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    const stride = FLOATS_PER_VERT * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 16);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, 32);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 4, gl.FLOAT, false, stride, 48);
    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 4, gl.FLOAT, false, stride, 64);
    gl.enableVertexAttribArray(6);
    gl.vertexAttribPointer(6, 2, gl.FLOAT, false, stride, 80);

    gl.bindVertexArray(null);

    this.strokeVAO = vao;
    this.strokeVBO = vbo;
    this.strokeIBO = ibo;
  }

  _renderLinenBase(targetFBO) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFBO.fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.disable(gl.BLEND);

    gl.useProgram(this.baseProg);
    gl.uniform2f(this.uBase.resolution, this.width, this.height);
    gl.uniform1f(this.uBase.heightScale, this.heightScale);

    gl.bindVertexArray(this.emptyVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  _copyFBO(src, dst) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.disable(gl.BLEND);

    gl.useProgram(this.copyProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.colorTex);
    gl.uniform1i(this.uCopy.colorTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, src.heightTex);
    gl.uniform1i(this.uCopy.heightTex, 1);

    gl.bindVertexArray(this.emptyVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  _drawStrokeRange(targetFBO, startIdx, endIdx, time, useAnim) {
    if (endIdx <= startIdx) return;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFBO.fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.enable(gl.BLEND);

    gl.useProgram(this.strokeProg);
    gl.uniform1f(this.uStroke.time, time);
    gl.uniform1f(this.uStroke.useAnim, useAnim ? 1.0 : 0.0);
    gl.uniform1f(this.uStroke.heightScale, this.heightScale);

    gl.bindVertexArray(this.strokeVAO);
    const indexCount = (endIdx - startIdx) * this.indicesPerStroke;
    const byteOffset = startIdx * this.indicesPerStroke * 4;
    gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, byteOffset);
    gl.bindVertexArray(null);
  }

  // Upper-bound binary search: first index >= lo with strokeStart[idx] > t
  _findActiveEnd(lo, t) {
    const starts = this.strokeStart;
    let l = lo;
    let r = this.strokeCount;
    while (l < r) {
      const mid = (l + r) >>> 1;
      if (starts[mid] <= t) {
        l = mid + 1;
      } else {
        r = mid;
      }
    }
    return l;
  }

  setCustomLight(azimuthRad, elevationRad, enabled) {
    this.customLight[0] = azimuthRad;
    this.customLight[1] = elevationRad;
    this.customLight[2] = enabled ? 1.0 : 0.0;
  }

  resize(width, height) {
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;
    this._initFBOs(width, height);
  }

  render(t) {
    const gl = this.gl;

    // 1. If seeking earlier than any already-baked stroke's completion, reset to primed linen base
    if (this.needsBaseReset || t < this.maxBakedEnd) {
      this._renderLinenBase(this.bakedFBO);
      this.bakedCount = 0;
      this.maxBakedEnd = -Infinity;
      this.needsBaseReset = false;
    }

    // 2. Incrementally bake any newly completed prefix strokes permanently into bakedFBO
    const oldBaked = this.bakedCount;
    const count = this.strokeCount;
    const ends = this.strokeEnd;
    while (this.bakedCount < count && ends[this.bakedCount] <= t) {
      if (ends[this.bakedCount] > this.maxBakedEnd) {
        this.maxBakedEnd = ends[this.bakedCount];
      }
      this.bakedCount++;
    }
    if (this.bakedCount > oldBaked) {
      this._drawStrokeRange(this.bakedFBO, oldBaked, this.bakedCount, t, false);
    }

    // 3. Draw any currently active / overlapping strokes [bakedCount .. activeEnd) onto workFBO
    const activeEnd = this._findActiveEnd(this.bakedCount, t);
    let displayFBO = this.bakedFBO;

    if (activeEnd > this.bakedCount) {
      this._copyFBO(this.bakedFBO, this.workFBO);
      this._drawStrokeRange(this.workFBO, this.bakedCount, activeEnd, t, true);
      displayFBO = this.workFBO;
    }

    // 4. Final physically inspired impasto relief lighting & raking-light sweep pass to screen
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.disable(gl.BLEND);

    gl.useProgram(this.lightProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, displayFBO.colorTex);
    gl.uniform1i(this.uLight.colorTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, displayFBO.heightTex);
    gl.uniform1i(this.uLight.heightTex, 1);

    gl.uniform2f(this.uLight.resolution, this.width, this.height);
    gl.uniform1f(this.uLight.time, t);
    gl.uniform1f(this.uLight.heightUnpack, this.heightUnpack);
    gl.uniform3f(
      this.uLight.customLight,
      this.customLight[0],
      this.customLight[1],
      this.customLight[2]
    );

    gl.bindVertexArray(this.emptyVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);

    this.lastRenderedTime = t;
    return true;
  }

  finish() {
    this.gl.finish();
  }

  dispose() {
    const gl = this.gl;
    destroyMRTFBO(gl, this.bakedFBO);
    destroyMRTFBO(gl, this.workFBO);
    gl.deleteVertexArray(this.emptyVAO);
    gl.deleteVertexArray(this.strokeVAO);
    gl.deleteBuffer(this.strokeVBO);
    gl.deleteBuffer(this.strokeIBO);
    gl.deleteProgram(this.baseProg);
    gl.deleteProgram(this.copyProg);
    gl.deleteProgram(this.strokeProg);
    gl.deleteProgram(this.lightProg);
  }
}
