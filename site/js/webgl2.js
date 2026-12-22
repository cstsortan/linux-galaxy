// WebGL 2 fallback for browsers without WebGPU. Same data, same look: point sprites drawn
// additively into a half-float target, the same bloom chain, the same composite.
// Uniforms arrive as the Float32Array the WebGPU path uses: a mat4, then seven vec4s (see webgpu.js).

import { STRIDE } from './galaxy.js';

const MIPS = 6;
const HEAD = `#version 300 es
precision highp float;
precision highp int;
uniform mat4 viewProj;
uniform vec4 U[7]; // right+pxScale, up+now, fwd+flash, cam+sel, viewport+tanFov+time, exposure+minPx+dim+lineAlpha, ringAlpha+maxPx+bloom+colorMode
`;

const STAR_VS = HEAD + `
layout(location = 0) in vec3 p;
layout(location = 1) in float t;
layout(location = 2) in uint k;
out vec3 color;
const vec3 KIND[4] = vec3[4](vec3(0.46, 0.56, 1.0) * 0.6, vec3(0.30, 0.92, 1.0), vec3(1.0, 0.66, 0.22) * 1.15, vec3(1.0, 0.16, 0.10) * 2.0);
const vec3 ARM[11] = vec3[11](
  vec3(0.45, 0.66, 1.0), vec3(1.0, 0.56, 0.36), vec3(0.42, 0.92, 0.74), vec3(0.98, 0.84, 0.36),
  vec3(0.92, 0.52, 0.94), vec3(0.56, 0.96, 0.46), vec3(1.0, 0.98, 0.90), vec3(0.62, 0.80, 0.86),
  vec3(0.66, 0.58, 1.0), vec3(1.0, 0.38, 0.22), vec3(0.50, 0.44, 0.66));
float rnd(uint i) {
  uint x = i * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  return float((x >> 22u) ^ x) / 4294967295.0;
}
void main() {
  vec4 clip = viewProj * vec4(p, 1.0);
  float mag = float(k & 255u) / 255.0;
  bool merge = ((k >> 10u) & 1u) == 1u, ring = ((k >> 11u) & 1u) == 1u;
  float age = U[1].w - t, minPx = U[5].y, sel = U[3].w, dim = U[5].z;

  float world = 0.55 + 3.4 * mag * mag;
  color = (U[6].w > 0.5 ? ARM[(k >> 12u) & 15u] : KIND[(k >> 8u) & 3u]) * (0.5 + 2.4 * mag);
  if (merge) { color = vec3(0.46, 0.30, 0.74) * 0.5; world = 0.7; }
  if (ring) { color = vec3(0.55, 0.80, 0.95) * mix(0.16, 0.5, mag) * U[6].x; world = mix(0.45, 0.8, mag); }
  color *= 1.0 + 7.0 * exp(-max(age, 0.0) / U[2].w);

  float px = world * U[0].w / max(clip.w, 0.001);
  float graze = clamp(abs(normalize(p - U[3].xyz).y) * 1.7, 0.07, 1.0); // edge-on dimming: see webgpu.js
  float gain = mix(graze, 1.0, clamp(px / (minPx * 4.0), 0.0, 1.0));
  if (px < minPx) { // level of detail: see webgpu.js
    gain *= (px / minPx) * (px / minPx);
    float keep = clamp(px / minPx * 2.5, 0.3, 1.0);
    gain = ring ? graze * px / minPx : rnd(uint(gl_VertexID)) > keep ? 0.0 : gain / keep;
    px = minPx;
  }
  px = min(px, U[6].y);
  if (sel >= 0.0 && !ring) {
    if (float(k >> 16u) == sel) { color *= 3.5; px = max(px, minPx * 2.6); gain = max(gain, 0.9); }
    else color *= dim;
  }
  if (ring && sel >= 0.0) color *= dim * 2.0;

  color *= gain;
  gl_Position = clip;
  gl_PointSize = px * 2.0;
  if (age < 0.0 || gain <= 0.0 || clip.w < 0.3) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; }
}`;

