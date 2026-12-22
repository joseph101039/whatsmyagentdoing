'use strict';

// T3 Code integration. T3 keeps every thread it manages in a state db
// (userdata/statev2.sqlite): the thread's title, its parent thread, and the
// provider session (native id) behind it. The caller's transcript logs the
// thread id of every thread it launched through the t3 MCP. Together they
// give the board T3 titles, parent links and a fast "turn over" signal.
// Codex Desktop's imported sessions (other agents' conversations) are hidden.

const nodeTest = require('node:test');
// node:sqlite arrived in Node 22.5; without it the board runs without T3
// (T3Store marks itself unavailable) and every test that opens a db is skipped, not failed.
let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {}
const test = nodeTest;
// tests that open a state db
const dbTest = DatabaseSync ? nodeTest : (name) => nodeTest.skip(name);
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// watcher.js and t3.js resolve their directories at require time.
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-t3-'));
process.env.CLAUDE_CONFIG_DIR = path.join(BASE, 'claude');
process.env.CODEX_HOME = path.join(BASE, 'codex');
process.env.GEMINI_CLI_HOME = path.join(BASE, 'gemini');
process.env.QWEN_HOME = path.join(BASE, 'qwen');
process.env.XDG_DATA_HOME = path.join(BASE, 'xdg'); // Muse sessions
process.env.LOCAL_LLM_STATE_DIR = path.join(BASE, 'llm-state');
process.env.T3CODE_HOME = path.join(BASE, 't3');
const { Watcher } = require('../src/watcher');
const { T3Store } = require('../src/t3');
const { newSession, applyClaude, applyCodex, applyQwen } = require('../src/parsers');
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));

const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();

// A state db with only the two projection tables the store queries, with the
// fewest columns.
function openT3(home) {
  fs.mkdirSync(path.join(home, 'userdata'), { recursive: true });
  const file = path.join(home, 'userdata', 'statev2.sqlite');
  const db = new DatabaseSync(file);
  // provider rows carry no uniqueness of their own: one thread can have
  // several (it changed provider); the threads table keys on thread_id.
  db.exec('CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, provider TEXT, status TEXT, updated_at TEXT, payload_json TEXT)');
  db.exec('CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, payload_json TEXT)');
  return { db, file };
}

function addThread(db, threadId, title, parentThreadId = null, renamed = null) {
  db.prepare('INSERT OR REPLACE INTO orchestration_v2_projection_threads (thread_id, title, payload_json) VALUES (?, ?, ?)')
    .run(threadId, title, JSON.stringify({ titleRenamed: renamed, lineage: parentThreadId ? { parentThreadId } : {} }));
}

function addProvider(db, threadId, provider, nativeId, { status = 'idle', updatedAt = now() } = {}) {
  db.prepare('INSERT INTO orchestration_v2_projection_provider_threads (thread_id, provider, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?)')
    .run(threadId, provider, status, updatedAt, JSON.stringify({ nativeThreadRef: { nativeId } }));
}

// A controlled, always-advancing mtime: the store re-queries only when the db
// (or its wal) moves, so tests move it by hand instead of sleeping.
let mtimeSeq = 0;
function touch(file) {
  const t = new Date(Date.UTC(2026, 0, 1 + (mtimeSeq++), 0, 0, 0));
  fs.utimesSync(file, t, t);
}

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function claudeLog(id, records, proj = 'p') {
  writeJsonl(path.join(BASE, 'claude', 'projects', proj, `${id}.jsonl`), records);
}

function qwenLog(id, records, proj = 'qp') {
  writeJsonl(path.join(BASE, 'qwen', 'projects', proj, 'chats', `${id}.jsonl`), records);
}

function codexLog(id, records) {
  const d = new Date();
  const dir = path.join(BASE, 'codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  writeJsonl(path.join(dir, `rollout-2026-12-17T00-00-00-${id}.jsonl`), records);
}

// ------------------------------------------------------------- caller logs

test('claude launch calls are matched to their results and collect the thread id', () => {
  const s = newSession('claude', 'c1', 'f');
  applyClaude(s, { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm1', content: [
    { type: 'tool_use', id: 'tu_launch', name: 'mcp__t3__t3_thread_launch', input: {} },
    { type: 'tool_use', id: 'tu_other', name: 'Bash', input: {} },
  ] } });
  applyClaude(s, { type: 'user', timestamp: now(), message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tu_launch', content: [{ type: 'text', text: '{"threadId":"mcp:aaaa","status":"running"}' }] },
    { type: 'tool_result', tool_use_id: 'tu_other', content: 'no thread here' },
  ] } });
  assert.deepEqual(s.t3Threads, ['mcp:aaaa']);

  // a result that names a thread without a launch call behind it is ignored
  const s2 = newSession('claude', 'c2', 'f');
  applyClaude(s2, { type: 'user', timestamp: now(), message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'never-called', content: '{"threadId":"mcp:b"}' },
  ] } });
  assert.equal(s2.t3Threads, null);
});

