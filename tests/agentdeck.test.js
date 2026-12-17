'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FRESH_MS, loadFeed, FeedSource, pluginParents, mergeSessions } = require('../src/agentdeck');
const { newSession, applyClaude } = require('../src/parsers');

const NOW = Date.parse('2026-10-25T09:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-deck-'));
const tmp = () => fs.mkdtempSync(path.join(BASE, 't-'));
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));

function row(over = {}) {
  return {
    key: 'claude-c1', provider: 'claude', sessionId: 'c1', state: 'working', event: 'UserPromptSubmit',
    updatedAt: iso(NOW - 1000), projectPath: '/p/demo', agentPid: 123, name: null, model: null,
    waitingReason: null, discovered: false, background: false, parentSessionId: null,
    running: true, processStartedAt: iso(NOW - 3600000), sharedProcess: false, ...over,
  };
}
function feed(sessions, over = {}) {
  return { schemaVersion: 1, generatedAt: iso(NOW - 1000), appPid: 999, sessions, ...over };
}
function log(over = {}) {
  return { ...newSession('claude', 'c1', '/x.jsonl'), cwd: '/p/demo', status: 'idle', lastEventAt: NOW - 500, ...over };
}
const one = (logs, rows, parents) => mergeSessions(logs, feed(rows), parents, NOW).find((s) => s.id === (rows[0] || {}).sessionId);

// ---- status mapping, one case per row of the plan's table

test('waiting overrides any log status and keeps the log activity', () => {
  const s = one([log({ status: 'tool', activity: 'Bash: ls' })], [row({ state: 'waiting', waitingReason: 'permission prompt' })]);
  assert.equal(s.status, 'waiting');
  assert.equal(s.activity, 'Bash: ls');
  assert.equal(s.waitingReason, 'permission prompt');
});