const STAR_FS = `#version 300 es
precision highp float;
in vec3 color;
out vec4 o;
void main() {
  vec2 uv = gl_PointCoord * 2.0 - 1.0;
  float d2 = dot(uv, uv);
  if (d2 > 1.0) discard;
  o = vec4(color * (exp(-d2 * 14.0) + 0.16 * (exp(-d2 * 3.2) - 0.0408)), 1.0);
}`;

const LINE_VS = HEAD + `
layout(location = 0) in vec3 p;
layout(location = 1) in float t;
out float a;
void main() { gl_Position = viewProj * vec4(p, 1.0); a = step(t, U[1].w); }`;

const LINE_FS = HEAD + `
in float a;
out vec4 o;
void main() { o = vec4(vec3(0.95, 0.90, 0.78) * U[5].w * step(0.999, a), 1.0); }`;

const TRI_VS = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const DOWN_FS = `#version 300 es
precision highp float;
uniform sampler2D src;
in vec2 uv;
out vec4 o;
void main() {
  vec2 h = 1.0 / vec2(textureSize(src, 0));
  o = (texture(src, uv) * 4.0 + texture(src, uv + h) + texture(src, uv - h)
     + texture(src, uv + vec2(h.x, -h.y)) + texture(src, uv + vec2(-h.x, h.y))) / 8.0;
}`;

const UP_FS = `#version 300 es
precision highp float;
uniform sampler2D src;
in vec2 uv;
out vec4 o;
void main() {
  vec2 h = 0.5 / vec2(textureSize(src, 0));
  o = (texture(src, uv + vec2(-h.x * 2.0, 0.0)) + texture(src, uv + vec2(h.x * 2.0, 0.0))
     + texture(src, uv + vec2(0.0, h.y * 2.0)) + texture(src, uv + vec2(0.0, -h.y * 2.0))
     + (texture(src, uv + h) + texture(src, uv - h)
     + texture(src, uv + vec2(h.x, -h.y)) + texture(src, uv + vec2(-h.x, h.y))) * 2.0) / 12.0;
}`;

const COMPOSITE_FS = HEAD + `
uniform sampler2D src;
uniform sampler2D glow;
in vec2 uv;
out vec4 o;
float hash3(vec3 p) {
  vec3 q = fract(p * vec3(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.x + q.y) * q.z);
}
vec3 backdrop(vec3 d) {
  vec3 p = d * 210.0, cell = floor(p);
  float h = hash3(cell);
  if (h < 0.986) return vec3(0.0);
  vec3 centre = vec3(hash3(cell + 3.1), hash3(cell + 7.7), hash3(cell + 13.3)) * 0.6 + 0.2;
  float fall = smoothstep(0.2, 0.0, length(fract(p) - centre));
  return mix(vec3(0.55, 0.65, 1.0), vec3(1.0, 0.85, 0.7), hash3(cell + 21.0)) * fall * fall * (h - 0.986) * 22.0;
}
void main() {
  vec2 ndc = uv * 2.0 - 1.0;
  vec3 dir = normalize(U[2].xyz + U[0].xyz * ndc.x * U[4].z * U[4].x / U[4].y + U[1].xyz * ndc.y * U[4].z);
  vec3 hdr = (texture(src, uv).rgb + texture(glow, uv).rgb * U[6].z) * U[5].x + backdrop(dir) * 0.5;
  float peak = max(hdr.r, max(hdr.g, hdr.b));
  vec3 c = mix(hdr * (1.0 - exp(-peak)) / max(peak, 0.0001), 1.0 - exp(-hdr), smoothstep(1.0, 9.0, peak) * 0.65);
  c *= 1.0 - 0.22 * dot(ndc, ndc);
  c = pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
  c += (hash3(vec3(gl_FragCoord.xy, U[4].w)) - 0.5) / 255.0;
  o = vec4(c, 1.0);
}`;