test('a bash t3 thread start is collected from its json or printed result', () => {
  const s = newSession('claude', 'cb1', 'f');
  // --json: the result is JSON carrying the threadId
  applyClaude(s, { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm1', content: [
    { type: 'tool_use', id: 'tu_json', name: 'Bash', input: { command: 't3 thread start --wait --json e754c9a9 "T2 task"' } },
  ] } });
  applyClaude(s, { type: 'user', timestamp: now(), message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tu_json', content: '{"threadId":"mcp:5cb93e56-1778-4158-9632-6e807cd8a6fa","status":"running"}' },
  ] } });
  assert.deepEqual(s.t3Threads, ['mcp:5cb93e56-1778-4158-9632-6e807cd8a6fa']);
  // no --json: the CLI prints the id, also through the full binary path
  applyClaude(s, { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm2', content: [
    { type: 'tool_use', id: 'tu_plain', name: 'Bash', input: { command: '~/.t3/bin/t3 thread start e754c9a9 "T2 task"' } },
  ] } });
  applyClaude(s, { type: 'user', timestamp: now(), message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tu_plain', content: [{ type: 'text', text: 'Started thread mcp:launch:26fa602bd5b2b099bfa013d82cc8b29a5dcc9a6f488017c9097181837ab13213 (waiting)' }] },
  ] } });
  assert.deepEqual(s.t3Threads, ['mcp:5cb93e56-1778-4158-9632-6e807cd8a6fa', 'mcp:launch:26fa602bd5b2b099bfa013d82cc8b29a5dcc9a6f488017c9097181837ab13213']);
});

test('t3 thread send and non-t3 commands are not collected', () => {
  const s = newSession('claude', 'cb2', 'f');
  // send continues a thread, it does not open one
  applyClaude(s, { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm1', content: [
    { type: 'tool_use', id: 'tu_send', name: 'Bash', input: { command: 't3 thread send mcp:abc123 "continue"' } },
  ] } });
  // an ordinary command whose output mentions a thread id
  applyClaude(s, { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm2', content: [
    { type: 'tool_use', id: 'tu_grep', name: 'Bash', input: { command: 'cat /tmp/threads.txt' } },
  ] } });
  applyClaude(s, { type: 'user', timestamp: now(), message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tu_send', content: '{"threadId":"mcp:abc123"}' },
    { type: 'tool_result', tool_use_id: 'tu_grep', content: 'mcp:d94366d4-738e-464c-96cc-e20b26d3aff8' },
  ] } });
  assert.equal(s.t3Threads, null);
});

test('the MCP launch path also accepts the mcp:launch: id form', () => {
  const s = newSession('claude', 'cb3', 'f');
  applyClaude(s, { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm1', content: [
    { type: 'tool_use', id: 'tu1', name: 'mcp__t3__t3_thread_launch', input: {} },
  ] } });
  applyClaude(s, { type: 'user', timestamp: now(), message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: '{"threadId":"mcp:launch:26fa602bd5b2b099bfa013d82cc8b29a5dcc9a6f488017c9097181837ab13213"}' }] },
  ] } });
  assert.deepEqual(s.t3Threads, ['mcp:launch:26fa602bd5b2b099bfa013d82cc8b29a5dcc9a6f488017c9097181837ab13213']);
});

test('qwen launch calls collect the thread id from the tool result output', () => {
  const s = newSession('qwen', 'q1', 'f');
  applyQwen(s, { type: 'assistant', timestamp: now(), message: { role: 'assistant', parts: [
    { functionCall: { id: 'fc1', name: 'tool_call', args: { name: 'mcp__t3__t3_thread_launch', arguments: { title: 'x' } } } },
    { functionCall: { id: 'fc2', name: 'tool_call', args: { name: 'read_file', arguments: {} } } },
  ] } });
  applyQwen(s, { type: 'tool_result', timestamp: now(), message: { role: 'user', parts: [
    { functionResponse: { id: 'fc1', name: 'tool_call', response: { output: '{"threadId":"mcp:qwen-1","status":"running"}' } } },
    { functionResponse: { id: 'fc2', name: 'read_file', response: { output: 'a file quoting "threadId":"mcp:fake"' } } },
  ] } });
  assert.deepEqual(s.t3Threads, ['mcp:qwen-1']);
});