test('claude assistant lines track the last message id and its first appearance', () => {
  const s = newSession('claude', 'c1', '/x.jsonl');
  const say = (offset, id) => applyClaude(s, {
    type: 'assistant', timestamp: iso(NOW + offset),
    message: { id, role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
  });
  say(1000, 'msg_1');
  assert.equal(s.lastAssistantId, 'msg_1');
  assert.equal(s.lastAssistantFirstAt, NOW + 1000);
  // the same message streamed across lines keeps its first appearance time
  say(5000, 'msg_1');
  assert.equal(s.lastAssistantFirstAt, NOW + 1000);
  // a new message replaces both
  say(9000, 'msg_2');
  assert.equal(s.lastAssistantId, 'msg_2');
  assert.equal(s.lastAssistantFirstAt, NOW + 9000);
});

test('a Claude permission waiting is cleared only by a newer assistant reply', () => {
  const hook = { state: 'waiting', updatedAt: iso(NOW - 10000) };
  const busy = { status: 'tool', activity: 'Bash: ls', lastEventAt: NOW - 500, lastAssistantId: 'msg_9', lastAssistantFirstAt: NOW - 5000 };
  // a permission-class waiting with an assistant reply first seen after the hook: follow the log
  const s = one([log(busy)], [row({ ...hook, waitingReason: 'permission prompt' })]);
  assert.equal(s.status, 'tool');
  assert.equal(s.activity, 'Bash: ls');
  // a PermissionRequest event counts even without a waitingReason
  const e = one([log(busy)], [row({ ...hook, waitingReason: null, event: 'PermissionRequest' })]);
  assert.equal(e.status, 'tool');
  // so does a permission-class notificationType
  const n = one([log(busy)], [row({ ...hook, waitingReason: null, notificationType: 'permission_prompt' })]);
  assert.equal(n.status, 'tool');
  // the same message id continuing after the hook does not count: only its first line does
  const c = one([log({ ...busy, lastAssistantFirstAt: NOW - 11000 })], [row({ ...hook, waitingReason: 'permission prompt' })]);
  assert.equal(c.status, 'waiting');
  // no assistant reply after the hook at all
  const none = one([log({ status: 'tool', lastEventAt: NOW - 500 })], [row({ ...hook, waitingReason: 'permission prompt' })]);
  assert.equal(none.status, 'waiting');
  // asks for your input are not permission prompts
  for (const reason of ['agent_needs_input', 'elicitation', 'input needed']) {
    const x = one([log(busy)], [row({ ...hook, waitingReason: reason })]);
    assert.equal(x.status, 'waiting', reason);
  }
  // the log not actively working does not clear it
  assert.equal(one([log({ ...busy, status: 'waiting' })], [row({ ...hook, waitingReason: 'permission prompt' })]).status, 'waiting');
  assert.equal(one([log({ ...busy, status: 'done' })], [row({ ...hook, waitingReason: 'permission prompt' })]).status, 'waiting');
});

test('a waiting hook settled by an auto reviewer follows the newer log activity', () => {
  // Codex auto_review: PermissionRequest at t-10s, then commands keep running
  const cx = { key: 'codex-c1', provider: 'codex' };
  const s = one([log({ agent: 'codex', autoReview: true, status: 'tool', activity: 'Shell: npm test', lastEventAt: NOW - 500 })],
    [row({ ...cx, state: 'waiting', updatedAt: iso(NOW - 10000), waitingReason: 'permission prompt' })]);
  assert.equal(s.status, 'tool');
  assert.equal(s.activity, 'Shell: npm test');
  // still blocked: nothing logged since the request
  const t = one([log({ agent: 'codex', autoReview: true, status: 'tool', lastEventAt: NOW - 10500 })], [row({ ...cx, state: 'waiting', updatedAt: iso(NOW - 10000) })]);
  assert.equal(t.status, 'waiting');
  // a finished or idle log after the request does not clear it
  const u = one([log({ agent: 'codex', autoReview: true, status: 'done', lastEventAt: NOW - 500 })], [row({ ...cx, state: 'waiting', updatedAt: iso(NOW - 10000) })]);
  assert.equal(u.status, 'waiting');
  // without an auto reviewer the prompt is yours: newer output does not clear it
  const n = one([log({ agent: 'codex', autoReview: false, status: 'tool', lastEventAt: NOW - 500 })], [row({ ...cx, state: 'waiting', updatedAt: iso(NOW - 10000) })]);
  assert.equal(n.status, 'waiting');
  // inside the 2 s margin the hook still wins
  const m = one([log({ agent: 'codex', autoReview: true, status: 'tool', lastEventAt: NOW - 8500 })], [row({ ...cx, state: 'waiting', updatedAt: iso(NOW - 10000) })]);
  assert.equal(m.status, 'waiting');
  // Claude keeps the hook's waiting: a parallel tool may log while a dialog is open
  const v = one([log({ status: 'tool', lastEventAt: NOW - 500 })], [row({ state: 'waiting', updatedAt: iso(NOW - 10000) })]);
  assert.equal(v.status, 'waiting');
});

test('error overrides any log status', () => {
  assert.equal(one([log({ status: 'thinking' })], [row({ state: 'error' })]).status, 'error');
});

test('working carries a fresh active log status', () => {
  for (const st of ['thinking', 'tool', 'typing', 'waiting']) {
    assert.equal(one([log({ status: st })], [row({ state: 'working' })]).status, st);
  }
});

test('working with an idle/done log or no log is thinking', () => {
  assert.equal(one([log({ status: 'done' })], [row({ state: 'working' })]).status, 'thinking');
  assert.equal(one([log({ status: 'idle' })], [row({ state: 'working' })]).status, 'thinking');
  assert.equal(one([], [row({ state: 'working' })]).status, 'thinking');
});

test('stale log waiting is not carried over a newer working hook', () => {
  const s = one([log({ status: 'waiting', lastEventAt: NOW - 10000 })], [row({ state: 'working', updatedAt: iso(NOW - 1000) })]);
  assert.equal(s.status, 'thinking');
  // within the 2s slack it still counts as current
  const t = one([log({ status: 'waiting', lastEventAt: NOW - 2500 })], [row({ state: 'working', updatedAt: iso(NOW - 1000) })]);
  assert.equal(t.status, 'waiting');
});

test('done is done', () => {
  assert.equal(one([log({ status: 'thinking' })], [row({ state: 'done' })]).status, 'done');
});

test('ready with a finished log is done, otherwise idle', () => {
  assert.equal(one([log({ status: 'done' })], [row({ state: 'ready' })]).status, 'done');
  assert.equal(one([log({ status: 'thinking' })], [row({ state: 'ready' })]).status, 'idle');
  assert.equal(one([], [row({ state: 'ready' })]).status, 'idle');
});

// ---- synthesis and presence

test('synthesizes session without log', () => {
  const s = one([], [row({ provider: 'codex', sessionId: 'x1', name: 'renamed', model: 'gpt-x', updatedAt: iso(NOW - 4000) })]);
  assert.equal(s.agent, 'codex');
  assert.equal(s.cwd, '/p/demo');
  assert.equal(s.title, 'renamed');
  assert.equal(s.model, 'gpt-x');
  assert.equal(s.lastEventAt, NOW - 4000);
  assert.equal(s.alive, true);
  assert.equal(s.pid, 123);
  assert.equal(s.deckState, 'working');
});

test('log title wins; name fills an empty title', () => {
  assert.equal(one([log({ title: 'from log' })], [row({ name: 'deck' })]).title, 'from log');
  assert.equal(one([log({ title: null })], [row({ name: 'deck' })]).title, 'deck');
});

test('merge does not mutate the watcher sessions', () => {
  const l = log({ status: 'done' });
  one([l], [row({ state: 'waiting' })]);
  assert.equal(l.status, 'done');
  assert.equal(l.alive, undefined);
});

test('not running row is not alive', () => {
  assert.equal(one([], [row({ running: false })]).alive, false);
});

test('shared app-server done over 5 min is not alive', () => {
  const base = { provider: 'codex', sessionId: 'x1', sharedProcess: true, state: 'done' };
  assert.equal(one([], [row({ ...base, updatedAt: iso(NOW - 6 * 60000) })]).alive, false);
  assert.equal(one([], [row({ ...base, updatedAt: iso(NOW - 60000) })]).alive, true);
  // a shared row still working stays, however long
  assert.equal(one([], [row({ ...base, state: 'working', updatedAt: iso(NOW - 60 * 60000) })]).alive, true);
});

test('daemon session with its terminal client still open stays alive', () => {
  const base = { provider: 'codex', sessionId: 'x1', sharedProcess: true, state: 'done', updatedAt: iso(NOW - 60 * 60000) };
  assert.equal(one([], [row({ ...base, clientAttached: true })]).alive, true);
  // client closed: back to the shared rule
  assert.equal(one([], [row({ ...base, clientAttached: false })]).alive, false);
  // a gone process is gone, client or not
  assert.equal(one([], [row({ ...base, clientAttached: true, running: false })]).alive, false);
});

test('ended log session marked not alive', () => {
  const out = mergeSessions([log({ id: 'old', status: 'done' })], feed([row()]), new Map(), NOW);
  assert.equal(out.find((s) => s.id === 'old').alive, false);
  assert.equal(out.find((s) => s.id === 'c1').alive, true);
});

test('subagent of alive parent kept only while active', () => {
  const sub = (status) => log({ id: 'sub1', subagent: true, parentId: 'c1', status });
  const run = (status, parentRow) => mergeSessions([log(), sub(status)], feed([parentRow]), new Map(), NOW).find((s) => s.id === 'sub1');
  // undecided rather than true: the clock still retires a crashed subagent
  assert.equal(run('tool', row()).alive, undefined);
  assert.equal(run('done', row()).alive, false);
  assert.equal(run('tool', row({ running: false })).alive, false);
});

test('agents without hooks keep log-based presence', () => {
  const g = { ...newSession('gemini', 'g1', '/g.json'), status: 'thinking', lastEventAt: NOW - 500 };
  const out = mergeSessions([g], feed([row()]), new Map(), NOW);
  assert.equal(out.find((s) => s.id === 'g1').alive, undefined);
});

test('future or non-string feed values are rejected', () => {
  const dir = tmp();
  const file = path.join(dir, 'live.json');
  fs.writeFileSync(file, JSON.stringify(feed([], { generatedAt: iso(NOW + 10 * 60000) })));
  assert.equal(loadFeed(file, NOW, () => true).reason, 'stale');
  const out = mergeSessions([], feed([row({ sessionId: 42 }), row({ provider: 'codex', sessionId: 'x1', parentSessionId: { a: 1 } })]), new Map(), NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].spawnedBy, null);
});

