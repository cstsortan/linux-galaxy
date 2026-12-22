// WebGPU renderer: every star is one instanced quad drawn additively into an HDR target,
// then a dual-filter bloom chain and a tone-mapped composite with a faint backdrop of far stars.

import { STRIDE } from './galaxy.js';

export const UNIFORM_FLOATS = 44;
const MIPS = 6;

const COMMON = /* wgsl */`
struct U {
  viewProj: mat4x4f,
  right: vec3f, pxScale: f32,
  up: vec3f, now: f32,
  fwd: vec3f, flash: f32,
  cam: vec3f, sel: f32,
  viewport: vec2f, tanFov: f32, time: f32,
  exposure: f32, minPx: f32, dim: f32, lineAlpha: f32,
  ringAlpha: f32, maxPx: f32, bloom: f32, colorMode: f32,
};
@group(0) @binding(0) var<uniform> u: U;
`;

const STARS = COMMON + /* wgsl */`
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) color: vec3f };

// Kind of change: other, feature, fix, revert.
const KIND = array<vec3f, 4>(vec3f(0.46, 0.56, 1.0) * 0.6, vec3f(0.30, 0.92, 1.0), vec3f(1.0, 0.66, 0.22) * 1.15, vec3f(1.0, 0.16, 0.10) * 2.0);
// Subsystem arms, in data order: drivers, arch, fs, net, sound, mm, core, docs, tools, rust, merge.
const ARM = array<vec3f, 11>(
  vec3f(0.45, 0.66, 1.0), vec3f(1.0, 0.56, 0.36), vec3f(0.42, 0.92, 0.74), vec3f(0.98, 0.84, 0.36),
  vec3f(0.92, 0.52, 0.94), vec3f(0.56, 0.96, 0.46), vec3f(1.0, 0.98, 0.90), vec3f(0.62, 0.80, 0.86),
  vec3f(0.66, 0.58, 1.0), vec3f(1.0, 0.38, 0.22), vec3f(0.50, 0.44, 0.66));

fn rnd(i: u32) -> f32 {
  var x = i * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  return f32((x >> 22u) ^ x) / 4294967295.0;
}

@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32,
              @location(0) p: vec3f, @location(1) t: f32, @location(2) k: u32) -> V {
  var o: V;
  let corner = vec2f(f32(vi & 1u), f32(vi >> 1u)) * 2.0 - 1.0;
  let clip = u.viewProj * vec4f(p, 1.0);
  let mag = f32(k & 255u) / 255.0;            // lines changed, log scale
  let kind = (k >> 8u) & 3u;
  let merge = ((k >> 10u) & 1u) == 1u;
  let ring = ((k >> 11u) & 1u) == 1u;
  let age = u.now - t;

  var world = 0.55 + 3.4 * mag * mag;          // sprite radius in world units
  var color = KIND[kind] * (0.5 + 2.4 * mag);
  if (u.colorMode > 0.5) { color = ARM[(k >> 12u) & 15u] * (0.5 + 2.4 * mag); }
  if (merge) { color = vec3f(0.46, 0.30, 0.74) * 0.5; world = 0.7; }
  if (ring) { color = vec3f(0.55, 0.80, 0.95) * mix(0.16, 0.5, mag) * u.ringAlpha; world = mix(0.45, 0.8, mag); }

  // Newborn stars flare, so the growing rim reads as a wave of star formation.
  color *= 1.0 + 7.0 * exp(-max(age, 0.0) / u.flash);

  var px = world * u.pxScale / max(clip.w, 0.001);
  // Seen edge-on, far stars pile up along the line of sight. Dim them by how steeply the ray meets
  // the disc, so a low pass over the rim keeps its colour instead of burning out. Near stars keep their light.
  let graze = clamp(abs(normalize(p - u.cam).y) * 1.7, 0.07, 1.0);
  var gain = mix(graze, 1.0, clamp(px / (u.minPx * 4.0), 0.0, 1.0));
  // Level of detail for distant regions: below one pixel a star keeps its light but not its
  // footprint, and the further it is the more of its neighbours stand in for it.
  if (px < u.minPx) {
    gain *= (px / u.minPx) * (px / u.minPx);
    let keep = clamp(px / u.minPx * 2.5, 0.3, 1.0);
    if (ring) { gain = graze * px / u.minPx; }         // a ring is a line: its light thins with distance, not distance squared
    else if (rnd(ii) > keep) { gain = 0.0; } else { gain /= keep; }
    px = u.minPx;
  }
  px = min(px, u.maxPx);

  if (u.sel >= 0.0 && !ring) {
    if (f32(k >> 16u) == u.sel) { color *= 3.5; px = max(px, u.minPx * 2.6); gain = max(gain, 0.9); }
    else { color *= u.dim; }
  }
  if (ring && u.sel >= 0.0) { color *= u.dim * 2.0; }

  o.color = color * gain;
  o.uv = corner;
  o.pos = vec4f(clip.xy + corner * px * 2.0 / u.viewport * clip.w, clip.z, clip.w);
  if (age < 0.0 || gain <= 0.0 || clip.w < 0.3) { o.pos = vec4f(2.0, 2.0, 2.0, 1.0); }
  return o;
}

@fragment fn fs(i: V) -> @location(0) vec4f {
  let d2 = dot(i.uv, i.uv);
  if (d2 > 1.0) { discard; }
  // A tight core inside a soft halo that reaches zero at the edge of the quad.
  let glow = exp(-d2 * 14.0) + 0.16 * (exp(-d2 * 3.2) - 0.0408);
  return vec4f(i.color * glow, 1.0);
}
`;

