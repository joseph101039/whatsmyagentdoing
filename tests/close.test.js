'use strict';

// Every process here is fake: ps output, the registry and kill() are
// injected, so no real agent can be signalled by running the tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const { inspectPid, inspectPids, canClose, closeSession, isAgentCommand } = require('../src/close');

const STARTED = 'Sun Oct 25 09:03:02 2026';
const STARTED_MS = Date.parse(STARTED);
const NOW = STARTED_MS + 3600000;

function row(over = {}) {
  return {
    key: 'claude-c1', provider: 'claude', sessionId: 'c1', state: 'working', agentPid: 4242,
    running: true, sharedProcess: false, processStartedAt: new Date(STARTED_MS + 300).toISOString(), ...over,
  };
}
const info = (command, startedAt = STARTED_MS) => ({ alive: true, command, startedAt });
const noRegistry = { registry: () => undefined };
const reg = { registry: () => 'c1' };
const CLAUDE = '/Users/me/.local/share/claude/versions/2.1.308 --resume c1';

test('inspectPid parses ps lstart and the full command', () => {
  const r = inspectPid(4242, () => `4242 ${STARTED}     /Users/me/.local/share/claude/versions/2.1.308 -p hello\n`);
  assert.deepEqual(r, { alive: true, command: '/Users/me/.local/share/claude/versions/2.1.308 -p hello', startedAt: STARTED_MS });
  assert.equal(inspectPid(4242, () => { throw new Error('exit 1'); }), null);
  assert.equal(inspectPid(4242, () => ''), null);
  assert.equal(inspectPid(1, () => `1 ${STARTED} launchd`), null);
  // single-digit days are space padded
  assert.equal(inspectPid(7, () => '   7 Mon Oct  5 01:02:03 2026 codex exec hi').startedAt, Date.parse('Mon Oct 5 01:02:03 2026'));
});

test('inspectPids looks up many pids in one call and skips the gone', () => {
  let calls = 0;
  const m = inspectPids([10, 11, 12], (pids) => { calls++; assert.deepEqual(pids, [10, 11, 12]); return `10 ${STARTED} claude\n12 ${STARTED} codex exec x\n`; });
  assert.equal(calls, 1);
  assert.deepEqual([...m.keys()], [10, 12]);
});

test('inspectPid reads a real process', () => {
  const r = inspectPid(process.pid);
  assert.ok(r && Math.abs(r.startedAt - (Date.now() - process.uptime() * 1000)) < 5000);
});

test('isAgentCommand wants the agent executable itself', () => {
  for (const c of ['claude', 'claude --settings {}', '/Users/me/.local/share/claude/versions/2.1.308 -p x',
    'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js']) assert.ok(isAgentCommand(c, 'claude'), c);
  for (const c of ['/Applications/Claude.app/Contents/MacOS/Claude', 'vim claude-notes.md', '/Users/claudette/bin/foo',
    'grep claude', 'node /x/claude-notes/server.js']) assert.ok(!isAgentCommand(c, 'claude'), c);
  assert.ok(isAgentCommand('/Users/me/.codex/packages/standalone/releases/0.163.0/bin/codex exec hi', 'codex'));
  assert.ok(!isAgentCommand('/Users/me/.codex/packages/standalone/releases/0.163.0/bin/codex-code-mode-host', 'codex'));
  assert.ok(!isAgentCommand('grep codex', 'codex'));
  // the install-layout exceptions match the agent's own file only
  assert.ok(!isAgentCommand('/x/claude/versions/2.1/evil', 'claude'));
  assert.ok(!isAgentCommand('/tmp/claude/versions/evil', 'claude'));
  assert.ok(!isAgentCommand('node /tmp/node_modules/@openai/codex/scripts/other.js', 'codex'));
});

test('canClose accepts versioned claude binary', () => {
  assert.deepEqual(canClose(row(), info(CLAUDE), NOW, reg), { ok: true });
});

test('canClose accepts codex exec', () => {
  const r = row({ provider: 'codex', sessionId: 'x1' });
  assert.deepEqual(canClose(r, info('/opt/homebrew/bin/codex exec --json fix it'), NOW, noRegistry), { ok: true });
  assert.deepEqual(canClose(r, info('node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js exec hi'), NOW, noRegistry), { ok: true });
});

test('canClose rejects recycled pid', () => {
  assert.equal(canClose(row(), info(CLAUDE, STARTED_MS + 5000), NOW, reg).reason, 'pid-reused');
  assert.equal(canClose(row(), info(CLAUDE, STARTED_MS - 2000), NOW, reg).reason, 'pid-reused');
  assert.equal(canClose(row(), null, NOW, reg).reason, 'gone');
});

