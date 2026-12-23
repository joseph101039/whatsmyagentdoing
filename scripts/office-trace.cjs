// Records what the 3D office does during scripts/office-scenario.js (fixed
// clock, random numbers and sessions), so a change can be compared with the
// version before it.
// Usage: node scripts/office-trace.cjs <new dir> [scene …]     (record)
//        node scripts/office-trace.cjs --diff <dir a> <dir b>  (compare)
//        node scripts/office-trace.cjs --native <dir>          (compare the
//          rules AgentDeck's native renderer runs with a recording)
// Without scenes it records the built-in office and the four scene packs, and
// stops if one is not installed. OFFICE_HOUR=6 and OFFICE_DARK=1 record another
// time of day and the dark colours, OFFICE_SIZE=320x200 and OFFICE_SCALE=2
// another size and a screen with twice the pixels.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCENES = ['office', 'cafe', 'castle', 'pirate', 'station'];
const TOLERANCE = 1e-6;
const kind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

// First difference between two recordings, or null. Numbers may differ by
// TOLERANCE; everything else, structure included, must match.
function firstDifference(a, b, stats, at = '') {
  if (kind(a) !== kind(b)) return `${at}: ${JSON.stringify(a)} / ${JSON.stringify(b)}`;
  if (kind(a) === 'array' || kind(a) === 'object') {
    const keys = Object.keys(a);
    if (keys.join('\n') !== Object.keys(b).join('\n')) return `${at}: fields differ (${keys.length} / ${Object.keys(b).length}): ${keys.filter((k) => !(k in b)).concat(Object.keys(b).filter((k) => !(k in a))).slice(0, 5)}`;
    for (const k of keys) { const d = firstDifference(a[k], b[k], stats, `${at}.${k}`); if (d) return d; }
    return null;
  }
  stats.values++;
  if (kind(a) !== 'number') return a === b ? null : `${at}: ${JSON.stringify(a)} / ${JSON.stringify(b)}`;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return `${at}: not a finite number`;
  stats.gap = Math.max(stats.gap, Math.abs(a - b));
  return Math.abs(a - b) <= TOLERANCE ? null : `${at}: ${a} / ${b}`;
}

function diff(dirA, dirB) {
  const [ma, mb] = [dirA, dirB].map((d) => JSON.parse(fs.readFileSync(path.join(d, 'meta.json'), 'utf8')));
  const metaGap = firstDifference(ma, mb, { values: 0, gap: 0 });
  if (metaGap) throw new Error(`recorded differently, cannot compare${metaGap}`);
  let bad = 0;
  for (const scene of ma.scenes) {
    const [a, b] = [dirA, dirB].map((d) => JSON.parse(fs.readFileSync(path.join(d, `${scene}.json`), 'utf8')));
    const stats = { values: 0, gap: 0 };
    let found = firstDifference(a, b, stats, scene);
    if (!found && a.frames.length !== ma.frames) found = `${a.frames.length} frames, expected ${ma.frames}`;
    const pictures = ma.pictures.map((s) => `${scene}-${s}.png`).filter((f) => !fs.readFileSync(path.join(dirA, f)).equals(fs.readFileSync(path.join(dirB, f))));
    if (found || pictures.length) bad++;
    console.log(found ? 'DIFFERENT' : 'same     ', scene, `${a.frames.length} frames, ${stats.values} values, ${a.labels.length} labels, largest gap ${stats.gap};`,
      pictures.length ? `PICTURES DIFFER: ${pictures.join(' ')}` : `${ma.pictures.length} pictures identical`, found || '');
  }
  return bad ? 1 : 0;
}

// Runs in the page before anything else. Real time until the office has
// loaded, then only __set() moves the clock.
function fakeClock() {
  const RealDate = Date, now = performance.now.bind(performance), random = Math.random;
  let at = null, next = null, rules = null;
  window.__set = (ms) => { at = ms; };
  // The rules get random numbers of their own: three.js names every object it
  // makes with Math.random, which would shift whatever is drawn afterwards.
  window.__seed = (n, o) => {
    next = window.OfficeScenario.random(n);
    const own = window.OfficeScenario.random(n);
    for (const k of ['update', 'step']) {
      const f = o[k];
      o[k] = function (...a) { const was = rules; rules = own; try { return f.apply(this, a); } finally { rules = was; } };
    }
  };
  const wall = () => (at === null ? RealDate.now() : window.OfficeScenario.START + at);
  window.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(wall()); }
    static now() { return wall(); }
  };
  performance.now = () => (at === null ? now() : at);
  Math.random = () => (rules || next || random)();
}