const LINES = COMMON + /* wgsl */`
struct V { @builtin(position) pos: vec4f, @location(0) a: f32 };
@vertex fn vs(@location(0) p: vec3f, @location(1) t: f32) -> V {
  var o: V;
  o.pos = u.viewProj * vec4f(p, 1.0);
  o.a = step(t, u.now);
  return o;
}
@fragment fn fs(i: V) -> @location(0) vec4f {
  return vec4f(vec3f(0.95, 0.90, 0.78) * u.lineAlpha * step(0.999, i.a), 1.0);
}
`;

const TRIANGLE = /* wgsl */`
struct T { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> T {
  var o: T;
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}
@group(1) @binding(0) var samp: sampler;
@group(1) @binding(1) var src: texture_2d<f32>;
`;

const DOWN = TRIANGLE + /* wgsl */`
@fragment fn fs(i: T) -> @location(0) vec4f {
  let h = 1.0 / vec2f(textureDimensions(src));
  var c = textureSampleLevel(src, samp, i.uv, 0.0) * 4.0;
  c += textureSampleLevel(src, samp, i.uv + h, 0.0) + textureSampleLevel(src, samp, i.uv - h, 0.0);
  c += textureSampleLevel(src, samp, i.uv + vec2f(h.x, -h.y), 0.0) + textureSampleLevel(src, samp, i.uv + vec2f(-h.x, h.y), 0.0);
  return c / 8.0;
}
`;

const UP = TRIANGLE + /* wgsl */`
@fragment fn fs(i: T) -> @location(0) vec4f {
  let h = 0.5 / vec2f(textureDimensions(src));
  var c = textureSampleLevel(src, samp, i.uv + vec2f(-h.x * 2.0, 0.0), 0.0) + textureSampleLevel(src, samp, i.uv + vec2f(h.x * 2.0, 0.0), 0.0);
  c += textureSampleLevel(src, samp, i.uv + vec2f(0.0, h.y * 2.0), 0.0) + textureSampleLevel(src, samp, i.uv + vec2f(0.0, -h.y * 2.0), 0.0);
  c += (textureSampleLevel(src, samp, i.uv + h, 0.0) + textureSampleLevel(src, samp, i.uv - h, 0.0)) * 2.0;
  c += (textureSampleLevel(src, samp, i.uv + vec2f(h.x, -h.y), 0.0) + textureSampleLevel(src, samp, i.uv + vec2f(-h.x, h.y), 0.0)) * 2.0;
  return c / 12.0;
}
`;