test('codex delegate_task and t3_thread_launch outputs collect the child thread id', () => {
  const s = newSession('codex', 'x1', 'f');
  applyCodex(s, { timestamp: now(), type: 'response_item', payload: { type: 'function_call', name: 'delegate_task', call_id: 'call_1', arguments: '{}' } });
  applyCodex(s, { timestamp: now(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: 'Wall time: 2s\nOutput:\n{"taskId":"t","childThreadId":"thread:child-1","link":"x"}' } });
  applyCodex(s, { timestamp: now(), type: 'response_item', payload: { type: 'function_call', name: 't3_thread_launch', call_id: 'call_2', arguments: '{}' } });
  applyCodex(s, { timestamp: now(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_2', output: '{"threadId":"mcp:codex-2"}' } });
  // an output of a call that was not a launch is ignored
  applyCodex(s, { timestamp: now(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_x', output: '{"threadId":"mcp:nope"}' } });
  assert.deepEqual(s.t3Threads, ['thread:child-1', 'mcp:codex-2']);
});

test('collected thread ids are deduped and capped at 100', () => {
  const s = newSession('claude', 'c9', 'f');
  for (let i = 0; i < 120; i++) {
    applyClaude(s, { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm' + i, content: [{ type: 'tool_use', id: 'tu' + i, name: 'mcp__t3__t3_thread_launch', input: {} }] } });
    applyClaude(s, { type: 'user', timestamp: now(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu' + i, content: `{"threadId":"mcp:t${i}"}` }] } });
  }
  assert.equal(s.t3Threads.length, 100);
  assert.ok(!s.t3Threads.includes('mcp:t0'), 'the oldest ids are dropped');
  assert.ok(s.t3Threads.includes('mcp:t119'));
  // the same thread reported twice is kept once
  applyClaude(s, { type: 'user', timestamp: now(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu119', content: '{"threadId":"mcp:t119"}' }] } });
  assert.equal(new Set(s.t3Threads).size, 100);
});

// ---------------------------------------------------------------- the store

dbTest('the store reads nothing and never throws when the state db is missing', () => {
  const store = new T3Store({ home: path.join(BASE, 'no-such-home'), intervalMs: 0 });
  assert.equal(store.read(Date.now()), false);
  assert.equal(store.byNative.size, 0);
  assert.equal(store.byThread.size, 0);
});

dbTest('the store maps native ids and thread ids, keeps the newest provider row, ignores unknown providers', () => {
  const home = path.join(BASE, 't3-map');
  const { db, file } = openT3(home);
  addThread(db, 'mcp:aaa', 'Title A');
  addThread(db, 'mcp:bbb', 'Title B', 'mcp:aaa', 1);
  addProvider(db, 'mcp:aaa', 'claudeAgent', 'nat-1', { status: 'idle', updatedAt: '2026-12-16T00:00:00.000Z' });
  // the same native session behind several provider rows (it changed
  // provider): the newest updated_at is the current one
  addProvider(db, 'mcp:bbb', 'codex', 'nat-1', { status: 'active', updatedAt: '2026-12-17T00:00:00.000Z' });
  addProvider(db, 'mcp:bbb', 'claudeAgent', 'nat-1', { status: 'idle', updatedAt: '2026-12-15T00:00:00.000Z' });
  addProvider(db, 'mcp:ccc', 'qwentrunc', 'nat-3');
  db.close();
  touch(file);
  const store = new T3Store({ home, intervalMs: 0 });
  store.read(Date.now());
  assert.equal(store.byNative.size, 1);
  const a = store.byNative.get('nat-1');
  assert.equal(a.threadId, 'mcp:bbb');
  assert.equal(a.provider, 'codex');
  assert.equal(a.status, 'active');
  assert.equal(a.title, 'Title B');
  assert.equal(a.parentThreadId, 'mcp:aaa');
  assert.equal(store.byNative.has('nat-3'), false);
  assert.equal(store.byThread.get('mcp:aaa'), 'nat-1');
  assert.equal(store.byThread.get('mcp:bbb'), 'nat-1');
  assert.equal(store.byThread.get('mcp:ccc'), undefined);
});

dbTest('the store re-queries only when the db mtime moves, at most every 2 seconds', () => {
  const home = path.join(BASE, 't3-gate');
  const { db, file } = openT3(home);
  addThread(db, 'mcp:g1', 'first');
  addProvider(db, 'mcp:g1', 'qwen', 'nat-g');
  db.close();
  touch(file);
  const store = new T3Store({ home, intervalMs: 2000 });
  const t0 = Date.UTC(2026, 0, 1);
  assert.equal(store.read(t0), true, 'the first read queries');
  assert.equal(store.byNative.get('nat-g').title, 'first');
  const db2 = new DatabaseSync(file);
  addThread(db2, 'mcp:g1', 'second');
  db2.close();
  touch(file);
  assert.equal(store.read(t0 + 1000), false, 'moved, but inside the 2 s window');
  assert.equal(store.byNative.get('nat-g').title, 'first');
  assert.equal(store.read(t0 + 3000), true, 'the window elapsed: re-query');
  assert.equal(store.byNative.get('nat-g').title, 'second');
  assert.equal(store.read(t0 + 9000), false, 'nothing moved: no query');
});

dbTest('the store defaults to $T3CODE_HOME/userdata/statev2.sqlite', () => {
  const home = path.join(BASE, 't3-default-home');
  const id = uid();
  const { db, file } = openT3(home);
  addThread(db, 'mcp:d1', 'Default path name');
  addProvider(db, 'mcp:d1', 'qwen', id);
  db.close();
  touch(file);
  process.env.T3CODE_HOME = home;
  try {
    const store = new T3Store();
    store.read(Date.now());
    assert.equal(store.byNative.get(id).title, 'Default path name');
  } finally {
    process.env.T3CODE_HOME = path.join(BASE, 't3');
  }
});

// ------------------------------------------------- titles, links, idle, hides

dbTest('a qwen session takes the T3 title over auto titles; a manual rename beats both', () => {
  const home = path.join(BASE, 't3-title-qwen');
  const id = uid();
  qwenLog(id, [
    { type: 'user', timestamp: now(), promptId: 'p1', message: { role: 'user', parts: [{ text: 'hello' }] } },
    { type: 'system', subtype: 'custom_title', systemPayload: { customTitle: 'auto name', titleSource: 'auto' } },
  ]);
  const { db, file } = openT3(home);
  addThread(db, 'mcp:tq', 'T3 name', null, 1);
  addProvider(db, 'mcp:tq', 'qwen', id, { updatedAt: '2026-12-16T00:00:00.000Z' });
  db.close();
  touch(file);
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  const title = () => w.sessions().find((x) => x.id === id).title;
  assert.equal(title(), 'T3 name');

  // an auto sidecar title loses to the T3 title as well
  const side = path.join(BASE, 'qwen', 'projects', 'qp', 'chats', `${id}.title.json`);
  fs.writeFileSync(side, JSON.stringify({ displayName: 'side auto', source: 'auto' }));
  touch(side);
  w.tick();
  assert.equal(title(), 'T3 name');

  // a manual rename beats the T3 title
  fs.writeFileSync(side, JSON.stringify({ displayName: 'manual name', source: 'manual' }));
  touch(side);
  w.tick();
  assert.equal(title(), 'manual name');
});

dbTest('a claude session takes the T3 title unless it was custom-titled', () => {
  const home = path.join(BASE, 't3-title-claude');
  const id = uid();
  const file = path.join(BASE, 'claude', 'projects', 'tc', `${id}.jsonl`);
  claudeLog(id, [
    { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm1', content: [{ type: 'text', text: 'working' }] } },
    { type: 'ai-title', aiTitle: 'AI summary' },
  ], 'tc');
  const { db, file: dbFile } = openT3(home);
  addThread(db, 'mcp:tc', 'T3 claude name');
  addProvider(db, 'mcp:tc', 'claudeAgent', id, { updatedAt: '2026-12-16T00:00:00.000Z' });
  db.close();
  touch(dbFile);
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  assert.equal(w.sessions().find((x) => x.id === id).title, 'T3 claude name');

  // the native rename (custom-title) beats the T3 title
  fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: 'My name' }) + '\n');
  w.tick();
  assert.equal(w.sessions().find((x) => x.id === id).title, 'My name');
});

dbTest('a codex session keeps its session_index name and falls back to the T3 title', () => {
  const home = path.join(BASE, 't3-title-codex');
  const id = uid();
  codexLog(id, [{ timestamp: now(), type: 'session_meta', payload: { id, cwd: '/tmp/x' } }]);
  const { db, file } = openT3(home);
  addThread(db, 'mcp:tx', 'T3 codex name');
  addProvider(db, 'mcp:tx', 'codex', id, { updatedAt: '2026-12-16T00:00:00.000Z' });
  db.close();
  touch(file);
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  assert.equal(w.sessions().find((x) => x.id === id).title, 'T3 codex name');

  const index = path.join(BASE, 'codex', 'session_index.jsonl');
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.appendFileSync(index, JSON.stringify({ id, thread_name: 'index name', updated_at: now() }) + '\n');
  touch(index);
  w.tick();
  assert.equal(w.sessions().find((x) => x.id === id).title, 'index name');
});

dbTest('a delegate child links to the parent session behind the T3 parent thread', () => {
  const home = path.join(BASE, 't3-delegate');
  const childId = uid();
  const parentId = uid();
  qwenLog(childId, [{ type: 'user', timestamp: now(), promptId: 'p1', message: { role: 'user', parts: [{ text: '2+3?' }] } }], 'delegate-q');
  claudeLog(parentId, [{ type: 'user', timestamp: now(), message: { role: 'user', content: 'dispatch' } }], 'delegate-p');
  const { db, file } = openT3(home);
  const parentThread = 'mcp:parent';
  const childThread = 'thread:delegated-task:command%3Amcp%3Aparent%3Adelegate-task%3Achild';
  addThread(db, parentThread, 'parent');
  addThread(db, childThread, 'child', parentThread);
  addProvider(db, parentThread, 'claudeAgent', parentId, { updatedAt: '2026-12-16T00:00:00.000Z' });
  addProvider(db, childThread, 'qwen', childId, { updatedAt: '2026-12-16T00:00:00.000Z' });
  db.close();
  touch(file);
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  const child = w.sessions().find((x) => x.id === childId);
  assert.equal(child.parentId, parentId);
  assert.equal(child.spawnedBy, 'claude');
  assert.equal(child.subagent, true);
});

dbTest('a launcher links every thread it launched, and never overwrites an existing parent', () => {
  const home = path.join(BASE, 't3-launch');
  const callerId = uid();
  const childId = uid();
  const codexChild = uid();
  const knownParent = uid();
  claudeLog(callerId, [
    { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm1', content: [
      { type: 'tool_use', id: 'tu1', name: 'mcp__t3__t3_thread_launch', input: {} },
      { type: 'tool_use', id: 'tu2', name: 'mcp__t3__t3_thread_launch', input: {} },
    ] } },
    { type: 'user', timestamp: now(), message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: '{"threadId":"mcp:launched"}' }] },
      { type: 'tool_result', tool_use_id: 'tu2', content: '{"threadId":"mcp:known"}' },
    ] } },
  ], 'launch-p');
  qwenLog(childId, [{ type: 'user', timestamp: now(), promptId: 'p1', message: { role: 'user', parts: [{ text: 'work' }] } }], 'launch-q');
  // this codex session already knows its parent from its own session_meta
  codexLog(codexChild, [{ timestamp: now(), type: 'session_meta', payload: { id: codexChild, cwd: '/x', parent_thread_id: knownParent } }]);
  const { db, file } = openT3(home);
  addThread(db, 'mcp:launched', 'launched');
  addThread(db, 'mcp:known', 'known');
  addProvider(db, 'mcp:launched', 'qwen', childId, { updatedAt: '2026-12-16T00:00:00.000Z' });
  addProvider(db, 'mcp:known', 'codex', codexChild, { updatedAt: '2026-12-16T00:00:00.000Z' });
  db.close();
  touch(file);
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  const byId = (id2) => w.sessions().find((x) => x.id === id2);
  const child = byId(childId);
  assert.equal(child.parentId, callerId);
  assert.equal(child.spawnedBy, 'claude');
  assert.equal(child.subagent, true);
  // the existing parent wins over the launch link
  const kept = byId(codexChild);
  assert.equal(kept.parentId, knownParent);
  assert.equal(kept.spawnedBy, undefined);
});

dbTest('an idle T3 provider thread newer than the log ends the turn; a stale or active one does not', () => {
  const home = path.join(BASE, 't3-idle');
  const idTool = uid();
  const idStale = uid();
  const idActive = uid();
  const running = (id) => qwenLog(id, [
    { type: 'assistant', timestamp: new Date(Date.now() - 60000).toISOString(), message: { role: 'assistant', parts: [{ functionCall: { id: 'fc1', name: 'run_shell_command', args: { command: 'npm test' } } }] } },
  ], 'idle-q');
  running(idTool);
  running(idStale);
  running(idActive);
  const T0 = Date.now() - 60000;
  const { db, file } = openT3(home);
  addThread(db, 'mcp:i1', 'one');
  addThread(db, 'mcp:i2', 'two');
  addThread(db, 'mcp:i3', 'three');
  addProvider(db, 'mcp:i1', 'qwen', idTool, { status: 'idle', updatedAt: new Date(T0 + 1000).toISOString() });
  addProvider(db, 'mcp:i2', 'qwen', idStale, { status: 'idle', updatedAt: new Date(T0 - 1000).toISOString() });
  addProvider(db, 'mcp:i3', 'qwen', idActive, { status: 'active', updatedAt: new Date(T0 + 1000).toISOString() });
  db.close();
  touch(file);
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  const st = (id) => w.sessions().find((x) => x.id === id);
  // the provider went idle after the last logged event: the turn is over,
  // and with no qwen process of its own (no runtime file) nothing runs it
  assert.equal(st(idTool).status, 'done');
  assert.equal(st(idTool).alive, false);
  assert.notEqual(st(idStale).alive, false);
  assert.notEqual(st(idActive).alive, false);
  // the idle is older than the last logged event: it says nothing
  assert.equal(st(idStale).status, 'tool');
  // the provider is still active
  assert.equal(st(idActive).status, 'tool');
});

dbTest('imported codex sessions are hidden, and the import list is re-read when it changes', () => {
  const id1 = uid();
  const id2 = uid();
  codexLog(id1, [{ timestamp: now(), type: 'session_meta', payload: { id: id1, cwd: '/a' } }]);
  codexLog(id2, [{ timestamp: now(), type: 'session_meta', payload: { id: id2, cwd: '/b' } }]);
  const w = new Watcher({ t3: new T3Store({ home: path.join(BASE, 't3-none'), intervalMs: 0 }) });
  w.tick();
  const codexIds = () => w.sessions().filter((s) => s.agent === 'codex').map((s) => s.id);
  assert.ok(codexIds().includes(id1) && codexIds().includes(id2), 'nothing hidden without an import list');

  const imports = path.join(BASE, 'codex', 'external_agent_session_imports.json');
  const write = (ids) => {
    fs.writeFileSync(imports, JSON.stringify({ records: ids.map((t) => ({ imported_thread_id: t })) }));
    touch(imports);
  };
  write([id1]);
  w.tick();
  assert.ok(!codexIds().includes(id1), 'the imported session is hidden');
  assert.ok(codexIds().includes(id2));

  write([id1, id2]);
  w.tick();
  assert.ok(!codexIds().includes(id1) && !codexIds().includes(id2));

  // a broken list keeps the previous one instead of revealing everything
  fs.writeFileSync(imports, '{ broken');
  touch(imports);
  w.tick();
  assert.ok(!codexIds().includes(id1) && !codexIds().includes(id2));
});

dbTest('a corrupt state db does not stop the watcher', () => {
  const home = path.join(BASE, 't3-corrupt');
  fs.mkdirSync(path.join(home, 'userdata'), { recursive: true });
  fs.writeFileSync(path.join(home, 'userdata', 'statev2.sqlite'), 'not a database at all');
  const id = uid();
  qwenLog(id, [{ type: 'user', timestamp: now(), promptId: 'p1', message: { role: 'user', parts: [{ text: 'hi' }] } }], 'corrupt-q');
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  assert.ok(w.sessions().some((s) => s.id === id), 'the session is still listed, without T3 data');
});
// ------------------------------------------------- review round 2

test('a qwen prompt without a promptId has no result that can end it; an empty user record changes nothing', () => {
  const s = newSession('qwen', 'q-np', 'f');
  const user = (text, promptId) => applyQwen(s, { type: 'user', timestamp: now(), ...(promptId ? { promptId } : {}), message: { role: 'user', parts: [{ text }] } });
  const result = (promptId, state = 'cancelled') => applyQwen(s, { type: 'system', subtype: 'turn_result', timestamp: now(), promptId, systemPayload: { promptId, state } });
  user('first', 'p1');
  user('second'); // no promptId
  result('p1'); // the first turn's late cancel
  assert.equal(s.status, 'thinking');
  assert.equal(s.qwenPromptId, null);
  user('third', 'p3');
  applyQwen(s, { type: 'user', timestamp: now(), promptId: 'p4', message: { role: 'user', parts: [{ text: '' }] } });
  assert.equal(s.qwenPromptId, 'p3');
  result('p3', 'completed');
  assert.equal(s.status, 'done');
});

test('codex launches count only from the T3 namespace (or none), and a delegation names its child before its parent', () => {
  const s = newSession('codex', 'x-ns', 'f');
  const call = (id, name, namespace) => applyCodex(s, { timestamp: now(), type: 'response_item', payload: { type: 'function_call', name, ...(namespace ? { namespace } : {}), call_id: id, arguments: '{}' } });
  const out = (id, output) => applyCodex(s, { timestamp: now(), type: 'response_item', payload: { type: 'function_call_output', call_id: id, output } });
  call('c1', 'delegate_task', 'mcp__other_server');
  call('c0', 'delegate_task', 'mcp__t3_other');
  applyCodex(s, { timestamp: now(), type: 'response_item', payload: { type: 'function_call', name: 'delegate_task', namespace: null, call_id: 'cn', arguments: '{}' } });
  out('cn', '{"childThreadId":"thread:null-ns"}');
  applyCodex(s, { timestamp: now(), type: 'response_item', payload: { type: 'function_call', name: 'delegate_task', namespace: ['mcp__t3'], call_id: 'ca', arguments: '{}' } });
  out('ca', '{"childThreadId":"thread:array-ns"}');
  out('c0', '{"childThreadId":"thread:t3-lookalike"}');
  out('c1', '{"childThreadId":"thread:not-t3"}');
  call('c2', 'delegate_task', 'mcp__t3_code_direct');
  out('c2', '{"threadId":"thread:parent","childThreadId":"thread:child"}');
  call('c3', 't3_thread_launch');
  out('c3', '{"threadId":"mcp:older-codex"}');
  assert.deepEqual(s.t3Threads, ['thread:child', 'mcp:older-codex']);
});

dbTest('what T3 adds (title, parent, done) goes away with the T3 data, and the tracked sessions are never touched', () => {
  const home = path.join(BASE, 't3-revert');
  const callerId = uid();
  const childId = uid();
  const codexId = uid();
  claudeLog(callerId, [
    { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__t3__t3_thread_launch', input: {} }] } },
    { type: 'user', timestamp: now(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '{"threadId":"mcp:rv-child"}' }] } },
  ], 'revert-p');
  qwenLog(childId, [
    { type: 'assistant', timestamp: new Date(Date.now() - 60000).toISOString(), message: { role: 'assistant', parts: [{ functionCall: { id: 'fc1', name: 'run_shell_command', args: { command: 'x' } } }] } },
  ], 'revert-q');
  codexLog(codexId, [{ timestamp: now(), type: 'session_meta', payload: { id: codexId, cwd: '/c' } }]);
  const { db, file } = openT3(home);
  addThread(db, 'mcp:rv-child', 'child title');
  addThread(db, 'mcp:rv-codex', 'codex T3 title');
  addProvider(db, 'mcp:rv-child', 'qwen', childId, { status: 'idle', updatedAt: now() });
  addProvider(db, 'mcp:rv-codex', 'codex', codexId);
  db.close();
  touch(file);
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  const get = (id) => w.sessions().find((x) => x.id === id);
  assert.equal(get(childId).parentId, callerId);
  assert.equal(get(childId).status, 'done');
  assert.equal(get(codexId).title, 'codex T3 title');
  // the trackers keep the logs' own view
  const tracked = [...w.trackers.values()].map((t) => t.session);
  assert.equal(tracked.find((x) => x.id === childId).parentId, null);
  assert.equal(tracked.find((x) => x.id === childId).status, 'tool');
  assert.notEqual(tracked.find((x) => x.id === codexId).title, 'codex T3 title');
  // T3 forgets them
  fs.rmSync(file);
  w.tick();
  assert.equal(get(childId).parentId, null);
  assert.equal(get(childId).status, 'tool');
  assert.notEqual(get(codexId).title, 'codex T3 title');
});

dbTest('no session becomes its own parent or its descendant\'s child, and a hidden import is never a parent', () => {
  const home = path.join(BASE, 't3-cycle');
  const a = uid();
  const b = uid();
  const hidden = uid();
  const orphan = uid();
  const launches = (id, threads, proj) => claudeLog(id, [
    { type: 'assistant', timestamp: now(), message: { role: 'assistant', id: 'm1', content: threads.map((t, i) => ({ type: 'tool_use', id: `tu${i}`, name: 'mcp__t3__t3_thread_launch', input: {} })) } },
    { type: 'user', timestamp: now(), message: { role: 'user', content: threads.map((t, i) => ({ type: 'tool_result', tool_use_id: `tu${i}`, content: `{"threadId":"${t}"}` })) } },
  ], proj);
  // a names its own thread and b's; b names a's: only one direction can stand
  launches(a, ['mcp:cy-a', 'mcp:cy-b'], 'cycle-a');
  launches(b, ['mcp:cy-a'], 'cycle-b');
  codexLog(hidden, [
    { timestamp: now(), type: 'session_meta', payload: { id: hidden, cwd: '/h' } },
    { timestamp: now(), type: 'response_item', payload: { type: 'function_call', name: 't3_thread_launch', call_id: 'h1', arguments: '{}' } },
    { timestamp: now(), type: 'response_item', payload: { type: 'function_call_output', call_id: 'h1', output: '{"threadId":"mcp:cy-orphan"}' } },
  ]);
  qwenLog(orphan, [{ type: 'user', timestamp: now(), promptId: 'p1', message: { role: 'user', parts: [{ text: 'x' }] } }], 'cycle-q');
  const imports = path.join(BASE, 'codex', 'external_agent_session_imports.json');
  const prevImports = fs.existsSync(imports) ? fs.readFileSync(imports) : null;
  fs.writeFileSync(imports, JSON.stringify({ records: [{ imported_thread_id: hidden }] }));
  touch(imports);
  const { db, file } = openT3(home);
  for (const t of ['mcp:cy-a', 'mcp:cy-b', 'mcp:cy-orphan']) addThread(db, t, t);
  addProvider(db, 'mcp:cy-a', 'claudeAgent', a);
  addProvider(db, 'mcp:cy-b', 'claudeAgent', b);
  addProvider(db, 'mcp:cy-orphan', 'qwen', orphan);
  db.close();
  touch(file);
  try {
    const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
    w.tick();
    const get = (id) => w.sessions().find((x) => x.id === id);
    assert.notEqual(get(a).parentId, a);
    assert.ok(!(get(a).parentId === b && get(b).parentId === a), 'no cycle');
    assert.ok(get(a).parentId === b || get(b).parentId === a, 'one link stands');
    assert.equal(get(hidden), undefined);
    assert.equal(get(orphan).parentId, null);
  } finally {
    if (prevImports) fs.writeFileSync(imports, prevImports); else fs.rmSync(imports, { force: true });
    touch(imports);
  }
});

dbTest('one malformed payload does not hide the other threads', () => {
  const home = path.join(BASE, 't3-badjson');
  const { db, file } = openT3(home);
  addThread(db, 'mcp:good', 'good');
  addProvider(db, 'mcp:good', 'qwen', 'nat-good');
  db.prepare('INSERT INTO orchestration_v2_projection_threads (thread_id, title, payload_json) VALUES (?, ?, ?)').run('mcp:bad', 'bad', '{');
  db.prepare('INSERT INTO orchestration_v2_projection_provider_threads (thread_id, provider, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?)')
    .run('mcp:bad', 'qwen', 'idle', now(), '{not json');
  db.close();
  touch(file);
  const store = new T3Store({ home, intervalMs: 0 });
  assert.equal(store.read(Date.now()), true);
  assert.equal(store.byNative.get('nat-good').title, 'good');
});

dbTest('failed queries are reported once per error and retried with a growing backoff', () => {
  const home = path.join(BASE, 't3-backoff');
  fs.mkdirSync(path.join(home, 'userdata'), { recursive: true });
  const file = path.join(home, 'userdata', 'statev2.sqlite');
  fs.writeFileSync(file, 'this is not a sqlite database at all, not even close'.repeat(100));
  const store = new T3Store({ home, intervalMs: 1000 });
  const warn = console.warn;
  const warnings = [];
  console.warn = (m) => warnings.push(m);
  try {
    const T = 10_000_000;
    store.read(T);
    assert.equal(store.failures, 1);
    store.read(T + 1000); // the first retry waits one interval
    assert.equal(store.failures, 2);
    store.read(T + 2500); // the next waits two
    assert.equal(store.failures, 2);
    store.read(T + 3000);
    assert.equal(store.failures, 3);
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = warn;
  }
  // a working db resets the backoff
  fs.rmSync(file);
  const { db } = openT3(home);
  db.close();
  touch(file);
  assert.equal(store.read(10_000_000 + 60_000), true);
  assert.equal(store.failures, 0);
});

dbTest('an imported thread going idle does not end the turn', () => {
  const home = path.join(BASE, 't3-import-idle');
  const id = uid();
  qwenLog(id, [
    { type: 'assistant', timestamp: new Date(Date.now() - 60000).toISOString(), message: { role: 'assistant', parts: [{ functionCall: { id: 'fc1', name: 'run_shell_command', args: { command: 'x' } } }] } },
  ], 'import-idle');
  const { db, file } = openT3(home);
  addThread(db, 'import:abc', 'imported');
  addProvider(db, 'import:abc', 'qwen', id, { status: 'idle', updatedAt: now() });
  db.close();
  touch(file);
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  assert.equal(w.sessions().find((x) => x.id === id).status, 'tool');
});

dbTest('a broken qwen sidecar does not block the log title', () => {
  const home = path.join(BASE, 't3-badside');
  const id = uid();
  qwenLog(id, [
    { type: 'user', timestamp: now(), promptId: 'p1', message: { role: 'user', parts: [{ text: 'x' }] } },
    { type: 'system', subtype: 'custom_title', timestamp: now(), systemPayload: { customTitle: 'log manual', titleSource: 'manual' } },
  ], 'badside');
  fs.writeFileSync(path.join(BASE, 'qwen', 'projects', 'badside', 'chats', `${id}.title.json`), '{ broken');
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }) });
  w.tick();
  const t = [...w.trackers.values()].find((x) => x.session.id === id);
  assert.equal(w.sessions().find((x) => x.id === id).title, 'log manual');
  // this version of the file is not read again
  assert.notEqual(t.title.stamp, null);
});