test('canClose rejects app-server', () => {
  const r = row({ provider: 'codex', sessionId: 'x1', sharedProcess: true });
  assert.equal(canClose(r, info('/opt/homebrew/bin/codex app-server'), NOW, noRegistry).reason, 'shared-process');
});

test('canClose rejects non-agent', () => {
  assert.equal(canClose(row(), info('/usr/bin/python3 server.py'), NOW, reg).reason, 'not-agent');
  // a shell whose arguments merely mention ~/.claude is not Claude
  assert.equal(canClose(row(), info('/bin/zsh -c source /Users/me/.claude/shell-snapshots/x.sh && codex'), NOW, reg).reason, 'not-agent');
  // a codex row whose pid now runs claude
  assert.equal(canClose(row({ provider: 'codex' }), info(CLAUDE), NOW, noRegistry).reason, 'not-agent');
});

test('canClose rejects registry session mismatch', () => {
  assert.equal(canClose(row(), info(CLAUDE), NOW, { registry: () => 'someone-else' }).reason, 'session-mismatch');
  assert.equal(canClose(row(), info(CLAUDE), NOW, { registry: () => null }).reason, 'session-mismatch');
  // no registry file: Claude always writes one, so fail closed
  assert.equal(canClose(row(), info(CLAUDE), NOW, noRegistry).reason, 'session-mismatch');
});

test('canClose rejects rows without identity or not running', () => {
  assert.equal(canClose(row({ agentPid: null }), info(CLAUDE), NOW, noRegistry).reason, 'no-pid');
  assert.equal(canClose(row({ processStartedAt: null }), info(CLAUDE), NOW, noRegistry).reason, 'no-pid');
  assert.equal(canClose(row({ running: false }), info(CLAUDE), NOW, noRegistry).reason, 'not-running');
});

test('closeSession sends SIGTERM only after the checks pass', () => {
  const sent = [];
  const kill = (pid, sig) => sent.push([pid, sig]);
  const ok = closeSession(row(), { inspect: () => info(CLAUDE), kill, now: NOW, registry: () => 'c1' });
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(sent, [[4242, 'SIGTERM']]);

  const bad = closeSession(row(), { inspect: () => info(CLAUDE, STARTED_MS + 9000), kill, now: NOW, registry: () => 'c1' });
  assert.deepEqual(bad, { ok: false, reason: 'pid-reused' });
  assert.equal(sent.length, 1);

  const gone = closeSession(row(), { inspect: () => info(CLAUDE), kill: () => { throw Object.assign(new Error('x'), { code: 'ESRCH' }); }, now: NOW, registry: () => 'c1' });
  assert.deepEqual(gone, { ok: false, reason: 'gone' });
});

// ---- server: feed mode and the guarded endpoint (no process is signalled:
// the only row has a pid whose identity can't match)

