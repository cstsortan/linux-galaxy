// Loads the dataset and lays every commit out as a star.
//
// Time runs outward: a commit's radius is its commit time, so the core is April 2005
// and the rim is today. Its angle is its subsystem (a spiral arm) and, inside the arm,
// its second-level directory (a strand). Height is noise that thickens toward the core.

export const R = 1000;          // galaxy radius in world units
export const STRIDE = 20;       // bytes per instance: f32 x, y, z, t; u32 packed
const TAU = Math.PI * 2;
const CORE = 0.015;             // radius of the very first commit, as a fraction of R
const TURNS = 0.8;              // how far an arm winds between core and rim
// Arms in drawing order around the disc, big and small interleaved so the disc stays balanced.
const ARM_ORDER = ['drivers', 'core', 'arch', 'sound', 'fs', 'docs', 'net', 'rust', 'tools', 'mm'];
export const FLAG_MERGE = 4;
export const KINDS = ['other', 'feature', 'fix', 'revert'];

export async function fetchBytes(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  let buf = await res.arrayBuffer();
  const head = new Uint8Array(buf, 0, 3);
  if (head[0] === 0x1f && head[1] === 0x8b && head[2] === 8) { // still gzipped: a plain static server did not decode it
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    buf = await new Response(stream).arrayBuffer();
  }
  return buf;
}

function hash(i, salt) {
  let x = Math.imul(i ^ Math.imul(salt, 0x9E3779B1), 0x85EBCA6B);
  x ^= x >>> 15; x = Math.imul(x, 0xC2B2AE35);
  x ^= x >>> 13; x = Math.imul(x, 0x27D4EB2F);
  x ^= x >>> 16;
  return ((x >>> 0) + 0.5) / 4294967296;
}
const gauss = (i, salt) => Math.sqrt(-2 * Math.log(hash(i, salt))) * Math.cos(TAU * hash(i, salt + 1));

export class Galaxy {
  constructor(index, base) {
    const s = index.stats;
    this.index = index;
    this.base = base;
    this.n = s.commits;
    this.t0 = s.first;
    this.t1 = s.last;
    this.span = Math.max(1, s.last - s.first);
    this.loaded = 0;
    this.ts = new Uint32Array(this.n);
    this.author = new Uint16Array(this.n);
    this.dir = new Uint16Array(this.n);
    this.size = new Uint8Array(this.n);
    this.flags = new Uint8Array(this.n);
    this.details = new Map();

    this.layoutArms();
    // Release rings are drawn with the star pipeline: a ring is a necklace of faint points.
    this.rings = index.releases.map((r) => {
      const radius = this.radius(r.t);
      return { ...r, radius, points: Math.max(48, Math.round(radius * TAU / (r.major ? 1.1 : 2.4))) };
    });
    this.ringN = this.rings.reduce((a, r) => a + r.points, 0);
    this.buf = new ArrayBuffer((this.n + this.ringN) * STRIDE);
    this.f32 = new Float32Array(this.buf);
    this.u32 = new Uint32Array(this.buf);
    let k = this.n;
    this.ringEnd = this.rings.map((r) => {
      for (let j = 0; j < r.points; j++, k++) {
        const a = TAU * j / r.points;
        this.f32.set([r.radius * Math.cos(a), 0, r.radius * Math.sin(a), this.tOf(r.t)], k * 5);
        this.u32[k * 5 + 4] = (r.major ? 255 : 90) | 1 << 11;
      }
      return k - this.n;
    });
  }

  tOf(ts) { return (ts - this.t0) / this.span; }
  tsOf(t) { return this.t0 + t * this.span; }
  radius(ts) { return R * (CORE + (1 - CORE) * this.tOf(ts)); }
  spiral(s) { return TAU * TURNS * Math.pow(s, 0.7); }
  // Centre line of an arm at a given time, for labels and camera framing.
  armPoint(arm, ts, lift = 0) {
    const r = this.radius(ts), a = this.armPhi[arm] + this.spiral(r / R);
    return [r * Math.cos(a), lift, r * Math.sin(a)];
  }

  layoutArms() {
    const { arms, dirs } = this.index;
    const order = ARM_ORDER.map((id) => arms.findIndex((a) => a.id === id)).filter((i) => i >= 0 && arms[i].n > 0);
    const weight = (i) => Math.pow(arms[i].n, 0.45);
    const total = order.reduce((a, i) => a + weight(i), 0);
    this.armPhi = new Float32Array(arms.length);
    this.armHalf = new Float32Array(arms.length);
    let cursor = 0;
    for (const i of order) {
      const slot = TAU * weight(i) / total;
      this.armPhi[i] = cursor + slot / 2;
      this.armHalf[i] = slot * 0.27;
      cursor += slot;
    }
    // Strands: the busiest directory runs down the middle of its arm, the rest alternate outward.
    this.dirArm = Uint8Array.from(dirs, (d) => d.arm);
    this.dirCenter = new Float32Array(dirs.length);
    this.dirSpread = new Float32Array(dirs.length);
    for (const arm of order) {
      const mine = dirs.map((d, i) => i).filter((i) => dirs[i].arm === arm); // already sorted by size
      let left = 0, right = 0;
      const width = (i) => Math.sqrt(dirs[i].n / arms[arm].n);
      mine.forEach((d, k) => {
        const w = width(d);
        if (k === 0) { left = -w / 2; right = w / 2; this.dirCenter[d] = 0; }
        else if (k & 1) { this.dirCenter[d] = right + w / 2; right += w; }
        else { this.dirCenter[d] = left - w / 2; left -= w; }
        this.dirSpread[d] = w / 2;
      });
      const norm = Math.max(right, -left) || 1;
      for (const d of mine) {
        this.dirCenter[d] /= norm;
        this.dirSpread[d] = Math.max(this.dirSpread[d] / norm, 0.035);
      }
    }
    this.mergeArm = arms.findIndex((a) => a.id === 'merge');
  }