export function createWebGL2(canvas) {
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
  if (!gl) return null;
  // Without float render targets the glow clips at white sooner, but everything still draws.
  const format = gl.getExtension('EXT_color_buffer_float') ? gl.RGBA16F : gl.RGBA8;

  function program(vs, fs) {
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
      gl.attachShader(prog, sh);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    const loc = (name) => gl.getUniformLocation(prog, name);
    return { prog, viewProj: loc('viewProj'), U: loc('U'), src: loc('src'), glow: loc('glow') };
  }
  const stars = program(STAR_VS, STAR_FS), lines = program(LINE_VS, LINE_FS);
  const down = program(TRI_VS, DOWN_FS), up = program(TRI_VS, UP_FS), composite = program(TRI_VS, COMPOSITE_FS);

  const starVao = gl.createVertexArray(), lineVao = gl.createVertexArray(), emptyVao = gl.createVertexArray();
  const instances = gl.createBuffer(), lineBuffer = gl.createBuffer();
  gl.bindVertexArray(starVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, instances);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, STRIDE, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, STRIDE, 12);
  gl.enableVertexAttribArray(2); gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, STRIDE, 16);
  gl.bindVertexArray(lineVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 16, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 16, 12);
  gl.bindVertexArray(null);

  let lineCount = 0, scene = null, mips = [];
  function target(w, h) {
    const tex = gl.createTexture(), fbo = gl.createFramebuffer();
    w = Math.max(1, w); h = Math.max(1, h);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo, w, h };
  }
  function blit(prog, dst, src, glow) { // one fullscreen triangle from src into dst (null = the canvas)
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst?.fbo ?? null);
    gl.viewport(0, 0, dst?.w ?? canvas.width, dst?.h ?? canvas.height);
    gl.useProgram(prog.prog);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src.tex); gl.uniform1i(prog.src, 0);
    if (glow) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, glow.tex); gl.uniform1i(prog.glow, 1); }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  const setUniforms = (prog, u) => {
    gl.useProgram(prog.prog);
    gl.uniformMatrix4fv(prog.viewProj, false, u.subarray(0, 16));
    gl.uniform4fv(prog.U, u.subarray(16, 44));
  };

  return {
    kind: 'WebGL 2',
    maxPx: gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1] / 2,
    resize(w, h) {
      canvas.width = w; canvas.height = h;
      for (const t of [scene, ...mips]) if (t) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); }
      scene = target(w, h);
      mips = Array.from({ length: MIPS }, (_, i) => target(w >> (i + 1), h >> (i + 1)));
    },
    allocate(count) {
      gl.bindBuffer(gl.ARRAY_BUFFER, instances);
      gl.bufferData(gl.ARRAY_BUFFER, count * STRIDE, gl.STATIC_DRAW);
    },
    upload(buf, first, count) {
      gl.bindBuffer(gl.ARRAY_BUFFER, instances);
      gl.bufferSubData(gl.ARRAY_BUFFER, first * STRIDE, new Uint8Array(buf, first * STRIDE, count * STRIDE));
    },
    setLines(points) {
      lineCount = points && points.length >= 8 ? points.length / 4 : 0;
      if (!lineCount) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW);
    },
    render(u, draw) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, scene.fbo);
      gl.viewport(0, 0, scene.w, scene.h);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      setUniforms(stars, u);
      gl.bindVertexArray(starVao);
      if (draw.rings) gl.drawArrays(gl.POINTS, draw.ringFirst, draw.rings);
      if (draw.stars) gl.drawArrays(gl.POINTS, 0, draw.stars);
      if (lineCount) {
        setUniforms(lines, u);
        gl.bindVertexArray(lineVao);
        gl.drawArrays(gl.LINES, 0, lineCount);
      }
      gl.bindVertexArray(emptyVao);
      gl.disable(gl.BLEND);
      for (let i = 0; i < MIPS; i++) blit(down, mips[i], i ? mips[i - 1] : scene);
      gl.enable(gl.BLEND);
      for (let i = MIPS - 1; i > 0; i--) blit(up, mips[i - 1], mips[i]);
      gl.disable(gl.BLEND);
      setUniforms(composite, u);
      blit(composite, null, scene, mips[0]);
    },
  };
}
