'use strict';

// Qwen Code is the fourth agent: ~/.qwen/projects/<project>/chats/*.jsonl,
// plus jobs the local-llm-delegate plugin dispatches into their own worktree
// under <state>/jobs/<jobId>/home/.qwen/projects. A dispatched job session is
// a subagent of the Claude session whose tool result queued it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// watcher.js resolves its directories at require time.
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-qwen-'));
process.env.CLAUDE_CONFIG_DIR = path.join(BASE, 'claude');
process.env.CODEX_HOME = path.join(BASE, 'codex');
process.env.GEMINI_CLI_HOME = path.join(BASE, 'gemini');
process.env.QWEN_HOME = path.join(BASE, 'qwen');
process.env.LOCAL_LLM_STATE_DIR = path.join(BASE, 'llm-state');
const { Watcher } = require('../src/watcher');
const { newSession, applyQwen } = require('../src/parsers');
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));

const now = () => new Date().toISOString();
// job ids carry their local start date, and the watcher skips old days
const DAY = ((d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`)(new Date());
const qwenSession = () => newSession('qwen', 'x', 'f');

test('a thought never becomes the reply', () => {
  const s = qwenSession();
  applyQwen(s, { type: 'assistant', timestamp: now(), message: { role: 'assistant', parts: [{ text: 'secret plan', thought: true }] } });
  assert.equal(s.status, 'thinking');
  assert.equal(s.reply, null);
});

test('a pending call keeps the session on tool until its result lands', () => {
  const s = qwenSession();
  applyQwen(s, {
    type: 'assistant', timestamp: now(),
    message: { role: 'assistant', parts: [
      { functionCall: { id: 'a', name: 'read_file', args: { file_path: '/r/x.js' } } },
      { functionCall: { id: 'b', name: 'run_shell_command', args: { command: 'npm test' } } },
    ] },
  });
  assert.equal(s.status, 'tool');
  applyQwen(s, {
    type: 'tool_result', timestamp: now(),
    message: { role: 'user', parts: [{ functionResponse: { id: 'a', name: 'read_file', response: {} } }] },
    toolCallResult: { callId: 'a', status: 'success' },
  });
  assert.equal(s.status, 'tool');
  applyQwen(s, {
    type: 'tool_result', timestamp: now(),
    message: { role: 'user', parts: [{ functionResponse: { id: 'b', name: 'run_shell_command', response: {} } }] },
    toolCallResult: { callId: 'b', status: 'success' },
  });
  assert.equal(s.status, 'thinking');
});

test('a question to you is waiting, even beside a running call', () => {
  const s = qwenSession();
  applyQwen(s, { type: 'assistant', timestamp: now(), message: { role: 'model', parts: [
    { functionCall: { id: 'q', name: 'ask_user_question', args: { questions: [] } } },
    { functionCall: { id: 'r', name: 'read_file', args: { file_path: '/r/y.js' } } },
  ] } });
  assert.equal(s.status, 'waiting');
  applyQwen(s, { type: 'tool_result', timestamp: now(), message: { role: 'user', parts: [{ functionResponse: { id: 'q', name: 'ask_user_question', response: {} } }] } });
  assert.equal(s.status, 'tool');
  assert.equal(s.activity, 'read_file y.js');
});

test('a plain reply is typing, and the model comes from the record', () => {
  const s = qwenSession();
  applyQwen(s, { type: 'assistant', timestamp: now(), model: 'qwen3-coder', message: { role: 'assistant', parts: [{ text: 'done!' }] } });
  assert.equal(s.status, 'typing');
  assert.equal(s.reply, 'done!');
  assert.equal(s.model, 'qwen3-coder');
});

test('system records change nothing', () => {
  const s = qwenSession();
  const t0 = now();
  applyQwen(s, { type: 'user', timestamp: t0, message: { role: 'user', parts: [{ text: 'hi' }] } });
  const status = s.status, lastEventAt = s.lastEventAt;
  applyQwen(s, { type: 'system', subtype: 'ui_telemetry', timestamp: new Date(Date.parse(t0) + 60000).toISOString() });
  assert.equal(s.status, status);
  assert.equal(s.lastEventAt, lastEventAt);
});

test('a user message sets the prompt and the model from executionContext', () => {
  const s = qwenSession();
  applyQwen(s, { type: 'user', timestamp: now(), executionContext: { modelId: 'qwen-max' }, message: { role: 'user', parts: [{ text: 'do the thing' }] } });
  assert.equal(s.prompt, 'do the thing');
  assert.equal(s.status, 'thinking');
  assert.equal(s.model, 'qwen-max');
});

test('a qwen chat is found and its ledger file is ignored', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-demo', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 's1.jsonl'), JSON.stringify({ type: 'user', timestamp: now(), cwd: '/p/demo', sessionId: 's1', message: { role: 'user', parts: [{ text: 'hello' }] } }) + '\n');
  fs.writeFileSync(path.join(dir, 's1.ledger.jsonl'), JSON.stringify({ type: 'user', timestamp: now(), cwd: '/p/demo', message: { role: 'user', parts: [{ text: 'ledger' }] } }) + '\n');
  const w = new Watcher({ hours: 24 });
  w.tick();
  const qs = w.sessions().filter((x) => x.agent === 'qwen');
  assert.equal(qs.length, 1);
  assert.equal(qs[0].id, 's1');
  assert.equal(qs[0].cwd, '/p/demo');
});

test('a qwen chat loads its manual title and detects sidecar-only renames', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-rename', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rename.jsonl'), JSON.stringify({
    type: 'user', timestamp: now(), message: { parts: [{ text: 'first prompt' }] },
  }) + '\n');
  const sidecar = path.join(dir, 'rename.title.json');
  const start = Date.now();
  const setTitle = (displayName, source, offset) => {
    const at = new Date(start + offset);
    const pending = sidecar + '.tmp';
    fs.writeFileSync(pending, JSON.stringify({ version: 1, displayName, source, updatedAt: at.toISOString() }));
    fs.utimesSync(pending, at, at);
    fs.renameSync(pending, sidecar);
  };

  setTitle('TG-2604', 'manual', -4000);
  const w = new Watcher();
  let changes = 0;
  w.on('change', () => changes++);
  const session = () => w.sessions().find((s) => s.id === 'rename');
  w.tick();
  assert.equal(session().title, 'TG-2604');

  setTitle('第二個名稱', 'manual', -4000);
  w.tick();
  assert.equal(session().title, '第二個名稱');
  assert.equal(changes, 2);

  fs.writeFileSync(sidecar, '{');
  w.tick();
  assert.equal(session().title, '第二個名稱');
  assert.equal(changes, 2);

  setTitle('first prompt', 'prompt', -2000);
  w.tick();
  assert.equal(session().title, null);
  assert.equal(session().prompt, 'first prompt');
  assert.equal(changes, 3);

  const longTitle = 'x'.repeat(199) + '🤖 and more';
  setTitle(longTitle, 'manual', -2000);
  w.tick();
  assert.equal(session().title, 'x'.repeat(199));
  assert.equal(changes, 4);

  fs.unlinkSync(sidecar);
  w.tick();
  assert.equal(session().title, null);
  assert.equal(changes, 5);
});

test('a qwen chat disappears when its transcript is deleted before the next scan', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-deleted', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'deleted.jsonl');
  const line = JSON.stringify({ type: 'user', timestamp: now(), message: { parts: [{ text: 'hello' }] } }) + '\n';
  fs.writeFileSync(file, line);
  fs.writeFileSync(path.join(dir, 'retained.jsonl'), line);
  fs.writeFileSync(path.join(dir, 'deleted.title.json'), JSON.stringify({ source: 'manual', displayName: 'old title' }));

  const w = new Watcher();
  let changes = 0;
  w.on('change', () => changes++);
  w.tick();
  const has = (id) => w.sessions().some((s) => s.id === id);
  assert.ok(has('deleted'));
  fs.unlinkSync(file);
  w.lastScan = 0;
  w.tick();
  assert.equal(has('deleted'), false);
  assert.ok(has('retained'));
  assert.equal(changes, 2);
});

test('a dispatched job session links back to the claude session that queued it', () => {
  const jobId = `j_${DAY}_0123abcd`;
  const jobDir = path.join(BASE, 'llm-state', 'jobs', jobId);
  fs.mkdirSync(path.join(jobDir, 'home', '.qwen', 'projects', '-wt', 'chats'), { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'request.json'), JSON.stringify({ repo: '/p/repo', instruction: 'Fix the bug\nmore' }));
  fs.writeFileSync(path.join(jobDir, 'home', '.qwen', 'projects', '-wt', 'chats', 's2.jsonl'), JSON.stringify({ type: 'user', timestamp: now(), cwd: '/wt/path', message: { role: 'user', parts: [{ text: 'go' }] } }) + '\n');
  const claudeDir = path.join(BASE, 'claude', 'projects', '-p-repo');
  fs.mkdirSync(claudeDir, { recursive: true });
  const line = (o) => JSON.stringify({ timestamp: now(), cwd: '/p/repo', ...o }) + '\n';
  const result = (id, text) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
  const call = (id, name) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] } });
  // another session only printed the job's state.json: not its parent
  fs.writeFileSync(path.join(claudeDir, 'c0.jsonl'),
    call('b1', 'Bash') + result('b1', '{"job_id": "' + jobId + '", "status": "running"}'));
  fs.writeFileSync(path.join(claudeDir, 'c1.jsonl'),
    call('t1', 'mcp__local_llm__delegate_local') + result('t1', '{"status": "queued", "job_id": "' + jobId + '"}'));
  const w = new Watcher({ hours: 24 });
  w.tick();
  const s = w.sessions().find((x) => x.id === 's2');
  assert.ok(s, 'the job session shows up');
  assert.equal(s.agent, 'qwen');
  assert.equal(s.subagent, true);
  assert.equal(s.jobId, jobId);
  assert.equal(s.cwd, '/p/repo');
  assert.equal(s.task, 'Fix the bug');
  assert.equal(s.parentId, 'c1');
  assert.equal(s.spawnedBy, 'claude');
});

test('a call in the head of a big log, answered in the skipped middle, is not left pending', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-big', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (o) => JSON.stringify({ timestamp: now(), cwd: '/p/big', ...o }) + '\n';
  const pad = 'x'.repeat(4000);
  let body = rec({ type: 'assistant', message: { role: 'model', parts: [{ functionCall: { id: 'h1', name: 'read_file', args: { file_path: '/p/big/a.js' } } }] } });
  body += rec({ type: 'tool_result', message: { role: 'user', parts: [{ functionResponse: { id: 'h1', name: 'read_file', response: { output: pad } } }] } });
  // push the answer out of the head and the end out of the tail window
  while (Buffer.byteLength(body) < 1400 * 1024) body += rec({ type: 'system', subtype: 'ui_telemetry', systemPayload: { pad } });
  body += rec({ type: 'assistant', message: { role: 'model', parts: [{ text: 'all done' }] } });
  const lines = body.split('\n');
  // move the result past the 128 KB head and before the last 768 KB (tail):
  // ~60 lines of ~4 KB sit at ~250 KB, in the middle the watcher skips
  const result = lines.splice(1, 1)[0];
  lines.splice(60, 0, result);
  fs.writeFileSync(path.join(dir, 'big.jsonl'), lines.join('\n'));
  const w = new Watcher({ hours: 24 });
  w.tick();
  const s = w.sessions().find((x) => x.id === 'big');
  assert.equal(s.status, 'typing');
  assert.equal(s.reply, 'all done');
});

test('a job cut off mid-call ends with its state.json, not on a stuck tool', () => {
  const mk = (jobId, status) => {
    const jobDir = path.join(BASE, 'llm-state', 'jobs', jobId);
    const chats = path.join(jobDir, 'home', '.qwen', 'projects', '-wt', 'chats');
    fs.mkdirSync(chats, { recursive: true });
    fs.writeFileSync(path.join(jobDir, 'request.json'), JSON.stringify({ repo: '/p/repo', instruction: 'x' }));
    fs.writeFileSync(path.join(chats, jobId + '.jsonl'), JSON.stringify({ type: 'assistant', timestamp: now(), cwd: '/wt',
      message: { role: 'model', parts: [{ functionCall: { id: 'z', name: 'read_file', args: { file_path: '/wt/a.js' } } }] } }) + '\n');
    fs.writeFileSync(path.join(jobDir, 'state.json'), JSON.stringify(status));
  };
  mk(`j_${DAY}_0000aaa1`, { status: 'running' });
  mk(`j_${DAY}_0000aaa2`, { status: 'incomplete', result: { reason: 'budget' } });
  mk(`j_${DAY}_0000aaa3`, { status: 'cancelled' });
  mk(`j_${DAY}_0000aaa4`, { status: 'error', error: { code: 'qwen_failed', message: 'Qwen Code exited' } });
  const w = new Watcher({ hours: 24 });
  w.tick();
  const by = (id) => w.sessions().find((x) => x.id === id);
  assert.equal(by(`j_${DAY}_0000aaa1`).status, 'tool');
  // cut off by its budget: interrupted, not finished
  assert.equal(by(`j_${DAY}_0000aaa2`).status, 'interrupted');
  assert.equal(by(`j_${DAY}_0000aaa2`).activity, null);
  assert.equal(by(`j_${DAY}_0000aaa3`).status, 'interrupted');
  // a failed job is its parent's to handle: never in "needs you"
  assert.equal(by(`j_${DAY}_0000aaa4`).status, 'interrupted');
  assert.equal(by(`j_${DAY}_0000aaa4`).error, 'Qwen Code exited');
  // the running one finishing later is picked up on a later tick
  const f = path.join(BASE, 'llm-state', 'jobs', `j_${DAY}_0000aaa1`, 'state.json');
  fs.writeFileSync(f, JSON.stringify({ status: 'ok' }));
  fs.utimesSync(f, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
  w.tick();
  assert.equal(by(`j_${DAY}_0000aaa1`).status, 'done');
});

test('a session that only polled a job is not its parent when another dispatched it', () => {
  const jobId = `j_${DAY}_0123ab99`;
  const jobDir = path.join(BASE, 'llm-state', 'jobs', jobId);
  fs.mkdirSync(path.join(jobDir, 'home', '.qwen', 'projects', '-wt', 'chats'), { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'home', '.qwen', 'projects', '-wt', 'chats', 's9.jsonl'), JSON.stringify({ type: 'user', timestamp: now(), cwd: '/wt', message: { role: 'user', parts: [{ text: 'go' }] } }) + '\n');
  // request.json shows up only after the log: picked up on a later tick
  const dir = path.join(BASE, 'claude', 'projects', '-p-poll');
  fs.mkdirSync(dir, { recursive: true });
  const line = (o) => JSON.stringify({ timestamp: now(), cwd: '/p/poll', ...o }) + '\n';
  const result = (id, text) => line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
  const call = (id, name) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] } });
  const body = '{"status": "running", "job_id": "' + jobId + '"}';
  fs.writeFileSync(path.join(dir, 'a0.jsonl'), call('w1', 'mcp__local_llm__local_job_result') + result('w1', body));
  fs.writeFileSync(path.join(dir, 'a1.jsonl'), call('d1', 'mcp__local_llm__delegate_local') + result('d1', body));
  const w = new Watcher({ hours: 24 });
  w.tick();
  const s = () => w.sessions().find((x) => x.id === 's9');
  assert.equal(s().parentId, 'a1');
  assert.equal(s().task ?? null, null);
  fs.writeFileSync(path.join(jobDir, 'request.json'), JSON.stringify({ repo: '/p/poll', instruction: 'Late task' }));
  w.tick();
  assert.equal(s().task, 'Late task');
  assert.equal(s().cwd, '/p/poll');
});

test('privacy mode hides a job error message', () => {
  const { snapshot } = require('../src/server');
  const sess = { ...qwenSession(), id: 'e1', status: 'interrupted', error: 'stderr: /Users/someone/secret', lastEventAt: Date.now() };
  const out = snapshot({ sessions: () => [sess] }, { privacy: true, demo: true }).sessions[0];
  assert.equal(out.error, 'Error');
  const open = snapshot({ sessions: () => [sess] }, { privacy: false, demo: true }).sessions[0];
  assert.equal(open.error, 'stderr: /Users/someone/secret');
});

test('a dispatch buried in the skipped middle of a big parent log still links the job', () => {
  const jobId = `j_${DAY}_0123abee`;
  const jobDir = path.join(BASE, 'llm-state', 'jobs', jobId);
  const chats = path.join(jobDir, 'home', '.qwen', 'projects', '-wt', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  fs.writeFileSync(path.join(chats, 'sb.jsonl'), JSON.stringify({ type: 'user', timestamp: now(), cwd: '/wt', message: { role: 'user', parts: [{ text: 'go' }] } }) + '\n');
  const dir = path.join(BASE, 'claude', 'projects', '-p-long');
  fs.mkdirSync(dir, { recursive: true });
  const line = (o) => JSON.stringify({ timestamp: now(), cwd: '/p/long', ...o }) + '\n';
  const pad = 'y'.repeat(4000);
  const text = (t) => line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
  let body = '';
  while (Buffer.byteLength(body) < 250 * 1024) body += text(pad);
  // the dispatch: past the 128 KB head, before the last 768 KB
  body += line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_buried', name: 'mcp__local_llm__delegate_local', input: {} }] } });
  body += line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_buried', content: [{ type: 'text', text: '{"status": "queued", "job_id": "' + jobId + '"}' }] }] } });
  while (Buffer.byteLength(body) < 1200 * 1024) body += text(pad);
  fs.writeFileSync(path.join(dir, 'long.jsonl'), body);
  const w = new Watcher({ hours: 24 });
  w.tick();
  assert.equal(w.sessions().find((x) => x.id === 'sb').parentId, 'long');
});

test('a broken request.json does not stop the session from appearing', () => {
  const jobId = `j_${DAY}_beef0001`;
  const jobDir = path.join(BASE, 'llm-state', 'jobs', jobId);
  fs.mkdirSync(path.join(jobDir, 'home', '.qwen', 'projects', '-wt', 'chats'), { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'request.json'), '{ not json');
  fs.writeFileSync(path.join(jobDir, 'home', '.qwen', 'projects', '-wt', 'chats', 's3.jsonl'), JSON.stringify({ type: 'user', timestamp: now(), cwd: '/wt/path', message: { role: 'user', parts: [{ text: 'go' }] } }) + '\n');
  const w = new Watcher({ hours: 24 });
  assert.doesNotThrow(() => w.tick());
  assert.ok(w.sessions().some((x) => x.id === 's3'));
});