async function record([scene, across, down]) {
  const S = window.OfficeScenario;
  const { Office3D } = await import('/office3d.js');
  if (office) office.destroy();
  window.__set(0);
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:0;top:0;z-index:99';
  box.style.width = `${across}px`; box.style.height = `${down}px`;
  document.body.append(box);
  const opts = { label: S.label };
  if (scene !== 'office') opts.scene = { ...(await fetch(`/scenes/${scene}/manifest.json`).then((r) => r.json())), base: `/scenes/${scene}/` };
  const o = new Office3D(box, opts);
  o.dead = true; // its own loop stops here; frames below are driven by hand
  o.delegatingLabel = S.delegatingLabel;
  for (let i = 0; !o.loaded; i++) { if (i > 1200 || o.loadError) throw new Error(o.loadError || 'load timed out'); await new Promise((r) => setTimeout(r, 50)); }
  await Promise.all(Object.values(window.OFFICE_AGENT_BADGES).map((b) => b.image.decode()));
  window.__seed(S.SEED, o);

  // Every label is recorded once more around (0, 0), so the same label at
  // another place on screen is the same recording.
  const pen = S.recorder(), probe = document.createElement('canvas').getContext('2d');
  const width = (font, t) => { probe.font = font; return probe.measureText(t).width; };
  const labels = [], known = new Map();
  let drawn = new Map();
  const bubble = o.bubble;
  o.bubble = function (p, at) {
    const real = this.ctx;
    pen.begin(width); this.ctx = pen;
    let r;
    try { r = bubble.call(this, p, { x: 0, y: 0, act: at.act }); } finally { this.ctx = real; }
    const one = { ops: pen.end(), boxes: r.boxes, y0: r.y0 }, text = JSON.stringify(one);
    if (!known.has(text)) { known.set(text, labels.length); labels.push(one); }
    drawn.set(p.key, [known.get(text), at.x, at.y]);
    return bubble.call(this, p, at);
  };

  const num = (v) => { if (!Number.isFinite(v)) throw new Error(`not a finite number in ${scene}`); return Math.round(v * 1e9) / 1e9; };
  const color = (m) => [m.emissive.getHex(), num(m.emissiveIntensity)];
  const rosters = S.rosters.slice(), mouse = S.mouse.slice(), frames = [], pictures = {}, seen = {};
  const count = (k) => { seen[k] = (seen[k] || 0) + 1; };
  for (let n = 0; n < S.SECONDS * S.FPS; n++) {
    const t = n / S.FPS;
    window.__set(1000 + Math.round(t * 1000));
    while (rosters.length && rosters[0][0] <= t) o.update(structuredClone(rosters.shift()[1]));
    while (mouse.length && mouse[0][0] <= t) Object.assign(o, mouse.shift()[1]);
    drawn = new Map();
    o.frame(performance.now());
    const people = {};
    for (const p of o.people.values()) {
      const a = o.actors.get(p.key), st = o.stateOf(p), yaw = o.facing(p, st), clip = a.current;
      // A clip the model lacks would be played as `idle` under the wanted name.
      if (!a.actions[clip]) throw new Error(`${scene}: no clip ${clip}`);
      people[p.key] = {
        mode: p.mode, desk: p.desk ? o.plan.desks.indexOf(p.desk) : -1, poi: p.poi ? o.plan.pois.indexOf(p.poi) : -1,
        path: p.path.map((q) => [num(q.x), num(q.y)]), pose: st.pose, act: st.act || '', clip, face: yaw == null ? null : num(yaw),
        at: [num(p.x), num(p.y)], turn: [num(a.obj.rotation.x), num(a.obj.rotation.y)], body: a.obj.position.toArray().map(num),
        cup: a.cup.visible, book: a.book.visible, label: drawn.get(p.key).map(num),
      };
      count(`clip ${clip}`); count(`pose ${st.pose}`); if (st.act) count(`act ${st.act}`);
      if (p.s.subagent && p.desk) count(`subagent desk ${o.plan.desks.indexOf(p.desk)}`);
    }
    const playing = ['pp', 'fb'].filter((q) => o.pairPlaying(q));
    for (const q of playing) count(`playing ${q}`);
    frames.push({
      t, desks: o.plan.desks.length, off: o.offDuty, walking: o.walking(), playing, people,
      screens: [...o.screens.values()].map((m) => color(m.material)), leds: o.blinkers.map((b) => num(b.m.material.emissiveIntensity)),
      ball: o.ball ? [o.ball.visible, ...o.ball.position.toArray().map(num)] : [], rods: (o.rods || []).map((r) => [num(r.position.z), num(r.rotation.z)]),
      hit: o.hit.map((h) => [h.key, num(h.x0), num(h.x1), num(h.y0), num(h.y1)]),
    });
    if (S.pictures.includes(t)) {
      // Read straight after drawing, before the browser clears the WebGL buffer.
      const c = document.createElement('canvas'), g = c.getContext('2d'), gl = o.gl.domElement;
      c.width = gl.width; c.height = gl.height;
      // The bare room too, which is what other renderers are compared with.
      g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--panel');
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(gl, 0, 0);
      pictures[`${t}-room`] = c.toDataURL('image/png').split(',')[1];
      g.clearRect(0, 0, c.width, c.height);
      g.drawImage(gl, 0, 0); g.drawImage(o.canvas, 0, 0, c.width, c.height);
      pictures[t] = c.toDataURL('image/png').split(',')[1];
    }
    if (n % 100 === 99) await new Promise((r) => setTimeout(r));
  }
  return { json: JSON.stringify({ scene, labels, frames }), seen, pictures };
}