test('a failed read is retried even when mtime is unchanged', () => {
  const dir = tmp();
  const file = path.join(dir, 'live.json');
  fs.writeFileSync(file, JSON.stringify(feed([])));
  const src = new FeedSource(file, { isAlive: () => true });
  const orig = fs.readFileSync;
  fs.readFileSync = () => { throw new Error('EBUSY'); };
  try { assert.equal(src.read(NOW).ok, false); } finally { fs.readFileSync = orig; }
  assert.equal(src.read(NOW).ok, true);
});

// ---- parents

test('codex parent from the feed', () => {
  const s = one([], [row({ provider: 'codex', sessionId: 'x1', parentSessionId: 'c1' })]);
  assert.equal(s.parentId, 'c1');
  assert.equal(s.subagent, true);
  assert.equal(s.spawnedBy, 'claude');
  assert.equal(one([], [row()]).spawnedBy, null);
});

function pluginDir() {
  const root = tmp();
  const write = (ws, jobs) => {
    const d = path.join(root, 'codex-openai-codex', 'state', ws);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ version: 1, jobs }));
  };
  write('a', [{ sessionId: 'c1', threadId: 't1' }, { sessionId: 'c1', threadId: null }]);
  write('b', [{ sessionId: 'c2', threadId: 't2' }]);
  fs.mkdirSync(path.join(root, 'other-plugin', 'state', 'z'), { recursive: true });
  fs.writeFileSync(path.join(root, 'other-plugin', 'state', 'z', 'state.json'), JSON.stringify({ jobs: [{ sessionId: 'no', threadId: 'no' }] }));
  return root;
}

