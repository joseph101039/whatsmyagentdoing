const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

// office.js in a context of its own, with just enough browser around it.
function load({ dark = false } = {}) {
  const target = () => ({ addEventListener() {}, removeEventListener() {} });
  const box = { console, dark, wall: 0 };
  // The story's clock: real time would let a busy machine change the story.
  box.Date = class extends Date { static now() { return box.wall; } };
  box.window = box.globalThis = box;
  Object.assign(box, target(), {
    performance: { now: () => 0 }, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout: () => 0, clearTimeout() {}, devicePixelRatio: 1,
    matchMedia: () => ({ ...target(), get matches() { return box.dark; } }),
    ResizeObserver: class { observe() {} disconnect() {} },
    Image: class { constructor() { this.complete = false; } },
  });
  vm.createContext(box);
  for (const f of ['public/office.js', 'public/office-native-sim.js', 'scripts/office-scenario.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), box, { filename: f });
  const S = box.OfficeScenario;
  box.wall = S.START;
  const context = () => { const c = S.recorder(), begin = c.begin; c.begin(() => 1); return new Proxy(c, { get: (o, k) => (k === 'begin' ? () => begin((font, t) => t.length * 7) : o[k]), set: (o, k, v) => { o[k] = v; return true; } }); };
  const element = () => ({ ...target(), style: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, remove() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1100, height: 700 }), getContext: context });
  box.document = { ...target(), createElement: element, hidden: false };
  box.make = (Kind) => {
    vm.runInContext('Math', box).random = S.random(S.SEED);
    const o = new Kind(element(), { label: S.label });
    o.delegatingLabel = S.delegatingLabel;
    return o;
  };
  return box;
}

// Walks through the shared story, calling each(sim, second) after every step.
function play(box, Kind, move, each) {
  const S = box.OfficeScenario, o = box.make(Kind);
  let r = 0, m = 0;
  for (let i = 0; i < S.SECONDS * S.FPS; i++) {
    const at = i / S.FPS;
    box.wall = S.START + Math.round(at * 1000);
    while (r < S.rosters.length && S.rosters[r][0] <= at) o.update(S.rosters[r++][1]);
    while (m < S.mouse.length && S.mouse[m][0] <= at) Object.assign(o, S.mouse[m++][1]);
    each(o, at, move(o, at * 1000));
  }
}

test('people move as they do in the browser office', () => {
  const want = [], box = load();
  play(box, box.Office, (o, now) => { o.t = now; o.step(0.1); }, (o) => want.push(JSON.stringify([...o.people.values()].map((p) => [p.key, p.x, p.y, o.stateOf(p)]))));
  let i = 0, most = 0, seated = 0;
  const other = load();
  play(other, other.NativeSim, (o, now) => o.advance(now, 0.1), (o, at, got) => {
    // Fixtures and labels are read on the way: neither may change the story.
    o.fixtures(other.OfficeScenario.START + at * 1000); o.games(); o.labels();
    assert.strictEqual(JSON.stringify([...o.people.values()].map((p) => [p.key, p.x, p.y, o.stateOf(p)])), want[i++], `second ${at}`);
    assert.strictEqual(got.people.length, o.people.size);
    most = Math.max(most, got.people.length);
    for (const p of got.people) {
      if (p.pose === 'sit' && p.desk < 0 && p.poi < 0) assert.fail(`${p.key} sits on nothing at ${at}`);
      if (p.desk >= 0) { seated++; assert.ok(Math.hypot(o.plan.desks[p.desk].seat.x - p.x, o.plan.desks[p.desk].seat.y - p.y) < 0.6, `${p.key} is not at desk ${p.desk}`); }
    }
  });
  assert.ok(most > 10 && seated > 1000);
});

test('a floor plan code names the plan and its colours, not who is in it', () => {
  const { NativeSim, make } = load(), o = make(NativeSim), code = (n, dark = false) => NativeSim.planCode(o.buildPlan(n), dark);
  const all = [2, 3, 4, 5, 6, 7, 8].flatMap((pods) => [code(pods * 4 - 2), code(pods * 4 - 2, true)]);
  assert.strictEqual(new Set(all).size, 14);
  assert.ok(all.every((c) => /^[0-9a-f]{16}$/.test(c)));
  assert.strictEqual(code(6), all[0]);
  const plan = o.buildPlan(6);
  plan.pois.forEach((q) => { q.taken = 'someone'; });
  assert.strictEqual(NativeSim.planCode(plan, false), all[0]);
  // Seat heights are looked up by index, so order matters as much as place.
  const swapped = o.buildPlan(6);
  swapped.pois.reverse();
  assert.notStrictEqual(NativeSim.planCode(swapped, false), all[0]);
  const moved = o.buildPlan(6);
  moved.desks[3].seat.x += 0.01;
  assert.notStrictEqual(NativeSim.planCode(moved, false), all[0]);
});

test('labels come once, and again when they change', () => {
  const box = load(), S = box.OfficeScenario, o = box.make(box.NativeSim);
  o.update(S.rosters[0][1]);
  o.advance(0, 0.1);
  const first = o.labels();
  assert.strictEqual(first.length, o.people.size);
  assert.ok(first.every((l) => l.ops.length && l.boxes));
  assert.strictEqual(o.labels().length, 0);
  assert.strictEqual(o.labels(true).length, o.people.size);
  o.update(S.rosters[0][1].map((s, i) => (i ? s : { ...s, title: 'another name' })));
  assert.deepStrictEqual([...o.labels()].map((l) => l.key), [S.rosters[0][1][0].key]);
});

test('fixtures follow the clock and the people at the desks', () => {
  const box = load(), S = box.OfficeScenario, o = box.make(box.NativeSim), at = (h) => o.fixtures(new Date(2026, 0, 5, h).getTime()).sky;
  assert.deepStrictEqual([3, 6, 12, 18, 21].map((h) => at(h).night), [true, false, false, false, true]);
  assert.strictEqual(new Set([6, 12, 18, 21].map((h) => at(h).sky)).size, 4);
  assert.ok(o.fixtures(0).screens.every(([c]) => c === 0));
  o.update(S.rosters[0][1]);
  for (let i = 0; i < 400; i++) o.advance(i * 100, 0.1);
  assert.strictEqual(o.fixtures(0).screens.filter(([c]) => c).length, S.rosters[0][1].filter((s) => !['done', 'idle'].includes(s.status)).length);
});