// The same story told by public/office-native-sim.js, as the fields it shares
// with a recording. Runs in the page, for the browser's text widths.
function tellNative() {
  const S = window.OfficeScenario, root = document.createElement('div');
  document.body.append(root);
  window.__set(0);
  const o = new window.NativeSim(root, { label: S.label });
  o.dead = true;
  o.delegatingLabel = S.delegatingLabel;
  const pen = S.recorder(), begin = pen.begin, probe = document.createElement('canvas').getContext('2d');
  const width = (font, t) => { probe.font = font; return probe.measureText(t).width; };
  o.ctx = new Proxy(pen, { get: (c, k) => (k === 'begin' ? () => begin(width) : c[k]), set: (c, k, v) => { c[k] = v; return true; } });
  window.__seed(S.SEED, o);
  const rosters = S.rosters.slice(), mouse = S.mouse.slice(), frames = [];
  for (let n = 0; n < S.SECONDS * S.FPS; n++) {
    const t = n / S.FPS;
    window.__set(1000 + Math.round(t * 1000));
    while (rosters.length && rosters[0][0] <= t) o.update(structuredClone(rosters.shift()[1]));
    while (mouse.length && mouse[0][0] <= t) Object.assign(o, mouse.shift()[1]);
    // The recorded office was built a second before its first step.
    const state = o.advance(performance.now(), n ? 1 / S.FPS : 0.25), room = o.fixtures(Date.now()), games = o.games();
    // Labels are redrawn every 200ms, every other step here.
    const labels = n % 2 ? null : Object.fromEntries(o.labels(true).map(({ key, ...l }) => [key, l]));
    const table = o.plan.props.find((q) => q.t === 'foosball');
    frames.push({
      t, desks: room.screens.length, hot: state.hot, off: o.offDuty,
      people: Object.fromEntries(state.people.map((p) => [p.key, {
        desk: p.desk, poi: p.poi, pose: p.pose, act: p.act, clip: p.clip, face: p.face == null ? null : p.face, at: [p.x, p.y],
        cup: p.hold === 'cup' || p.hold === 'water', book: p.hold === 'book', label: labels ? labels[p.key] : null,
      }])),
      screens: room.screens.map(([c, i]) => (c ? [c, i] : [0])), leds: room.leds,
      ball: games.ball, rods: games.rods && games.rods.map(([z, turn]) => [table.y + 0.4 + z, turn]),
    });
  }
  return JSON.stringify(frames);
}