test('plugin parent mapping', () => {
  const m = pluginParents(pluginDir());
  assert.deepEqual([...m].sort(), [['t1', 'c1'], ['t2', 'c2']]);
});

test('plugin parent wins over feed', () => {
  const s = one([], [row({ provider: 'codex', sessionId: 't2', parentSessionId: 'c1' })], pluginParents(pluginDir()));
  assert.equal(s.parentId, 'c2');
});

// ---- loading

function feedFile(content) {
  const f = path.join(tmp(), 'live.json');
  fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content));
  return f;
}

test('fresh feed loads', () => {
  const r = loadFeed(feedFile(feed([row()])), NOW, () => true);
  assert.equal(r.ok, true);
  assert.equal(r.feed.sessions.length, 1);
});

test('stale feed falls back', () => {
  const r = loadFeed(feedFile(feed([], { generatedAt: iso(NOW - 46000) })), NOW, () => true);
  assert.deepEqual(r, { ok: false, reason: 'stale' });
  assert.equal(FRESH_MS, 45000);
});

test('dead app falls back', () => {
  assert.deepEqual(loadFeed(feedFile(feed([])), NOW, () => false), { ok: false, reason: 'app-dead' });
});

test('invalid json, schema mismatch, missing file', () => {
  assert.equal(loadFeed(feedFile('{nope'), NOW, () => true).reason, 'invalid');
  assert.equal(loadFeed(feedFile(feed([], { schemaVersion: 2 })), NOW, () => true).reason, 'schema');
  assert.equal(loadFeed(feedFile({ schemaVersion: 1 }), NOW, () => true).reason, 'schema');
  assert.equal(loadFeed(path.join(tmp(), 'none.json'), NOW, () => true).reason, 'missing');
});

test('feed source re-checks freshness without the file changing', () => {
  const src = new FeedSource(feedFile(feed([row()])), { isAlive: () => true });
  assert.equal(src.read(NOW).ok, true);
  assert.deepEqual(src.read(NOW + FRESH_MS + 5000), { ok: false, reason: 'stale' });
  src.isAlive = () => false;
  assert.deepEqual(src.read(NOW), { ok: false, reason: 'app-dead' });
});