test('server reports feed mode, presence and refuses unguarded closes', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createServer, snapshot } = require('../src/server');
  const { FeedSource } = require('../src/agentdeck');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-srv-'));
  const file = path.join(dir, 'live.json');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1, generatedAt: new Date(now).toISOString(), appPid: process.pid,
    sessions: [row({ sessionId: 'feedonly', agentPid: 999999, processStartedAt: new Date(now - 60000).toISOString(), updatedAt: new Date(now).toISOString() })],
  }));
  const pins = [];
  const watcher = { on() {}, sessions: () => [], setPinned: (l) => pins.push(l) };
  const opts = { privacy: false, feed: new FeedSource(file) };
  const snap = snapshot(watcher, opts);
  assert.deepEqual(snap.feed, { mode: 'agentdeck' });
  assert.equal(snap.sessions.length, 1);
  assert.equal(snap.sessions[0].key, 'claude:feedonly');
  assert.equal(snap.sessions[0].alive, true);
  assert.equal(snap.sessions[0].closable, false);
  assert.deepEqual(pins.at(-1), [{ agent: 'claude', id: 'feedonly' }]);
  // log mode output stays as upstream: no feed field, no presence fields
  const plain = snapshot(watcher, { privacy: false });
  assert.equal(plain.feed, undefined);

  const server = createServer(watcher, { ...opts, managed: 'inst-1' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${server.address().port}`;
  try {
    const ping = await fetch(base + '/api/ping').then((r) => r.json());
    assert.deepEqual(ping, { app: 'whatsmyagentdoing', instance: 'inst-1' });
    assert.equal((await fetch(base + '/api/sessions/close?key=claude:feedonly', { method: 'POST' })).status, 403);
    const h = { method: 'POST', headers: { 'x-whatsmyagentdoing': 'close' } };
    const unknown = await fetch(base + '/api/sessions/close?key=claude:nope', h);
    assert.equal(unknown.status, 400);
    assert.deepEqual(await unknown.json(), { ok: false, reason: 'unknown-session' });
    const gone = await fetch(base + '/api/sessions/close?key=claude:feedonly', h);
    assert.equal(gone.status, 400);
    assert.equal((await gone.json()).ok, false);
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, generatedAt: new Date(now - 60000).toISOString(), appPid: process.pid, sessions: [] }));
    assert.deepEqual(await fetch(base + '/api/sessions/close?key=claude:feedonly', h).then((r) => r.json()), { ok: false, reason: 'stale' });
    const s2 = await fetch(base + '/api/sessions').then((r) => r.json());
    assert.deepEqual(s2.feed, { mode: 'logs', reason: 'stale' });
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the Claude registry is read from the config dir the row names, when it is a safe absolute path', () => {
  const { canClose: cc } = require('../src/close');
  const dirs = [];
  const registry = (pid, dir) => { dirs.push(dir); return 'c1'; };
  cc(row({ claudeConfigDir: '/Users/x/.claude-acct-b' }), info(CLAUDE), NOW, { registry });
  assert.equal(dirs.pop(), '/Users/x/.claude-acct-b');
});

test('claudeRegistry reads <dir>/sessions/<pid>.json and ignores a relative or .. dir', () => {
  const fs2 = require('node:fs');
  const os2 = require('node:os');
  const path2 = require('node:path');
  const { claudeRegistry } = require('../src/close');
  const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'wmad-reg-'));
  try {
    fs2.mkdirSync(path2.join(dir, 'sessions'));
    fs2.writeFileSync(path2.join(dir, 'sessions', '4242.json'), JSON.stringify({ sessionId: 'acct-b' }));
    assert.equal(claudeRegistry(4242, dir), 'acct-b');
    // unsafe values fall back to this process's own config dir, where there is no such file
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path2.join(dir, 'other');
    try {
      assert.equal(claudeRegistry(4242, 'relative/dir'), undefined);
      assert.equal(claudeRegistry(4242, `${dir}/../${path2.basename(dir)}`), undefined);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  } finally {
    fs2.rmSync(dir, { recursive: true, force: true });
  }
});

test('claudeRegistry never follows a link, never blocks on a FIFO, and reads a named dir only when it is trusted', () => {
  const fs2 = require('node:fs');
  const os2 = require('node:os');
  const path2 = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { claudeRegistry } = require('../src/close');
  const root = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'wmad-reg2-'));
  try {
    const real = path2.join(root, 'real');
    fs2.mkdirSync(path2.join(real, 'sessions'), { recursive: true });
    fs2.writeFileSync(path2.join(real, 'sessions', '11.json'), JSON.stringify({ sessionId: 'real' }));
    // a registry file that is a link to another session's file
    fs2.symlinkSync(path2.join(real, 'sessions', '11.json'), path2.join(real, 'sessions', '12.json'));
    assert.equal(claudeRegistry(12, real), undefined);
    // a FIFO in place of a registry file: must return at once, not hang
    execFileSync('mkfifo', [path2.join(real, 'sessions', '13.json')]);
    assert.equal(claudeRegistry(13, real), undefined);
    // a sessions dir that is a link
    const linked = path2.join(root, 'linked');
    fs2.mkdirSync(linked);
    fs2.symlinkSync(path2.join(real, 'sessions'), path2.join(linked, 'sessions'));
    assert.equal(claudeRegistry(11, linked), undefined);
    // a sessions dir others can write
    const open = path2.join(root, 'open');
    fs2.mkdirSync(path2.join(open, 'sessions'), { recursive: true });
    fs2.writeFileSync(path2.join(open, 'sessions', '11.json'), JSON.stringify({ sessionId: 'planted' }));
    fs2.chmodSync(path2.join(open, 'sessions'), 0o777);
    assert.equal(claudeRegistry(11, open), undefined);
    // the trusted one still reads
    assert.equal(claudeRegistry(11, real), 'real');
  } finally {
    fs2.rmSync(root, { recursive: true, force: true });
  }
});