dbTest('a broken import list is not remembered as read, so it is tried again', () => {
  const imports = path.join(BASE, 'codex', 'external_agent_session_imports.json');
  const prev = fs.existsSync(imports) ? fs.readFileSync(imports) : null;
  try {
    fs.writeFileSync(imports, '{ broken');
    touch(imports);
    const w = new Watcher({ t3: new T3Store({ home: path.join(BASE, 't3-none2'), intervalMs: 0 }) });
    assert.equal(w.loadCodexImports(), false);
    assert.equal(w.codexImportsStamp, null);
  } finally {
    if (prev) fs.writeFileSync(imports, prev); else fs.rmSync(imports, { force: true });
    touch(imports);
  }
});

test('a parent link is refused however long the ancestry that leads back to the child', () => {
  const { linkParent } = require('../src/watcher');
  // s1 <- s2 <- … <- s30: each one's parent is the previous
  const chain = Array.from({ length: 30 }, (_, i) => ({ id: `s${i + 1}`, agent: 'claude', parentId: i ? `s${i}` : null }));
  const byId = new Map(chain.map((s) => [s.id, s]));
  assert.equal(linkParent(chain[0], chain[29], byId), false);
  assert.equal(chain[0].parentId, null);
  // an existing loop above the parent ends the walk instead of spinning
  const a = { id: 'a', agent: 'claude', parentId: 'b' };
  const b = { id: 'b', agent: 'claude', parentId: 'a' };
  const c = { id: 'c', agent: 'qwen', parentId: null };
  const m = new Map([[a.id, a], [b.id, b], [c.id, c]]);
  assert.equal(linkParent(c, a, m), true);
  assert.equal(c.parentId, 'a');
});

