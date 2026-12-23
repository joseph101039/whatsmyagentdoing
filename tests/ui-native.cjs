// The page's side of AgentDeck's native office, against a stand-in for the
// app: what the page sends, what it does with the answers, and how it goes
// back to WebGL when the app cannot draw.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
process.env.WMAD_NO_UPDATE_CHECK = '1';
const { DemoWatcher } = require('../src/demo');
const { createServer } = require('../src/server');

const now = Date.now();
const sessions = [
  { key: 'claude:one', id: 'one', agent: 'claude', project: 'one-project', title: '第一個', status: 'thinking', prompt: 'SECRET prompt', reply: 'SECRET reply', error: 'SECRET error', alive: true },
  { key: 'codex:two', id: 'two', agent: 'codex', project: 'two-project', status: 'waiting', delegating: 2 },
  { key: 'codex:three', id: 'SECRET id', agent: 'codex', project: 'three-project', status: 'tool', activity: 'Bash: SECRET command', task: `補上第三個 session 的  測試${'，還有很多說明'.repeat(9)} SECRET rest`, subagent: true, parentId: 'two', spawnedBy: 'codex' },
].map((s) => ({ ...s, lastEventAt: now, startedAt: now, turnStartedAt: now }));

const checks = [];
const check = (name) => { checks.push(name); console.log('PASS', name); };

