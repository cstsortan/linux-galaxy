// Free-flight camera: keyboard, mouse, trackpad and touch, plus eased flights for tours.

const FOV = 55 * Math.PI / 180;
const NEAR = 0.3, FAR = 30000;
const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const lerp = (a, b, k) => a + (b - a) * k;
const ease = (k) => k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;

export class Camera {
  constructor(el, { reducedMotion = false } = {}) {
    this.el = el;
    this.reducedMotion = reducedMotion;
    this.pos = [0, 900, 1500];
    this.yaw = 0;
    this.pitch = -0.5;
    this.fov = FOV;
    this.vel = [0, 0, 0];
    this.push = [0, 0, 0];      // pending dolly/pan movement, eased out over a few frames
    this.keys = new Set();
    this.flight = null;
    this.orbit = null;
    this.onUser = () => {};     // the person took the controls
    this.onClick = () => {};    // a press that did not turn into a drag
    this.viewProj = new Float32Array(16);
    this.shift = 0;             // slides the picture up, in half-viewport heights, to clear a panel below
    this.bind();
  }

  get tanHalf() { return Math.tan(this.fov / 2); }
  basis() {
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch), cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const f = [sy * cp, sp, -cy * cp], r = [cy, 0, sy];
    return { f, r, u: [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]] };
  }
  // Direction through a point of the viewport, in CSS pixels.
  ray(x, y) {
    const { f, r, u } = this.basis(), w = this.el.clientWidth, h = this.el.clientHeight, t = this.tanHalf;
    const d = add(add(f, r, (2 * x / w - 1) * t * w / h), u, (1 - 2 * y / h - this.shift) * t);
    const l = len(d);
    return [d[0] / l, d[1] / l, d[2] / l];
  }
  static aim(pos, target) {
    const d = sub(target, pos), l = len(d) || 1;
    return { yaw: Math.atan2(d[0], -d[2]), pitch: Math.asin(Math.max(-1, Math.min(1, d[1] / l))) };
  }

  matrices(aspect) {
    const { f, r, u } = this.basis(), p = this.pos, m = this.viewProj;
    const fy = 1 / this.tanHalf, fx = fy / aspect, a = FAR / (NEAR - FAR), b = NEAR * FAR / (NEAR - FAR);
    const dot = (v) => -(v[0] * p[0] + v[1] * p[1] + v[2] * p[2]);
    // proj * view, column-major; clip.w is distance along the view direction.
    for (let c = 0; c < 3; c++) {
      m[c * 4] = fx * r[c]; m[c * 4 + 1] = fy * u[c] + this.shift * f[c]; m[c * 4 + 2] = -a * f[c]; m[c * 4 + 3] = f[c];
    }
    m[12] = fx * dot(r); m[13] = fy * dot(u) + this.shift * dot(f); m[14] = -a * dot(f) + b; m[15] = dot(f);
    return { f, r, u };
  }
  // World point -> CSS pixels and depth; depth <= 0 is behind the camera.
  project(p, out = [0, 0, 0]) {
    const m = this.viewProj, w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    out[0] = ((m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w * 0.5 + 0.5) * this.el.clientWidth;
    out[1] = (0.5 - (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w * 0.5) * this.el.clientHeight;
    out[2] = w;
    return out;
  }

  // What the camera is looking at: where the view ray meets the disc, or a point some way ahead.
  focus() {
    const { f } = this.basis(), p = this.pos;
    const reach = f[1] * p[1] < 0 ? Math.min(3000, -p[1] / f[1]) : 300;
    return add(p, f, reach);
  }
  // Eased flight to a pose that looks at `target` from `pos`. The gaze slides from the current
  // focus to the target, so the subject stays framed; a long hop lifts off the disc on the way.
  flyTo(pos, target, seconds = 4) {
    this.orbit = null;
    this.vel = [0, 0, 0];
    this.push = [0, 0, 0];
    if (this.reducedMotion || seconds <= 0) {
      Object.assign(this, { pos: [...pos], flight: null }, Camera.aim(pos, target));
      return;
    }
    const lift = Math.min(260, len(sub(pos, this.pos)) * 0.18);
    this.flight = { from: [...this.pos], look: this.focus(), to: pos, target, t: 0, seconds, lift };
  }
  startOrbit(radius, height, speed = 0.02) {
    this.orbit = { radius, height, speed, angle: Math.atan2(this.pos[0], this.pos[2]) };
  }
  release() {
    if (this.flight || this.orbit) { this.flight = null; this.orbit = null; }
    this.onUser();
  }

  update(dt) {
    if (this.flight) {
      const fl = this.flight;
      fl.t = Math.min(1, fl.t + dt / fl.seconds);
      const k = ease(fl.t);
      this.pos = fl.from.map((v, i) => lerp(v, fl.to[i], k));
      this.pos[1] += Math.sin(Math.PI * k) * fl.lift;
      Object.assign(this, Camera.aim(this.pos, fl.look.map((v, i) => lerp(v, fl.target[i], k))));
      if (fl.t >= 1) this.flight = null;
      return;
    }
    if (this.orbit) {
      const o = this.orbit;
      o.angle += dt * o.speed;
      this.pos = [Math.sin(o.angle) * o.radius, o.height, Math.cos(o.angle) * o.radius];
      Object.assign(this, Camera.aim(this.pos, [Math.sin(o.angle) * 150, -40, Math.cos(o.angle) * 150])); // as the overview does
      return;
    }
    const { f, r } = this.basis(), k = this.keys;
    const axis = (pos, neg) => (pos.some((c) => k.has(c)) ? 1 : 0) - (neg.some((c) => k.has(c)) ? 1 : 0);
    const fwd = axis(['KeyW', 'ArrowUp'], ['KeyS', 'ArrowDown']);
    const side = axis(['KeyD', 'ArrowRight'], ['KeyA', 'ArrowLeft']);
    const rise = axis(['KeyE', 'Space'], ['KeyQ', 'KeyC']);
    // Cruise faster the further you are from the disc, so both the overview and a single arm feel right.
    const away = Math.max(Math.abs(this.pos[1]), Math.hypot(this.pos[0], this.pos[2]) - 1000, 0);
    const speed = (22 + 0.75 * away) * (k.has('ShiftLeft') || k.has('ShiftRight') ? 4 : 1);
    const want = add(add([0, rise * speed, 0], f, fwd * speed), r, side * speed);
    const blend = 1 - Math.exp(-dt * 6);
    this.vel = this.vel.map((v, i) => lerp(v, want[i], blend));
    const step = 1 - Math.exp(-dt * 10);
    this.pos = this.pos.map((v, i) => v + this.vel[i] * dt + this.push[i] * step);
    this.push = this.push.map((v) => v * (1 - step));
    const far = len(this.pos);
    if (far > 6000) this.pos = this.pos.map((v) => v * 6000 / far);
  }

  // Move along a view ray by a fraction of the distance to what lies under it (the disc, if it is in view).
  dolly(dir, fraction) {
    const p = this.pos;
    let reach = dir[1] * p[1] < 0 ? -p[1] / dir[1] : len(p);
    reach = Math.max(12, Math.min(4000, reach));
    this.push = add(this.push, dir, reach * fraction);
  }

  bind() {
    const el = this.el, pointers = new Map();
    let moved = 0, pinch = 0, mid = null;
    const span = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    const centre = () => { const [a, b] = [...pointers.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };

    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved = 0;
      if (pointers.size === 2) { pinch = span(); mid = centre(); }
    });
    el.addEventListener('pointermove', (e) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      moved += Math.abs(dx) + Math.abs(dy);
      if (moved < 4) return;
      this.release();
      if (pointers.size === 1) { // grab the sky and drag it
        const k = this.fov / el.clientHeight;
        this.yaw -= dx * k;
        this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch + dy * k));
      } else if (pointers.size === 2) { // pinch to fly forward or back, two fingers to slide
        const s = span(), c = centre(), { r, u } = this.basis();
        this.dolly(this.ray(c.x, c.y), 1 - pinch / s);
        const reach = Math.max(12, Math.abs(this.pos[1])) * 2 * this.tanHalf / el.clientHeight;
        this.pos = add(add(this.pos, r, -(c.x - mid.x) * reach), u, (c.y - mid.y) * reach);
        pinch = s; mid = c;
      }
    });
    const up = (e) => {
      if (!pointers.delete(e.pointerId)) return;
      if (moved < 4 && e.type === 'pointerup' && pointers.size === 0) this.onClick(e);
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.release();
      const rect = el.getBoundingClientRect();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1) * (e.ctrlKey ? 4 : 1); // ctrl = trackpad pinch
      this.dolly(this.ray(e.clientX - rect.left, e.clientY - rect.top), 1 - Math.pow(2, delta / 500));
    }, { passive: false });

    const flying = /^(Key[WASDQEC]|Arrow(Up|Down|Left|Right)|Space|Shift(Left|Right))$/;
    addEventListener('keydown', (e) => {
      if (!flying.test(e.code) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target.closest?.('input, textarea, select')) return;
      if (/^(Space|Arrow)/.test(e.code) && e.target.closest?.('button, a, [role=slider]')) return; // their own keys
      e.preventDefault();
      this.keys.add(e.code);
      if (!e.code.startsWith('Shift')) this.release();
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());
  }
}