const COMPOSITE = COMMON + TRIANGLE + /* wgsl */`
@group(1) @binding(2) var glow: texture_2d<f32>;

fn hash3(p: vec3f) -> f32 {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.x + q.y) * q.z);
}
// Far, fixed stars so that turning your head reads as turning.
fn backdrop(d: vec3f) -> vec3f {
  let p = d * 210.0;
  let cell = floor(p);
  let h = hash3(cell);
  if (h < 0.986) { return vec3f(0.0); }
  let centre = vec3f(hash3(cell + 3.1), hash3(cell + 7.7), hash3(cell + 13.3)) * 0.6 + 0.2;
  let fall = smoothstep(0.2, 0.0, length(fract(p) - centre));
  return mix(vec3f(0.55, 0.65, 1.0), vec3f(1.0, 0.85, 0.7), hash3(cell + 21.0)) * fall * fall * (h - 0.986) * 22.0;
}

@fragment fn fs(i: T) -> @location(0) vec4f {
  let ndc = vec2f(i.uv.x * 2.0 - 1.0, 1.0 - i.uv.y * 2.0);
  let dir = normalize(u.fwd + u.right * ndc.x * u.tanFov * u.viewport.x / u.viewport.y + u.up * ndc.y * u.tanFov);
  var hdr = textureSampleLevel(src, samp, i.uv, 0.0).rgb + textureSampleLevel(glow, samp, i.uv, 0.0).rgb * u.bloom;
  hdr = hdr * u.exposure + backdrop(dir) * 0.5;
  // Compress brightness but keep hue; only the very brightest regions burn toward white.
  let peak = max(hdr.r, max(hdr.g, hdr.b));
  var c = mix(hdr * (1.0 - exp(-peak)) / max(peak, 0.0001), 1.0 - exp(-hdr), smoothstep(1.0, 9.0, peak) * 0.65);
  c *= 1.0 - 0.22 * dot(ndc, ndc);                       // vignette
  c = pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.2));
  c += (hash3(vec3f(i.pos.xy, u.time)) - 0.5) / 255.0;   // dither away banding in the glow
  return vec4f(c, 1.0);
}
`;