function compareNative(dir, mine) {
  const { frames, labels } = JSON.parse(fs.readFileSync(path.join(dir, 'office.json'), 'utf8')), stats = { values: 0, gap: 0 };
  const theirs = frames.map((f, n) => ({
    t: f.t, desks: f.desks, hot: f.walking || f.playing.length > 0, off: f.off,
    people: Object.fromEntries(Object.entries(f.people).map(([k, p]) => [k, {
      // A place counts for the native renderer once they have arrived.
      desk: p.path.length ? -1 : p.desk, poi: p.path.length ? -1 : p.poi, pose: p.pose, act: p.act, clip: p.clip, face: p.face, at: p.at,
      cup: !!p.cup, book: !!p.book, label: n % 2 ? null : labels[p.label[0]],
    }])),
    screens: f.screens.map(([c, i]) => (c ? [c, i] : [0])), leds: f.leds,
    ball: f.ball[0] ? f.ball.slice(1) : null, rods: f.playing.includes('fb') ? f.rods : null,
  }));
  const gap = firstDifference(theirs, JSON.parse(mine), stats);
  console.log(gap ? `native: DIFFERENT ${gap}` : `native: same as ${dir}, ${stats.values} values, largest gap ${stats.gap}`);
  return gap ? 1 : 0;
}

async function main() {
  const [first, ...rest] = process.argv.slice(2);
  if (first === '--diff') return diff(rest[0], rest[1]);
  if (!first) throw new Error('usage: office-trace.cjs <new dir> [scene …]');
  const native = first === '--native';
  if (native && !rest[0]) throw new Error('usage: office-trace.cjs --native <recorded dir>');
  if (!native && fs.existsSync(first) && fs.readdirSync(first).length) throw new Error(`${first} is not empty; old recordings would mix in`);
  process.env.WMAD_NO_UPDATE_CHECK = '1';
  const hour = Number(process.env.OFFICE_HOUR ?? 12), dark = !!process.env.OFFICE_DARK, scale = Number(process.env.OFFICE_SCALE ?? 1);
  const [width, height] = (process.env.OFFICE_SIZE ?? '900x560').split('x').map(Number);
  globalThis.OFFICE_HOUR = hour;
  require('./office-scenario.js');
  const S = globalThis.OfficeScenario;
  const { chromium } = require('playwright');
  const { DemoWatcher } = require('../src/demo');
  const { createServer } = require('../src/server');
  const scenes = native ? ['office'] : rest.length ? rest : SCENES;
  for (const s of scenes) if (s !== 'office' && !fs.existsSync(path.join(os.homedir(), '.whatsmyagentdoing', 'scenes', s, 'manifest.json'))) throw new Error(`scene pack ${s} is not installed`);
  if (!native) fs.mkdirSync(first, { recursive: true });
  const server = createServer(new DemoWatcher(), { demo: true, privacy: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ args: ['--use-angle=metal', '--enable-gpu'] });
  let code = 0;
  try {
    await Promise.all(scenes.map(async (scene) => {
      const page = await browser.newPage({ viewport: { width: 900, height: 560 }, deviceScaleFactor: scale, colorScheme: dark ? 'dark' : 'light', timezoneId: S.TIME_ZONE });
      page.on('pageerror', (e) => console.error(scene, String(e)));
      await page.addInitScript(`globalThis.OFFICE_HOUR = ${hour};`);
      await page.addInitScript({ path: path.join(__dirname, 'office-scenario.js') });
      await page.addInitScript(fakeClock);
      await page.goto(`http://127.0.0.1:${server.address().port}/?view=office&quality=mid`);
      await page.waitForFunction(() => typeof office !== 'undefined' && office);
      if (native) {
        await page.addScriptTag({ path: path.join(__dirname, '../public/office-native-sim.js') });
        code = compareNative(rest[0], await page.evaluate(tellNative));
        return;
      }
      const { json, seen, pictures } = await page.evaluate(record, [scene, width, height]);
      fs.writeFileSync(path.join(first, `${scene}.json`), json);
      for (const [t, png] of Object.entries(pictures)) fs.writeFileSync(path.join(first, `${scene}-${t}.png`), Buffer.from(png, 'base64'));
      console.log(scene, JSON.stringify(seen));
    }));
    // Written last: a folder without it is an unfinished recording.
    if (!native) fs.writeFileSync(path.join(first, 'meta.json'), JSON.stringify({ scenes, seed: S.SEED, frames: S.SECONDS * S.FPS, pictures: S.pictures, timeZone: S.TIME_ZONE, start: S.START, dark, size: [width, height], scale }));
  } finally { await browser.close(); server.close(); server.closeAllConnections?.(); }
  return code;
}
main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