test('an assistant message seen again after another one keeps its first time (A, B, A)', () => {
  const s = newSession('claude', 'c1', '/x.jsonl');
  const say = (offset, id) => applyClaude(s, {
    type: 'assistant', timestamp: iso(NOW + offset),
    message: { id, role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
  });
  say(1000, 'msg_A');
  say(2000, 'msg_B');
  say(3000, 'msg_A');
  assert.equal(s.lastAssistantId, 'msg_A');
  assert.equal(s.lastAssistantFirstAt, NOW + 1000);
  // only the newest 50 ids are remembered
  for (let i = 0; i < 60; i++) say(4000 + i, `m${i}`);
  assert.equal(s.assistantFirstSeen.size, 50);
  assert.equal(s.assistantFirstSeen.has('msg_A'), false);
});

test('a waiting reason decides the kind of wait; event and notification only speak without one', () => {
  const hook = { state: 'waiting', updatedAt: iso(NOW - 10000) };
  const busy = { status: 'tool', lastEventAt: NOW - 500, lastAssistantId: 'msg_9', lastAssistantFirstAt: NOW - 5000 };
  // an input request carried with a stale PermissionRequest event stays waiting
  for (const reason of ['input needed', 'elicitation']) {
    assert.equal(one([log(busy)], [row({ ...hook, waitingReason: reason, event: 'PermissionRequest' })]).status, 'waiting', reason);
    assert.equal(one([log(busy)], [row({ ...hook, waitingReason: reason, notificationType: 'permission_prompt' })]).status, 'waiting', reason);
  }
  // an unreadable hook time never clears a wait
  assert.equal(one([log(busy)], [row({ ...hook, updatedAt: 'garbage', waitingReason: 'permission prompt' })]).status, 'waiting');
  // the reason as AgentDeck really exports it (ITermFocus.humanizeReason)
  assert.equal(one([log(busy)], [row({ ...hook, waitingReason: 'needs permission' })]).status, 'tool');
  for (const reason of ['needs input', 'subagent needs input', 'sandbox request', 'dialog open']) {
    assert.equal(one([log(busy)], [row({ ...hook, waitingReason: reason, event: 'PermissionRequest' })]).status, 'waiting', reason);
  }
});

test('a Codex auto-review carry never clears a wait whose hook time cannot be read', () => {
  const x = (updatedAt) => one(
    [{ ...newSession('codex', 'x1', '/x.jsonl'), status: 'tool', lastEventAt: NOW - 500, autoReview: true }],
    [row({ key: 'codex-x1', provider: 'codex', sessionId: 'x1', state: 'waiting', updatedAt })]);
  assert.equal(x(iso(NOW - 60000)).status, 'tool');
  assert.equal(x('garbage').status, 'waiting');
});

test('a feed row keeps the parent the logs found, and a log-only child finds a parent of another agent', () => {
  // a Codex child launched by a Claude session through T3
  const child = { ...newSession('codex', 'x1', '/x.jsonl'), status: 'tool', lastEventAt: NOW - 500, parentId: 'c1', subagent: true, spawnedBy: 'claude' };
  const out = mergeSessions([log(), child], feed([row(), row({ key: 'codex-x1', provider: 'codex', sessionId: 'x1' })]), new Map(), NOW);
  const c = out.find((s) => s.id === 'x1');
  assert.equal(c.parentId, 'c1');
  assert.equal(c.spawnedBy, 'claude');
  // a feed row whose log has no parent has none
  assert.equal(out.find((s) => s.id === 'c1').spawnedBy, null);
  // log-only: a busy Qwen-less Claude child of a live Codex parent counts while the parent is present
  const claudeChild = { ...log({ id: 'k1', status: 'tool' }), subagent: true, parentId: 'x9', spawnedBy: 'codex' };
  const o2 = mergeSessions([claudeChild], feed([row({ key: 'codex-x9', provider: 'codex', sessionId: 'x9' })]), new Map(), NOW);
  assert.equal(o2.find((s) => s.id === 'k1').alive, undefined);
});

test('a busy log-only child keeps its seat under a log-only parent of another agent, whatever the order', () => {
  const qwenParent = { ...newSession('qwen', 'q1', '/q.jsonl'), status: 'thinking', lastEventAt: NOW - 500 };
  const codexChild = { ...newSession('codex', 'x2', '/x.jsonl'), status: 'tool', lastEventAt: NOW - 500, subagent: true, parentId: 'q1', spawnedBy: 'qwen' };
  for (const logs of [[codexChild, qwenParent], [qwenParent, codexChild]]) {
    const out = mergeSessions(logs, feed([row()]), new Map(), NOW);
    assert.equal(out.find((s) => s.id === 'x2').alive, undefined);
  }
  // a parent known to be gone does not hold the seat
  const goneParent = { ...qwenParent, alive: false };
  const out = mergeSessions([codexChild, goneParent], feed([row()]), new Map(), NOW);
  assert.equal(out.find((s) => s.id === 'x2').alive, false);
});

test('a deep chain of busy log-only subagents settles in any order', () => {
  const root = { ...newSession('qwen', 'r0', '/r.jsonl'), status: 'thinking', lastEventAt: NOW - 500 };
  const chain = Array.from({ length: 12 }, (_, i) => ({
    ...newSession('codex', `k${i + 1}`, '/k.jsonl'), status: 'tool', lastEventAt: NOW - 500,
    subagent: true, parentId: i ? `k${i}` : 'r0', spawnedBy: i ? 'codex' : 'qwen',
  }));
  for (const logs of [[root, ...chain], [...chain].reverse().concat(root)]) {
    const out = mergeSessions(logs, feed([row()]), new Map(), NOW);
    for (const c of chain) assert.equal(out.find((s) => s.id === c.id).alive, undefined, c.id);
  }
});