  place(i) {
    const t = this.tOf(this.ts[i]);
    const s = CORE + (1 - CORE) * t;
    const d = this.dir[i], arm = this.dirArm[d], merge = this.flags[i] & FLAG_MERGE;
    // A patch series often lands within one second; a little scatter turns it from a spike into a cluster.
    const r = R * s + gauss(i, 11) * 2.2;
    // Merges touch no files of their own: they form the faint disc between the arms.
    const angle = arm === this.mergeArm
      ? TAU * hash(i, 23)
      : this.armPhi[arm] + this.spiral(s) + (this.dirCenter[d] + gauss(i, 31) * this.dirSpread[d]) * this.armHalf[arm] + gauss(i, 51) * 2.2 / r;
    const y = gauss(i, 41) * (4.5 + 9 * Math.exp(-s / 0.07)) * (merge ? 1.8 : 1);
    const o = i * 5;
    this.f32[o] = r * Math.cos(angle);
    this.f32[o + 1] = y;
    this.f32[o + 2] = r * Math.sin(angle);
    this.f32[o + 3] = t;
    this.u32[o + 4] = this.size[i] | (this.flags[i] & 7) << 8 | arm << 12 | this.author[i] << 16;
  }

  // Streams the year chunks in order; onChunk(first, count) fires as each range becomes drawable.
  async load(onChunk) {
    const pending = this.index.years.map((y) => fetchBytes(`${this.base}/${y.y}.bin.gz?v=${this.index.stats.build}`));
    for (const [k, y] of this.index.years.entries()) {
      const buf = await pending[k];
      const n = new Uint32Array(buf, 0, 1)[0];
      if (n !== y.n) throw new Error(`${y.y}: expected ${y.n} commits, chunk has ${n}`);
      this.ts.set(new Uint32Array(buf, 4, n), y.first);
      this.author.set(new Uint16Array(buf, 4 + 4 * n, n), y.first);
      this.dir.set(new Uint16Array(buf, 4 + 6 * n, n), y.first);
      this.size.set(new Uint8Array(buf, 4 + 8 * n, n), y.first);
      this.flags.set(new Uint8Array(buf, 4 + 9 * n, n), y.first);
      for (let i = y.first; i < y.first + n; i++) this.place(i);
      this.loaded = y.first + n;
      onChunk(y.first, n);
      await new Promise(requestAnimationFrame); // let a frame through between years
    }
  }

  // Number of loaded stars at or before a timestamp (stars are sorted by time).
  countAt(ts) {
    let lo = 0, hi = this.loaded;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.ts[mid] <= ts) lo = mid + 1; else hi = mid; }
    return lo;
  }
  ringCountAt(ts) {
    let k = 0;
    while (k < this.rings.length && this.rings[k].t <= ts) k++;
    return k ? this.ringEnd[k - 1] : 0;
  }
  pos(i) { return this.f32.subarray(i * 5, i * 5 + 3); }
  lines(i) { return Math.round(2 ** (this.size[i] / 11) - 1); } // approximate; exact counts live in the detail chunk

  // Hash, subject and exact line counts for one star, fetched per year on demand.
  async detail(i) {
    const years = this.index.years;
    let k = years.length - 1;
    while (years[k].first > i) k--;
    if (!this.details.has(k)) this.details.set(k, fetchBytes(`${this.base}/${years[k].y}.detail.gz?v=${this.index.stats.build}`));
    const buf = await this.details.get(k);
    const n = years[k].n, j = i - years[k].first;
    const hex = Array.from(new Uint8Array(buf, 4 + 8 * j, 8), (b) => b.toString(16).padStart(2, '0')).join('');
    const col = (c) => new Uint32Array(buf, 4 + 8 * n + 4 * n * c, n)[j];
    const off = new Uint32Array(buf, 4 + 20 * n, n + 1);
    const text = new Uint8Array(buf, 4 + 24 * n + 4);
    return {
      hash: hex, added: col(0), removed: col(1), files: col(2),
      subject: new TextDecoder().decode(text.subarray(off[j], off[j + 1])),
    };
  }
}