dbTest('the store waits for a busy db through a pragma every node:sqlite release understands', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 't3.js'), 'utf8');
  assert.match(src, /PRAGMA busy_timeout = \d+/);
  // and a read-only connection accepts it
  const home = path.join(BASE, 't3-pragma');
  const { db, file } = openT3(home);
  db.close();
  const ro = new DatabaseSync(file, { readOnly: true });
  ro.exec('PRAGMA busy_timeout = 1000');
  ro.close();
});

dbTest('an idle T3 qwen thread whose own process still runs keeps its seat; a new turn brings a left one back', () => {
  const home = path.join(BASE, 't3-idle-rt');
  const idRt = uid();
  const idBack = uid();
  const T0 = Date.now() - 60000;
  const done = (id) => qwenLog(id, [
    { type: 'user', timestamp: new Date(T0).toISOString(), promptId: 'p1', message: { role: 'user', parts: [{ text: 'hi' }] } },
    { type: 'system', timestamp: new Date(T0).toISOString(), subtype: 'turn_result', promptId: 'p1', systemPayload: { promptId: 'p1', state: 'completed' } },
  ], 'idle-rt');
  done(idRt);
  done(idBack);
  const started = Date.now() - 120000;
  fs.writeFileSync(path.join(BASE, 'qwen', 'projects', 'idle-rt', 'chats', `${idRt}.runtime.json`), JSON.stringify({ pid: 97531, started_at: started / 1000 }));
  const d = new Date(started - 500);
  const ls = `${d.toDateString().slice(0, 10)} ${d.toTimeString().slice(0, 8)} ${d.getFullYear()}`;
  const { db, file } = openT3(home);
  addThread(db, 'mcp:r1', 'rt');
  addThread(db, 'mcp:r2', 'back');
  addProvider(db, 'mcp:r1', 'qwen', idRt, { status: 'idle', updatedAt: new Date(T0 + 1000).toISOString() });
  addProvider(db, 'mcp:r2', 'qwen', idBack, { status: 'idle', updatedAt: new Date(T0 + 1000).toISOString() });
  db.close();
  touch(file);
  const w = new Watcher({ t3: new T3Store({ home, intervalMs: 0 }), psQuery: () => `97531 ${ls} /opt/homebrew/bin/node\n` });
  w.tick();
  const st = (id) => w.sessions().find((x) => x.id === id);
  // its CLI process is alive: an idle T3 thread does not send it away
  assert.notEqual(st(idRt).alive, false);
  assert.equal(st(idBack).alive, false);
  // a new turn after the idle: back in the office
  fs.appendFileSync(path.join(BASE, 'qwen', 'projects', 'idle-rt', 'chats', `${idBack}.jsonl`),
    JSON.stringify({ type: 'user', timestamp: now(), promptId: 'p2', message: { role: 'user', parts: [{ text: 'again' }] } }) + '\n');
  w.tick();
  assert.notEqual(st(idBack).alive, false);
});
