// Records what the 3D office does with a fixed clock, fixed random numbers and
// a fixed script of sessions, so a refactor can be compared run against run.
// Usage: node scripts/office-trace.cjs <out dir> [scene …]     (record)
//        node scripts/office-trace.cjs --diff <dir a> <dir b>  (compare)
// Scenes default to the built-in office plus every installed scene pack.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TOLERANCE = 1e-6;

function diff(dirA, dirB) {
  let bad = 0;
  const names = fs.readdirSync(dirA).filter((f) => f.endsWith('.json'));
  if (!names.length || names.join() !== fs.readdirSync(dirB).filter((f) => f.endsWith('.json')).join()) throw new Error('the two folders hold different scenes');
  for (const f of names) {
    const [a, b] = [dirA, dirB].map((d) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')));
    let worst = 0, first = null, values = 0;
    const walk = (x, y, at) => {
      if (first) return;
      if (typeof x === 'number' && typeof y === 'number') {
        values++;
        worst = Math.max(worst, Math.abs(x - y));
        if (Math.abs(x - y) > TOLERANCE) first = `${at}: ${x} / ${y}`;
      } else if (x && y && typeof x === 'object' && typeof y === 'object') {
        const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
        for (const k of keys) walk(x[k], y[k], `${at}.${k}`);
      } else { values++; if (x !== y) first = `${at}: ${JSON.stringify(x)} / ${JSON.stringify(y)}`; }
    };
    walk(a, b, f);
    const same = fs.readFileSync(path.join(dirA, f.replace('.json', '.png'))).equals(fs.readFileSync(path.join(dirB, f.replace('.json', '.png'))));
    console.log(first ? 'DIFFERENT' : 'same', f, `${a.frames.length} frames, ${values} values, largest gap ${worst}`, `picture ${same ? 'identical' : 'differs'}`, first || '');
    if (first) bad++;
  }
  process.exit(bad ? 1 : 0);
}

// Runs in the page before anything else. Real time until the office has
// loaded, then only __set() moves the clock.
function fakeClock() {
  const RealDate = Date, now = performance.now.bind(performance);
  let at = null, seed = 1;
  window.__set = (ms) => { at = ms; };
  window.__seed = (n) => { seed = n; };
  const START = RealDate.UTC(2026, 0, 5, 4, 0, 0);
  const wall = () => (at === null ? RealDate.now() : START + at);
  window.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(wall()); }
    static now() { return wall(); }
  };
  performance.now = () => (at === null ? now() : at);
  const random = Math.random;
  Math.random = () => {
    if (at === null) return random();
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function record({ scene, seconds, seed }) {
  const { Office3D } = await import('/office3d.js');
  if (office) office.destroy();
  window.__set(0); window.__seed(seed);
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:560px;z-index:99';
  document.body.append(box);
  const opts = { label: (s) => s.title };
  if (scene !== 'office') opts.scene = { ...(await fetch(`/scenes/${scene}/manifest.json`).then((r) => r.json())), base: `/scenes/${scene}/` };
  const o = new Office3D(box, opts);
  o.dead = true; // its own loop stops here; frames below are driven by hand
  o.delegatingLabel = (s) => `waiting ${s.delegating || s.bgTasks}`;
  for (let i = 0; !o.loaded; i++) { if (i > 1200 || o.loadError) throw new Error(o.loadError || 'load timed out'); await new Promise((r) => setTimeout(r, 50)); }
  window.__seed(seed);

  // Labels: every call on the 2D context, as a running hash.
  let hash = 0;
  const mix = (t) => { for (let i = 0; i < t.length; i++) hash = Math.imul(hash ^ t.charCodeAt(i), 16777619) >>> 0; };
  const real = o.ctx;
  o.ctx = new Proxy(real, {
    get(c, k) { const v = c[k]; return typeof v !== 'function' ? v : (...a) => { mix(k + a.map((x) => (typeof x === 'number' ? x.toFixed(6) : x && x.src ? new URL(x.src).pathname : String(x))).join()); return v.apply(c, a); }; },
    set(c, k, v) { c[k] = v; mix(`${String(k)}=${v}`); return true; },
  });

  const AGENTS = ['claude', 'codex', 'gemini', 'muse'], BUSY = ['thinking', 'tool', 'typing', 'waiting', 'error'];
  const start = Date.now();
  const make = (i, status, over = {}) => ({ key: `a:${i}`, id: String(i), agent: AGENTS[i % 4], title: `會話 ${i} session`, status, activity: 'Bash: npm test', startedAt: start + i, lastEventAt: start, ...over });
  // Seconds -> the roster from then on.
  const script = [
    [0, () => [...Array(6).keys()].map((i) => make(i, BUSY[i % 5])).concat([10, 11, 12, 13, 14].map((i) => make(i, 'done')), make(15, 'idle'), make(16, 'idle'))],
    [40, () => [...Array(10).keys()].map((i) => make(i, BUSY[(i + 1) % 5], i === 3 ? { stage: { n: 2, total: 7, name: 'Review' } } : i === 4 ? { delegating: 2, status: 'tool' } : i > 7 ? { subagent: true, parentId: '1', spawnedBy: 'codex', task: '補測試' } : {})).concat([10, 11, 12, 13].map((i) => make(i, 'done')))],
    [80, () => [...Array(21).keys()].map((i) => make(i, BUSY[(i + 2) % 5]))],
    [110, () => [0, 1].map((i) => make(i, 'thinking')).concat([10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((i) => make(i, i % 3 ? 'done' : 'idle')))],
    [230, () => [make(0, 'tool')]],
  ];
  const ids = (v) => Math.round(v * 1e9) / 1e9;
  const frames = [], seen = { clips: {}, acts: {}, poses: {} };
  const FPS = 10;
  for (let n = 0; n < seconds * FPS; n++) {
    const t = n / FPS;
    window.__set(1000 + t * 1000);
    while (script.length && script[0][0] <= t) o.update(script.shift()[1]());
    if (n === 600) o.hoverKey = 'a:10';
    if (n === 700) { o.hoverKey = null; o.holdKey = 'a:11'; }
    if (n === 780) o.holdKey = null;
    o.frame(performance.now());
    const fr = { t, desks: o.plan.desks.length, off: o.offDuty, labels: hash, people: {} };
    for (const p of o.people.values()) {
      const a = o.actors.get(p.key), st = o.stateOf(p);
      fr.people[p.key] = [p.mode, p.path.length, p.pose, a && a.current, p.poi ? p.poi.act : null, st.act, ids(p.x), ids(p.y), a && ids(a.obj.rotation.y), a && ids(a.obj.rotation.x), a && ids(a.obj.position.x), a && ids(a.obj.position.y), a && ids(a.obj.position.z), a && a.cup.visible, a && a.book.visible];
      if (a) seen.clips[a.current] = (seen.clips[a.current] || 0) + 1;
      if (st.act) seen.acts[st.act] = (seen.acts[st.act] || 0) + 1;
      seen.poses[st.pose] = (seen.poses[st.pose] || 0) + 1;
    }
    for (const pair of ['pp', 'fb']) if (o.pairPlaying(pair)) seen.acts[`playing ${pair}`] = (seen.acts[`playing ${pair}`] || 0) + 1;
    frames.push(fr);
    if (n % 100 === 99) await new Promise((r) => setTimeout(r));
  }
  o.frame(performance.now());
  // Read straight after drawing, before the browser clears the WebGL buffer.
  const c = document.createElement('canvas'); c.width = o.gl.domElement.width; c.height = o.gl.domElement.height;
  c.getContext('2d').drawImage(o.gl.domElement, 0, 0); c.getContext('2d').drawImage(o.canvas, 0, 0, c.width, c.height);
  return { frames, seen, png: c.toDataURL('image/png').split(',')[1] };
}

(async () => {
  const [first, ...rest] = process.argv.slice(2);
  if (first === '--diff') return diff(rest[0], rest[1]);
  if (!first) throw new Error('usage: office-trace.cjs <out dir> [scene …]');
  process.env.WMAD_NO_UPDATE_CHECK = '1';
  const { chromium } = require('playwright');
  const { DemoWatcher } = require('../src/demo');
  const { createServer } = require('../src/server');
  const installed = path.join(os.homedir(), '.whatsmyagentdoing', 'scenes');
  const scenes = rest.length ? rest : ['office', ...(fs.existsSync(installed) ? fs.readdirSync(installed).filter((d) => fs.existsSync(path.join(installed, d, 'manifest.json'))) : [])];
  fs.mkdirSync(first, { recursive: true });
  const server = createServer(new DemoWatcher(), { demo: true, privacy: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ args: ['--use-angle=metal', '--enable-gpu'] });
  try {
    await Promise.all(scenes.map(async (scene) => {
      const page = await browser.newPage({ viewport: { width: 900, height: 560 }, colorScheme: 'light' });
      page.on('pageerror', (e) => console.error(scene, String(e)));
      await page.addInitScript(fakeClock);
      await page.goto(`http://127.0.0.1:${server.address().port}/?view=office&quality=mid`);
      await page.waitForFunction(() => typeof office !== 'undefined' && office);
      const { frames, seen, png } = await page.evaluate(record, { scene, seconds: 250, seed: Number(process.env.SEED || 2) });
      fs.writeFileSync(path.join(first, `${scene}.json`), JSON.stringify({ scene, frames }));
      fs.writeFileSync(path.join(first, `${scene}.png`), Buffer.from(png, 'base64'));
      console.log(scene, frames.length, 'frames', JSON.stringify(seen));
    }));
  } finally { await browser.close(); server.close(); server.closeAllConnections?.(); }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
