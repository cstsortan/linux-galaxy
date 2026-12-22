import { Galaxy, R, FLAG_MERGE } from './galaxy.js';
import { Camera } from './camera.js';
import { createWebGPU, UNIFORM_FLOATS } from './webgpu.js';
import { createWebGL2 } from './webgl2.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DATA = 'data';
const COMMIT_URL = 'https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=';
const PLAY_SECONDS = 50;   // the whole history, at the play button's pace
const INTRO_SECONDS = 15;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const num = (n) => n.toLocaleString('en-US');
// Counts an action by name with the visit counter loaded in index.html. Nothing happens if that script was blocked.
const track = (name) => window.umami?.track(name);
const date = (ts, opts) => new Date(ts * 1000).toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts });
const monthYear = (ts) => date(ts, { month: 'long', year: 'numeric' });
const fullDate = (ts) => date(ts, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;
const ordinal = (n) => num(n) + (['th', 'st', 'nd', 'rd'][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10] ?? 'th');
const fold = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

// Matches the palettes in the shaders.
const KIND_KEYS = [['New feature', '#4debff'], ['Fix', '#ffad3d'], ['Revert', '#ff3b2e'], ['Other change', '#8097e6'], ['Merge', '#7550b8']];
const ARM_COLOURS = ['#73a8ff', '#ff8f5c', '#6bebbd', '#fad65c', '#eb85f0', '#8ff575', '#fffae6', '#9eccdb', '#a894ff', '#ff6138', '#80709e'];
const KIND_ORDER = [1, 2, 3, 0]; // data kinds in legend order: feature, fix, revert, other

function fail(title, body) {
  $('fail-title').textContent = title;
  $('fail-body').innerHTML = body;
  $('fail').hidden = false;
  $('intro').hidden = true;
}

async function boot() {
  let index, authors;
  try {
    [index, authors] = await Promise.all(['index.json', 'authors.json'].map(async (f) => {
      const res = await fetch(`${DATA}/${f}`);
      if (!res.ok) throw new Error(res.status);
      return res.json();
    }));
  } catch {
    return fail('The galaxy has no stars yet', 'The dataset has not been built. Run <code>make data</code> in the project folder, then reload this page.');
  }
  const canvas = $('sky');
  const renderer = (params.get('renderer') !== 'webgl2' && await createWebGPU(canvas).catch(() => null)) || createWebGL2(canvas);
  if (!renderer) {
    return fail('This browser cannot draw the galaxy', 'It needs WebGPU or WebGL 2. A current Chrome, Edge, Safari or Firefox has one of them.');
  }
  start(index, authors, canvas, renderer);
}

function start(index, authors, canvas, renderer) {
  const galaxy = new Galaxy(index, DATA);
  const camera = new Camera(canvas, { reducedMotion });
  const stats = index.stats, arms = index.arms;
  const u = new Float32Array(UNIFORM_FLOATS);
  const state = {
    now: galaxy.t0, playing: false, clock: null,
    sel: -1, star: -1, tour: -1, colourBySubsystem: false, rings: true,
    lineAlpha: 0, scale: 1, intro: false,
  };
  const armStart = new Float64Array(arms.length); // first commit time per arm, for labels

  $('tagline').textContent = `${num(stats.commits)} commits by ${num(stats.authors)} developers, ${monthYear(stats.first)} to ${monthYear(stats.last)}`;
  $('about').textContent = `Drawing ${num(stats.commits)} stars with ${renderer.kind}. Each star is one commit to torvalds/linux, `
    + `read from git history up to ${fullDate(stats.last)} (commit ${stats.head.slice(0, 12)}). Developer names follow the kernel's `
    + 'own .mailmap. No email addresses are stored.';

  // ---- time -------------------------------------------------------------------------------
  const loadedUntil = () => galaxy.loaded >= galaxy.n ? galaxy.t1 : galaxy.loaded ? galaxy.ts[galaxy.loaded - 1] : galaxy.t0;
  const setNow = (ts) => { state.now = clamp(ts, galaxy.t0, loadedUntil()); };
  function setPlaying(on) {
    state.playing = on;
    $('play-icon').setAttribute('d', on ? 'M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z' : 'M4 2.5v11l9-5.5z');
    $('play').setAttribute('aria-label', on ? 'Pause history' : 'Play history from here');
  }
  function moveClock(to, seconds, done) { // ease the playhead to a moment
    setPlaying(false);
    if (reducedMotion || seconds <= 0) { state.clock = null; setNow(to); done?.(); return; }
    state.clock = { from: state.now, to, t: 0, seconds, done };
  }
  $('play').onclick = () => {
    state.clock = null;
    if (!state.playing && state.now >= galaxy.t1) setNow(galaxy.t0);
    setPlaying(!state.playing);
    if (state.playing) track('play-pressed');
  };

  // ---- overview and intro -----------------------------------------------------------------
  function overview() {
    const aspect = canvas.clientWidth / canvas.clientHeight;
    const dist = Math.max(1850, 1240 / (camera.tanHalf * aspect));
    return [0, dist * 0.56, dist * 0.83];
  }
  const LOOK = [0, -40, 150]; // aim a little this side of the core, so the disc clears the timeline
  const goHome = (seconds = 2.6) => camera.flyTo(overview(), LOOK, seconds);
  function endIntro() {
    if (!state.intro) return;
    state.intro = false;
    document.body.classList.remove('booting', 'intro');
  }
  camera.onUser = endIntro;

  // ---- picking ----------------------------------------------------------------------------
  // Nearest visible star to a point of the viewport. Brute force over the visible range:
  // a few milliseconds for 1.5 million stars, and only run on click or when the pointer rests.
  const dirName = (d) => ({ '(top level)': 'the top level of the tree', '(empty)': 'no files' }[d.name] ?? d.name);
  function pick(x, y) {
    const m = camera.viewProj, f = galaxy.f32, n = galaxy.countAt(state.now);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const cx = 2 * x / w - 1, cy = 1 - 2 * y / h, pxScale = h / (2 * camera.tanHalf);
    let best = -1, bestScore = Infinity;
    for (let i = 0, o = 0; i < n; i++, o += 5) {
      const X = f[o], Y = f[o + 1], Z = f[o + 2];
      const cw = m[3] * X + m[7] * Y + m[11] * Z + m[15];
      if (cw < 0.3) continue;
      const dx = ((m[0] * X + m[4] * Y + m[8] * Z + m[12]) / cw - cx) * w * 0.5;
      if (dx > 40 || dx < -40) continue;
      const dy = ((m[1] * X + m[5] * Y + m[9] * Z + m[13]) / cw - cy) * h * 0.5;
      if (dy > 40 || dy < -40) continue;
      const mag = galaxy.size[i] / 255;
      const reach = Math.min(34, Math.max(3, (0.55 + 3.4 * mag * mag) * pxScale / cw * 0.4)) + 6;
      const d = Math.hypot(dx, dy);
      if (d > reach) continue;
      const score = d / reach + (state.sel >= 0 && galaxy.author[i] !== state.sel ? 10 : 0);
      if (score < bestScore) { bestScore = score; best = i; }
    }
    return best;
  }

  // ---- commit inspector -------------------------------------------------------------------
  const where = (i) => {
    const d = index.dirs[galaxy.dir[i]];
    return galaxy.flags[i] & FLAG_MERGE ? 'a merge, in the disc between the arms' : `${dirName(d)}, in the ${arms[d.arm].name} arm`;
  };
  function shortstat(d) {
    if (!d.files) return 'No changes of its own';
    const parts = [`${plural(d.files, 'file')} changed`];
    if (d.added) parts.push(`${plural(d.added, 'insertion')}(+)`);
    if (d.removed) parts.push(`${plural(d.removed, 'deletion')}(-)`);
    return parts.join(', ');
  }
  async function inspect(i) {
    state.star = i;
    const name = authors.names[galaxy.author[i]], when = fullDate(galaxy.ts[i]);
    const render = (d) => {
      $('commit-text').replaceChildren(
        el('span', { className: 'dim' }, 'commit '), d ? d.hash : '…', '\n',
        el('span', { className: 'dim' }, 'Author: '), name, '\n',
        el('span', { className: 'dim' }, 'Date:   '), when, '\n\n',
        el('span', { className: 'subject' }, '    ' + (d ? d.subject : '…')), '\n\n',
        el('span', { className: 'dim' }, ' ' + (d ? shortstat(d) : '…') + '\n ' + where(i)));
      if (d) $('commit-link').href = COMMIT_URL + d.hash;
    };
    render(null);
    $('commit-link').removeAttribute('href');
    $('commit').hidden = false;
    try {
      const d = await galaxy.detail(i);
      if (state.star === i) render(d);
    } catch {
      if (state.star === i) $('commit-text').append('\n\n The details for this year could not be loaded.');
    }
  }
  function closeCommit() { state.star = -1; $('commit').hidden = true; }
  function flyToStar(i, seconds = 3) {
    const p = galaxy.pos(i), rad = Math.hypot(p[0], p[2]) || 1, out = [p[0] / rad, 0, p[2] / rad];
    const d = 26 + rad * 0.03;
    camera.flyTo([p[0] + out[0] * d, p[1] + d * 0.5, p[2] + out[2] * d], [p[0], p[1], p[2]], seconds);
  }
  $('commit-close').onclick = closeCommit;
  $('commit-fly').onclick = () => { if (state.star >= 0) flyToStar(state.star); };
  $('commit-author').onclick = () => { if (state.star >= 0) selectAuthor(galaxy.author[state.star]); };
  camera.onClick = (e) => {
    const rect = canvas.getBoundingClientRect(), i = pick(e.clientX - rect.left, e.clientY - rect.top);
    if (i >= 0) { inspect(i); track('star-clicked'); } else closeCommit();
  };
  canvas.addEventListener('dblclick', (e) => {
    const rect = canvas.getBoundingClientRect(), i = pick(e.clientX - rect.left, e.clientY - rect.top);
    if (i >= 0) flyToStar(i, 2.2);
  });

  // Resting the pointer on a star names it.
  let hoverTimer = 0;
  const hover = $('hover');
  canvas.addEventListener('pointermove', (e) => {
    clearTimeout(hoverTimer);
    hover.hidden = true;
    canvas.style.cursor = '';
    if (e.pointerType === 'touch' || e.buttons) return;
    const rect = canvas.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top;
    hoverTimer = setTimeout(() => {
      const i = pick(x, y);
      if (i < 0) return;
      hover.textContent = `${authors.names[galaxy.author[i]]}, ${monthYear(galaxy.ts[i])}`;
      hover.style.transform = `translate(${Math.min(x + 14, rect.width - 240)}px, ${y + 16}px)`;
      hover.hidden = false;
      canvas.style.cursor = 'pointer';
    }, 90);
  });
  canvas.addEventListener('pointerleave', () => { clearTimeout(hoverTimer); hover.hidden = true; });

  // ---- developers -------------------------------------------------------------------------
  let devStars = null;
  function selectAuthor(id, { fly = true } = {}) {
    state.sel = id;
    history.replaceState(null, '', id < 0 ? location.pathname + location.search : '#dev=' + encodeURIComponent(authors.names[id]));
    if (id < 0) {
      renderer.setLines(null);
      $('developer').hidden = true;
      devStars = null;
      return;
    }
    if (state.tour >= 0) endTour(false);
    const mine = [], dirs = new Map(), kinds = [0, 0, 0, 0];
    let merges = 0;
    for (let i = 0; i < galaxy.loaded; i++) {
      if (galaxy.author[i] !== id) continue;
      mine.push(i);
      if (galaxy.flags[i] & FLAG_MERGE) { merges++; continue; }
      kinds[galaxy.flags[i] & 3]++;
      dirs.set(galaxy.dir[i], (dirs.get(galaxy.dir[i]) ?? 0) + 1);
    }
    devStars = mine;
    // The constellation: this developer's own changes, joined in the order they were made along
    // each arm. Joining across arms would bury a prolific developer under chords through the core.
    const own = mine.filter((i) => !(galaxy.flags[i] & FLAG_MERGE));
    const segments = [], lastInArm = new Map();
    for (const i of own) {
      const arm = galaxy.dirArm[galaxy.dir[i]], prev = lastInArm.get(arm);
      if (prev !== undefined) segments.push(prev, i);
      lastInArm.set(arm, i);
    }
    const line = new Float32Array(segments.length * 4);
    segments.forEach((i, k) => line.set(galaxy.f32.subarray(i * 5, i * 5 + 4), k * 4));
    renderer.setLines(line);
    state.lineAlpha = clamp(7 / Math.sqrt(own.length || 1), 0.06, 0.6);

    const name = authors.names[id], first = galaxy.ts[mine[0]], last = galaxy.ts[mine[mine.length - 1]];
    $('dev-name').textContent = name;
    $('dev-summary').textContent = `${plural(mine.length, 'commit')}, ${monthYear(first) === monthYear(last) ? 'in ' + monthYear(first) : `from ${monthYear(first)} to ${monthYear(last)}`}. `
      + (id ? `The ${ordinal(id + 1)} most of ${num(stats.authors)} developers.` : `More than any other of ${num(stats.authors)} developers.`);
    const top = [...dirs].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => dirName(index.dirs[d]));
    $('dev-where').textContent = top.length ? `Mostly in ${top.length > 1 ? top.slice(0, -1).join(', ') + ' and ' : ''}${top.at(-1)}.` : 'Merges only.';
    const counts = [...KIND_ORDER.map((k) => kinds[k]), merges];
    $('dev-kinds').replaceChildren(...counts.map((n, k) => el('i', { style: `flex:${n};background:${KIND_KEYS[k][1]}`, hidden: !n })));
    $('dev-kinds').setAttribute('aria-label', counts.map((n, k) => `${num(n)} ${['features', 'fixes', 'reverts', 'other changes', 'merges'][k]}`).join(', '));
    $('developer').hidden = false;

    moveClock(galaxy.t1, 1.6);
    if (!fly) return;
    // Frame the constellation: stand outside its centre of mass and above the disc.
    const pts = own.length ? own : mine, c = [0, 0, 0];
    for (const i of pts) { const p = galaxy.pos(i); c[0] += p[0] / pts.length; c[2] += p[2] / pts.length; }
    let spread = 0;
    for (const i of pts) { const p = galaxy.pos(i); spread += ((p[0] - c[0]) ** 2 + (p[2] - c[2]) ** 2) / pts.length; }
    const dist = clamp(Math.sqrt(spread) * 2.7 + 80, 90, overview()[2] * 1.16);
    const rad = Math.hypot(c[0], c[2]), out = rad > 40 ? [c[0] / rad, 0, c[2] / rad] : [0, 0, 1];
    camera.flyTo([c[0] + out[0] * dist * 0.62, dist * 0.72, c[2] + out[2] * dist * 0.62], [c[0], 0, c[2]], 3.2);
  }
  const devJump = (pickStar) => () => { if (devStars?.length) { const i = pickStar(devStars); inspect(i); flyToStar(i); } };
  $('dev-first').onclick = devJump((s) => s[0]);
  $('dev-last').onclick = devJump((s) => s[s.length - 1]);
  $('dev-clear').onclick = () => selectAuthor(-1);
  $('dev-link').onclick = async () => {
    await navigator.clipboard.writeText(location.href);
    $('dev-link').textContent = 'Link copied';
    setTimeout(() => { $('dev-link').textContent = 'Copy link'; }, 2000);
  };

  // Search: every name the history knows, matched without accents or case.
  const q = $('q'), hits = $('hits');
  let folded = null, active = -1, found = [];
  function showHits() {
    folded ??= authors.names.map(fold);
    const needle = fold(q.value.trim());
    found = [];
    if (needle) {
      const starts = [], inside = [];
      for (let i = 0; i < folded.length && starts.length < 8; i++) { // names are sorted by commit count
        const at = folded[i].indexOf(needle);
        if (at === 0) starts.push(i); else if (at > 0 && inside.length < 8) inside.push(i);
      }
      found = [...starts, ...inside].slice(0, 8);
    }
    active = found.length ? 0 : -1;
    hits.replaceChildren(...(found.length || !needle
      ? found.map((id, k) => el('li', { role: 'option', id: 'hit' + k, onclick: () => choose(id) },
        authors.names[id], el('span', {}, plural(authors.commits[id], 'commit'))))
      : [el('li', { className: 'none' }, 'No developer by that name in this history.')]));
    hits.hidden = !needle;
    q.setAttribute('aria-expanded', String(!!needle));
    mark();
  }
  function mark() {
    [...hits.children].forEach((li, k) => li.setAttribute('aria-selected', String(k === active)));
    if (active >= 0) q.setAttribute('aria-activedescendant', 'hit' + active); else q.removeAttribute('aria-activedescendant');
  }
  function choose(id) {
    q.value = authors.names[id];
    hits.hidden = true;
    q.setAttribute('aria-expanded', 'false');
    q.blur();
    endIntro();
    selectAuthor(id);
    track('developer-searched'); // the name of the event only, never who was looked for
  }
  q.addEventListener('input', showHits);
  q.addEventListener('focus', () => { if (q.value) showHits(); });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (found.length) { active = (active + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length; mark(); }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (active >= 0) choose(found[active]);
    } else if (e.key === 'Escape') { hits.hidden = true; q.blur(); }
  });
  $('finder').addEventListener('submit', (e) => e.preventDefault());
  addEventListener('pointerdown', (e) => { if (!e.target.closest('#finder')) hits.hidden = true; });

  // ---- tour -------------------------------------------------------------------------------
  const stops = index.tours;
  function goStop(k) {
    const s = stops[k], p = galaxy.pos(s.index);
    state.tour = k;
    if (state.sel >= 0) selectAuthor(-1);
    closeCommit();
    state.star = s.index; // the reticle marks the star; the tour plate tells its story
    const rad = Math.hypot(p[0], p[2]), out = rad > 1 ? [p[0] / rad, 0, p[2] / rad] : [0, 0, 1];
    const d = 58 + rad * 0.17;
    // Stand just outside the star and above it, looking back over it toward the core.
    camera.flyTo([p[0] + out[0] * d * 0.85, p[1] + d * 0.5, p[2] + out[2] * d * 0.85],
      [p[0] - out[0] * d * 0.3, p[1], p[2] - out[2] * d * 0.3], 5.5);
    moveClock(s.t + (s.linger ?? 0), 5.5); // linger: seconds past the commit, to let what followed it appear
    $('tour-when').textContent = `${fullDate(s.t)}. Moment ${k + 1} of ${stops.length}`;
    $('tour-title').textContent = s.title;
    $('tour-body').textContent = s.body;
    $('tour-commit').replaceChildren(
      el('button', { type: 'button', onclick: () => inspect(s.index) }, `commit ${s.hash.slice(0, 12)}`), ` by ${s.author}`);
    $('tour-prev').disabled = k === 0;
    $('tour-next').textContent = k === stops.length - 1 ? 'Finish the tour' : 'Next moment';
    $('tour-end').hidden = k === stops.length - 1;
    $('tour').hidden = false;
    document.body.classList.add('touring');
    endIntro();
  }
  function endTour(home = true) {
    state.tour = -1;
    $('tour').hidden = true;
    document.body.classList.remove('touring');
    closeCommit();
    if (home) { goHome(4); moveClock(galaxy.t1, 4); }
  }
  $('tour-start').onclick = () => goStop(0);
  $('tour-prev').onclick = () => goStop(state.tour - 1);
  $('tour-next').onclick = () => (state.tour < stops.length - 1 ? goStop(state.tour + 1) : endTour());
  $('tour-end').onclick = () => endTour();
  $('moments').replaceChildren(...stops.map((s, k) => el('button', {
    type: 'button', title: `${s.title}, ${monthYear(s.t)}`, onclick: () => goStop(k),
    style: `left:${galaxy.tOf(s.t) * 100}%`, ariaLabel: `Tour moment: ${s.title}, ${monthYear(s.t)}`,
  })));

  // ---- legend and switches ----------------------------------------------------------------
  function drawLegend() {
    const keys = state.colourBySubsystem ? arms.map((a, i) => [a.name, ARM_COLOURS[i]]).filter((_, i) => arms[i].n) : KIND_KEYS;
    $('legend-keys').replaceChildren(...keys.map(([name, colour]) => el('li', {}, el('i', { style: `background:${colour}` }), name)));
  }
  $('colour').onclick = () => {
    state.colourBySubsystem = !state.colourBySubsystem;
    $('colour').setAttribute('aria-pressed', String(state.colourBySubsystem));
    drawLegend();
  };
  $('rings').onclick = () => { state.rings = !state.rings; $('rings').setAttribute('aria-pressed', String(state.rings)); };
  $('home').onclick = () => { if (state.tour >= 0) endTour(false); goHome(); };
  $('help-open').onclick = () => $('help').showModal();
  drawLegend();

  // ---- timeline ---------------------------------------------------------------------------
  const spark = $('spark'), months = index.months;
  const monthTs = (k) => Date.UTC(Math.floor((months.first + k) / 12), (months.first + k) % 12, 1) / 1000;
  const peak = Math.max(...months.n);
  let sparkKey = '';
  function drawSpark() {
    const w = spark.clientWidth, h = spark.clientHeight, dpr = devicePixelRatio || 1;
    const head = galaxy.tOf(state.now) * w, key = `${w}|${h}|${head.toFixed(1)}`;
    if (key === sparkKey || !w) return;
    sparkKey = key;
    if (spark.width !== Math.round(w * dpr)) { spark.width = Math.round(w * dpr); spark.height = Math.round(h * dpr); }
    const g = spark.getContext('2d'), base = h - 15, top = 12;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    months.n.forEach((n, k) => { // commits per month
      const x0 = Math.max(0, galaxy.tOf(monthTs(k)) * w), x1 = Math.min(w, galaxy.tOf(monthTs(k + 1)) * w);
      const bar = Math.max(1, n / peak * (base - top));
      g.fillStyle = x0 < head ? 'rgba(239,231,211,.82)' : 'rgba(239,231,211,.2)';
      g.fillRect(x0, base - bar, Math.max(0.5, x1 - x0 - 0.5), bar);
    });
    g.font = '10px "Commit Mono", ui-monospace, monospace';
    g.fillStyle = 'rgba(160,156,170,1)';
    g.textAlign = 'center';
    for (let y = 2010; y * 12 < months.first + months.n.length; y += 5) {
      g.fillText(String(y), galaxy.tOf(Date.UTC(y, 0, 1) / 1000) * w, h - 3);
    }
    for (const r of index.releases) { // the x.0 releases
      if (!r.major) continue;
      const x = Math.round(galaxy.tOf(r.t) * w) + 0.5;
      g.fillStyle = 'rgba(143,204,242,.6)';
      g.fillRect(x, top - 2, 1, base - top + 2);
      g.fillStyle = 'rgba(143,204,242,.95)';
      g.fillText(r.v.slice(1), x, 8);
    }
    g.fillStyle = '#efe7d3';
    g.fillRect(Math.round(head) - 0.5, 0, 1.5, base + 3);
    $('date').textContent = monthYear(state.now);
    spark.setAttribute('aria-valuenow', String(Math.round(galaxy.tOf(state.now) * 1000)));
    spark.setAttribute('aria-valuetext', monthYear(state.now));
  }
  const scrub = (e) => {
    const rect = spark.getBoundingClientRect();
    state.clock = null;
    setPlaying(false);
    endIntro();
    setNow(galaxy.tsOf(clamp((e.clientX - rect.left) / rect.width, 0, 1)));
  };
  spark.addEventListener('pointerdown', (e) => { spark.setPointerCapture(e.pointerId); scrub(e); });
  spark.addEventListener('pointermove', (e) => { if (e.buttons) scrub(e); });
  spark.addEventListener('keydown', (e) => {
    const month = 2629800, step = { ArrowLeft: -month, ArrowRight: month, PageDown: -12 * month, PageUp: 12 * month }[e.key];
    if (!step && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    state.clock = null;
    setPlaying(false);
    setNow(e.key === 'Home' ? galaxy.t0 : e.key === 'End' ? galaxy.t1 : state.now + step);
  });

  // ---- labels in the sky ------------------------------------------------------------------
  const labels = $('labels');
  const armLabels = arms.map((a, i) => (a.id === 'merge' || !a.n ? null : labels.appendChild(el('span', { className: 'arm' }, a.name))));
  const ringLabels = galaxy.rings.map((r) => (r.major || r.v === 'v2.6.12' ? labels.appendChild(el('span', { className: 'ring' }, r.v.slice(1))) : null));
  const scratch = [0, 0, 0], boxes = [], chrome = ['masthead', 'finder', 'developer', 'commit', 'tour', 'legend', 'timeline'].map($);
  function place(node, p, visible) {
    const s = camera.project(p, scratch);
    let on = visible && s[2] > 1 && s[0] > -80 && s[0] < canvas.clientWidth + 80 && s[1] > -30 && s[1] < canvas.clientHeight + 30;
    if (on) { // a label gives way to one placed before it
      const x = s[0], y = s[1], w = node.offsetWidth / 2 + 5, h = node.offsetHeight / 2 + 2;
      on = !boxes.some((b) => Math.abs(b[0] - x) < b[2] + w && Math.abs(b[1] - y) < b[3] + h);
      if (on) boxes.push([x, y, w, h]);
    }
    node.style.opacity = on ? '' : '0';
    if (on) node.style.transform = `translate(${s[0].toFixed(1)}px, ${s[1].toFixed(1)}px) translate(-50%, -50%)`;
  }
  function drawLabels() {
    boxes.length = 0;
    for (const node of chrome) { // labels give way to the panels too
      const r = node.getBoundingClientRect();
      if (r.width) boxes.push([r.left + r.width / 2, r.top + r.height / 2, r.width / 2, r.height / 2]);
    }
    const rim = galaxy.t0 + (state.now - galaxy.t0) * 0.93, wide = galaxy.radius(state.now) > 140 && !state.intro;
    armLabels.forEach((node, i) => node && place(node, galaxy.armPoint(i, rim, 16), wide && armStart[i] && armStart[i] < rim));
    ringLabels.forEach((node, k) => {
      const r = galaxy.rings[k];
      if (node) place(node, [0, 4, -r.radius], state.rings && !state.intro && r.t <= state.now);
    });
    const ret = $('reticle');
    if (state.star >= 0 && galaxy.ts[state.star] <= state.now) {
      const s = camera.project(galaxy.pos(state.star), scratch);
      ret.hidden = s[2] <= 0.3;
      ret.style.transform = `translate(${s[0].toFixed(1)}px, ${s[1].toFixed(1)}px)`;
    } else ret.hidden = true;
  }

  // ---- frame ------------------------------------------------------------------------------
  let last = performance.now(), slow = 0, frames = 0, fpsAt = last, fps = 0;
  const narrow = matchMedia('(max-width: 760px)'), plates = ['commit', 'tour', 'developer'].map($);
  function frame(ms) {
    const raw = (ms - last) / 1000, dt = Math.min(0.05, raw);
    last = ms;
    if (state.clock) {
      const c = state.clock;
      c.t = Math.min(1, c.t + dt / c.seconds);
      const k = c.linear ? c.t : c.t < 0.5 ? 2 * c.t * c.t : 1 - Math.pow(-2 * c.t + 2, 2) / 2;
      setNow(c.from + (c.to - c.from) * k);
      if (c.t >= 1) { state.clock = null; c.done?.(); }
    } else if (state.playing) {
      setNow(state.now + galaxy.span / PLAY_SECONDS * dt);
      if (state.now >= galaxy.t1) setPlaying(false);
    }
    camera.update(dt);
    // On a narrow screen a panel covers the lower half: slide the picture up so its subject stays in view.
    let lift = 0;
    if (narrow.matches) {
      const top = plates.map((p) => p.getBoundingClientRect()).find((r) => r.height)?.top;
      if (top) lift = Math.max(0, 1 - (top + $('finder').getBoundingClientRect().bottom) / canvas.clientHeight);
    }
    camera.shift += (lift - camera.shift) * Math.min(1, dt * 4);

    const dpr = Math.min(devicePixelRatio || 1, 2) * state.scale;
    const w = Math.max(2, Math.round(canvas.clientWidth * dpr)), h = Math.max(2, Math.round(canvas.clientHeight * dpr));
    if (w !== canvas.width || h !== canvas.height) renderer.resize(w, h);
    const { f, r, u: up } = camera.matrices(w / h);
    const moving = state.playing || state.clock;
    u.set(camera.viewProj, 0);
    u.set(r, 16); u[19] = h / (2 * camera.tanHalf);
    u.set(up, 20); u[23] = galaxy.tOf(state.now);
    u.set(f, 24); u[27] = moving ? 0.0045 : 0.0006;
    u.set(camera.pos, 28); u[31] = state.sel;
    u[32] = w; u[33] = h; u[34] = camera.tanHalf; u[35] = (ms / 1000) % 64;
    u[36] = 1.0; u[37] = 0.85 * dpr; u[38] = 0.07; u[39] = state.lineAlpha;
    u[40] = 1; u[41] = Math.min(renderer.maxPx, 150 * dpr); u[42] = 0.22; u[43] = state.colourBySubsystem ? 1 : 0;
    renderer.render(u, {
      stars: galaxy.countAt(state.now), ringFirst: galaxy.n, rings: state.rings ? galaxy.ringCountAt(state.now) : 0,
    });
    drawLabels();
    drawSpark();

    // Hold 60 fps on slower GPUs by giving up resolution, never stars.
    frames++;
    if (raw < 0.1) slow = slow * 0.95 + (raw > 0.021 ? 0.05 : 0);
    if (slow > 0.6 && state.scale > 0.5 && !document.hidden && galaxy.loaded >= galaxy.n) { state.scale = Math.max(0.5, state.scale - 0.15); slow = 0; }
    if (ms - fpsAt > 1000) {
      fps = frames * 1000 / (ms - fpsAt); frames = 0; fpsAt = ms;
      if (!$('fps').hidden) $('fps').textContent = `${fps.toFixed(0)} fps, ${renderer.kind}, ${w}×${h}`;
    }
    requestAnimationFrame(frame);
  }

  // ---- go ---------------------------------------------------------------------------------
  $('fps').hidden = !params.has('fps');
  renderer.allocate(galaxy.n + galaxy.ringN);
  renderer.upload(galaxy.buf, galaxy.n, galaxy.ringN);
  const linked = decodeURIComponent((location.hash.match(/^#dev=(.*)$/) ?? [])[1] ?? '');
  const skipIntro = reducedMotion || params.get('intro') === '0' || linked;
  state.intro = true;
  document.body.classList.add('intro');
  camera.pos = [0, 24, 44];
  Object.assign(camera, Camera.aim(camera.pos, [0, 0, 0]));
  requestAnimationFrame(frame);

  galaxy.load((first, n) => {
    renderer.upload(galaxy.buf, first, n);
    for (let i = first; i < first + n; i++) { const a = galaxy.dirArm[galaxy.dir[i]]; if (!armStart[a]) armStart[a] = galaxy.ts[i]; }
    $('status').textContent = `Reading ${new Date(galaxy.ts[first] * 1000).getUTCFullYear()}`;
    if (skipIntro) setNow(galaxy.t1);
  }).then(() => {
    $('status').textContent = '';
    const id = linked ? authors.names.indexOf(linked) : -1;
    if (skipIntro) {
      camera.pos = overview();
      Object.assign(camera, Camera.aim(camera.pos, LOOK));
      setNow(galaxy.t1);
      endIntro();
      if (id >= 0) { q.value = linked; selectAuthor(id); }
    }
  }).catch((e) => fail('Part of the galaxy would not load', `${e.message}. Check that the data folder is complete, then reload.`));

  if (!skipIntro) {
    document.body.classList.remove('booting');
    setTimeout(() => $('intro').classList.add('gone'), 3600);
    camera.flyTo(overview(), LOOK, INTRO_SECONDS);
    state.clock = {
      from: galaxy.t0, to: galaxy.t1, t: 0, seconds: INTRO_SECONDS, linear: true,
      done: () => { // nobody took the controls: settle into a slow orbit
        if (state.intro) { const p = overview(); camera.flight = null; camera.pos = p; camera.startOrbit(p[2], p[1], 0.012); }
        endIntro();
      },
    };
  } else $('intro').classList.add('gone');

  window.__galaxy = { galaxy, camera, state, renderer, get fps() { return fps; }, selectAuthor, goStop, inspect, pick };
}

boot();