(async () => {
  const watcher = new DemoWatcher(), server = createServer(watcher, { demo: true, privacy: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ args: ['--use-angle=metal', '--enable-gpu'] });
  const errors = [];
  // `answer`: what the app does once it has a layout and a list.
  const open = async (answer, { allowed = true, listening = true } = {}) => {
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 720 } })).newPage();
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.addInitScript(({ answer, allowed, listening }) => {
      window.sent = [];
      if (allowed) window.__officeNative = true;
      if (!listening) return;
      window.webkit = { messageHandlers: { officeNative: { postMessage(m) {
        window.sent.push(JSON.parse(JSON.stringify(m)));
        if (m.type === 'sessions' && answer !== 'nothing') setTimeout(() => window.__officeNativeEvent(m.gen, answer, { reason: 'test' }), 20);
      } } } };
    }, { answer, allowed, listening });
    await page.goto(`${base}/?view=office&quality=high&sub=1`);
    return page;
  };
  const feed = (page, list) => page.evaluate((s) => { window.__events?.close(); onData({ now: Date.now(), sessions: s }); }, list);
  const of = (page, type) => page.evaluate((t) => sent.filter((m) => m.type === t), type);
  const webgl = (page) => page.waitForFunction(() => office && office.gl && office.loaded && !officeEl.classList.contains('loading'), null, { timeout: 20000 });
  try {
    const js = await fetch(`${base}/office-native.js`);
    assert.deepEqual([js.status, js.headers.get('content-type')], [200, 'text/javascript; charset=utf-8']);
    check('office-native.js is served as a script');

    await Promise.all([
      (async () => {
        const page = await open('ready');
        await page.waitForFunction(() => officeKind === 'native:office' && !officeEl.classList.contains('loading'));
        await feed(page, sessions);
        assert.equal(await page.evaluate(() => document.querySelectorAll('#office canvas').length), 0);
        assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgba(0, 0, 0, 0)');
        const all = await page.evaluate(() => sent);
        assert.equal(all[0].type, 'mount');
        assert.ok(all.every((m) => m.gen === 1));
        const box = all.find((m) => m.type === 'layout');
        assert.ok(box.w > 500 && box.h > 200 && box.radius > 5 && /^#|^rgb/.test(box.panel) && box.dark === false, JSON.stringify(box));
        const list = JSON.parse((await of(page, 'sessions')).at(-1).json);
        assert.deepEqual(list.map((s) => [s.key, s.label, 'alive' in s]), [['claude:one', '第一個', true], ['codex:two', 'two-project', false], ['codex:three', 'three-project', false]]);
        assert.equal(list[2].activity, 'Bash');
        assert.ok(list[2].task.startsWith('補上第三個 session 的 測試'));
        assert.ok(list[1].delegatingText.length > 0);
        assert.ok(!JSON.stringify(all).includes('SECRET'));
        check('the app gets the box, the people and their texts, and no prompts, replies, commands or whole tasks');

        const count = (await of(page, 'sessions')).length;
        await page.evaluate(() => { render(); render(); });
        assert.equal((await of(page, 'sessions')).length, count);
        check('an unchanged list is not sent again');

        const event = (kind, d, gen = 1) => page.evaluate(([g, k, x]) => window.__officeNativeEvent(g, k, x), [gen, kind, d]);
        await event('hover', { key: 'claude:one', x: 300, y: 300, click: false });
        assert.deepEqual(await page.evaluate(() => [tipKey, document.getElementById('tip').style.display, officeEl.style.cursor]), ['claude:one', 'block', 'pointer']);
        assert.equal((await of(page, 'hold')).length, 0);
        await event('hover', { key: 'claude:one', x: 300, y: 300, click: true });
        assert.equal((await of(page, 'hold')).at(-1).key, 'claude:one');
        await page.keyboard.press('Escape');
        assert.equal((await of(page, 'hold')).at(-1).key, null);
        await event('hover', { key: 'codex:two', x: 9, y: 9, click: false }, 99);
        assert.equal(await page.evaluate(() => tipKey), null);
        check('pointing shows the card, a click pins the person, Escape lets go, and an old office is not listened to');

        const at = await page.evaluate(() => { const r = officeEl.getBoundingClientRect(); return [r.left + 200, r.top + 150]; });
        await page.mouse.move(...at);
        await page.mouse.down();
        await page.mouse.move(at[0] + 30, at[1] + 5, { steps: 3 });
        await page.mouse.up();
        await page.mouse.wheel(0, 120);
        await page.waitForFunction(() => sent.some((m) => m.type === 'wheel'));
        const kinds = (await of(page, 'pointer')).map((m) => m.kind);
        assert.ok(kinds.indexOf('down') > 0 && kinds.lastIndexOf('move') > kinds.indexOf('down') && kinds.lastIndexOf('up') > kinds.lastIndexOf('move'), kinds.join());
        assert.equal((await of(page, 'wheel'))[0].dy, 120);
        check('presses, moves and the wheel arrive in order');
        await page.evaluate(() => {
          sent.length = 0;
          for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 1.5], ['gesturechange', 3], ['gestureend', 3]]) {
            const e = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX: 200, clientY: 300 });
            officeEl.dispatchEvent(e);
            if (!e.defaultPrevented) throw new Error(`${type} was left to the browser`);
          }
        });
        const turns = await of(page, 'wheel');
        assert.equal(turns.length, 2);
        assert.ok(Math.abs(0.95 ** (turns.reduce((n, m) => n + m.dy, 0) / 100) - 3) < 1e-9);
        assert.deepEqual([turns[0].x, turns[0].y], [200, 300]);
        check('a pinch zooms by as much as the fingers spread');

        await page.evaluate(() => { state.quality = 'mid'; syncControls(); makeOffice(); });
        await page.waitForFunction(() => office.framesShown > 3);
        assert.equal((await of(page, 'unmount')).length, 1);
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('native-office')), false);
        await page.evaluate(() => { state.quality = 'high'; syncControls(); makeOffice(); });
        await page.waitForFunction(() => officeKind === 'native:office' && !officeEl.classList.contains('loading') && sent.at(-1).gen === 2);
        check('2D takes over and gives back; the page is only transparent in between');
        await page.evaluate(() => { for (const q of ['mid', 'high', 'mid', 'high']) { state.quality = q; makeOffice(); } });
        await page.waitForFunction(() => !officeEl.classList.contains('loading') && sent.at(-1).gen === 3);
        await page.waitForTimeout(300);
        assert.deepEqual((await of(page, 'mount')).map((m) => m.gen), [2, 3]);
        check('changing your mind while it loads makes one office, not two');

        await event('failed', { reason: 'late' }, 3);
        await webgl(page);
        assert.deepEqual(await page.evaluate(() => [officeKind, state.quality, store.get('quality', ''), sent.filter((m) => m.type === 'unmount').length]), ['high:office', 'high', 'high', 3]);
        await page.evaluate(() => { state.quality = 'mid'; makeOffice(); state.quality = 'high'; makeOffice(); });
        await webgl(page);
        assert.equal(await page.evaluate(() => officeKind), 'high:office');
        check('a failure after the first picture goes to WebGL and stays there, with the saved quality kept');
      })(),
      (async () => {
        const page = await open('failed');
        await webgl(page);
        assert.deepEqual(await page.evaluate(() => [officeKind, store.get('quality', '')]), ['high:office', 'high']);
        check('a failure before the first picture goes to WebGL');
      })(),
      (async () => {
        const page = await open('nothing');
        await page.waitForFunction(() => officeKind === 'native:office');
        await page.waitForTimeout(3000);
        // Hidden: the wait stops, and starts over when it is back.
        await page.evaluate(() => { state.view = 'list'; render(); });
        await page.waitForTimeout(3000);
        assert.equal(await page.evaluate(() => officeKind), 'native:office');
        // Covered by another window, which only the app may notice.
        const window = (on) => page.evaluate((o) => __officeNativeEvent(office.gen, 'window', { on: o }), on);
        await window(false);
        await page.evaluate(() => { state.view = 'office'; render(); });
        await page.waitForTimeout(5500);
        assert.equal(await page.evaluate(() => officeKind), 'native:office');
        const back = Date.now();
        await window(true);
        await webgl(page);
        assert.ok(Date.now() - back > 4500);
        check('an app that never answers is given five visible seconds');
      })(),
      (async () => {
        const page = await open('ready', { listening: false });
        await webgl(page);
        const plain = await open('ready', { allowed: false });
        await webgl(plain);
        assert.equal((await of(plain, 'mount')).length, 0);
        check('without the app, or when it does not allow it, the page draws the office itself');
      })(),
    ]);
    assert.deepEqual(errors, []);
    check('no uncaught browser errors');
    console.log('TOTAL', checks.length);
  } finally {
    await browser.close();
    watcher.stop();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