export async function createWebGPU(canvas) {
  if (!navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  const ctx = canvas.getContext('webgpu');
  if (!ctx) return null;
  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: 'opaque' });

  const HDR = 'rgba16float';
  const additive = { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } };
  const uniformLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} }] });
  const texLayout = (n) => device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
    ...Array.from({ length: n }, (_, i) => ({ binding: i + 1, visibility: GPUShaderStage.FRAGMENT, texture: {} }))] });
  const oneTex = texLayout(1), twoTex = texLayout(2);
  const emptyLayout = device.createBindGroupLayout({ entries: [] });
  const pipeline = (code, layouts, target, extra = {}) => {
    const module = device.createShaderModule({ code });
    return device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
      vertex: { module, entryPoint: 'vs', buffers: extra.buffers ?? [] },
      fragment: { module, entryPoint: 'fs', targets: [target] },
      primitive: { topology: extra.topology ?? 'triangle-list' },
    });
  };
  const stars = pipeline(STARS, [uniformLayout], { format: HDR, blend: additive }, {
    topology: 'triangle-strip',
    buffers: [{ arrayStride: STRIDE, stepMode: 'instance', attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32' },
      { shaderLocation: 2, offset: 16, format: 'uint32' }] }],
  });
  const lines = pipeline(LINES, [uniformLayout], { format: HDR, blend: additive }, {
    topology: 'line-list',
    buffers: [{ arrayStride: 16, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32' }] }],
  });
  const down = pipeline(DOWN, [emptyLayout, oneTex], { format: HDR });
  const up = pipeline(UP, [emptyLayout, oneTex], { format: HDR, blend: additive });
  const composite = pipeline(COMPOSITE, [uniformLayout, twoTex], { format });

  const uniforms = device.createBuffer({ size: UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const uniformGroup = device.createBindGroup({ layout: uniformLayout, entries: [{ binding: 0, resource: { buffer: uniforms } }] });
  const emptyGroup = device.createBindGroup({ layout: emptyLayout, entries: [] });
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

  let instances = null, lineBuffer = null, lineCount = 0;
  let scene = null, mips = [], groups = null;

  const target = (w, h) => device.createTexture({
    size: [Math.max(1, w), Math.max(1, h)], format: HDR,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }).createView();
  const bind = (layout, ...views) => device.createBindGroup({ layout, entries: [
    { binding: 0, resource: sampler }, ...views.map((v, i) => ({ binding: i + 1, resource: v }))] });

  return {
    kind: 'WebGPU',
    maxPx: 4096,
    resize(w, h) {
      canvas.width = w; canvas.height = h;
      scene = target(w, h);
      mips = Array.from({ length: MIPS }, (_, i) => target(w >> (i + 1), h >> (i + 1)));
      groups = {
        down: mips.map((_, i) => bind(oneTex, i ? mips[i - 1] : scene)),
        up: mips.map((m) => bind(oneTex, m)),
        composite: bind(twoTex, scene, mips[0]),
      };
    },
    allocate(count) {
      instances = device.createBuffer({ size: count * STRIDE, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    },
    upload(buf, first, count) {
      device.queue.writeBuffer(instances, first * STRIDE, buf, first * STRIDE, count * STRIDE);
    },
    setLines(points) { // line segments: Float32Array of x, y, z, t per end point, or null
      lineBuffer?.destroy();
      lineBuffer = null;
      lineCount = points ? points.length / 4 : 0;
      if (lineCount < 2) { lineCount = 0; return; }
      lineBuffer = device.createBuffer({ size: points.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(lineBuffer, 0, points);
    },
    render(u, draw) { // u: Float32Array(UNIFORM_FLOATS); draw: { stars, ringFirst, rings }
      device.queue.writeBuffer(uniforms, 0, u);
      const enc = device.createCommandEncoder();
      const pass = (view, load = 'clear') => enc.beginRenderPass({ colorAttachments: [
        { view, loadOp: load, storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });

      let p = pass(scene);
      p.setBindGroup(0, uniformGroup);
      if (instances) {
        p.setPipeline(stars);
        p.setVertexBuffer(0, instances);
        if (draw.rings) p.draw(4, draw.rings, 0, draw.ringFirst);
        if (draw.stars) p.draw(4, draw.stars, 0, 0);
      }
      if (lineCount) {
        p.setPipeline(lines);
        p.setVertexBuffer(0, lineBuffer);
        p.draw(lineCount);
      }
      p.end();

      for (let i = 0; i < MIPS; i++) {
        p = pass(mips[i]);
        p.setPipeline(down); p.setBindGroup(0, emptyGroup); p.setBindGroup(1, groups.down[i]); p.draw(3); p.end();
      }
      for (let i = MIPS - 1; i > 0; i--) {
        p = pass(mips[i - 1], 'load');
        p.setPipeline(up); p.setBindGroup(0, emptyGroup); p.setBindGroup(1, groups.up[i]); p.draw(3); p.end();
      }
      p = pass(ctx.getCurrentTexture().createView());
      p.setPipeline(composite); p.setBindGroup(0, uniformGroup); p.setBindGroup(1, groups.composite); p.draw(3); p.end();
      device.queue.submit([enc.finish()]);
    },
  };
}
