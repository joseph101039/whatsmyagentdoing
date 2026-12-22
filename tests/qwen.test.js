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
process.env.T3CODE_HOME = path.join(BASE, 't3'); // never the developer's real T3 db
process.env.GEMINI_CLI_HOME = path.join(BASE, 'gemini');
process.env.QWEN_HOME = path.join(BASE, 'qwen');
process.env.XDG_DATA_HOME = path.join(BASE, 'xdg'); // Muse sessions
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

test('without AgentDeck a qwen session whose process is gone still says it is not alive', () => {
  const { snapshot } = require('../src/server');
  const gone = { ...qwenSession(), id: 'gone1', status: 'interrupted', alive: false, lastEventAt: Date.now() };
  const live = { ...qwenSession(), id: 'live1', status: 'thinking', lastEventAt: Date.now() };
  const out = snapshot({ sessions: () => [gone, live] }, { privacy: false, demo: true }).sessions;
  assert.equal(out.find((s) => s.id === 'gone1').alive, false);
  // presence the logs did not decide stays unsaid
  assert.equal('alive' in out.find((s) => s.id === 'live1'), false);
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

// ---- turn end signal, title records, runtime.json liveness

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n) => String(n).padStart(2, '0');
// the shape of `ps -o lstart=`, in local time
const lstart = (ms) => {
  const d = new Date(ms);
  return `${WD[d.getDay()]} ${MO[d.getMonth()]} ${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${d.getFullYear()}`;
};
const userRec = (promptId, text) => ({ type: 'user', timestamp: now(), promptId, message: { role: 'user', parts: [{ text }] } });
const callRec = () => ({ type: 'assistant', timestamp: now(), message: { role: 'model', parts: [{ functionCall: { id: 'a', name: 'run_shell_command', args: { command: 'npm test' } } }] } });
const turnResult = (promptId, state) => ({ type: 'system', subtype: 'turn_result', promptId, systemPayload: { promptId, state } });

test('the current turn is ended by its turn_result: cancelled interrupted, failed/error error, completed done', () => {
  const s = qwenSession();
  applyQwen(s, userRec('p1', 'go'));
  applyQwen(s, callRec());
  assert.equal(s.status, 'tool');
  applyQwen(s, turnResult('p1', 'cancelled'));
  assert.equal(s.status, 'interrupted');
  assert.equal(s.activity, null);
  for (const state of ['failed', 'error']) {
    const t = qwenSession();
    applyQwen(t, userRec('p1', 'go'));
    applyQwen(t, callRec());
    applyQwen(t, turnResult('p1', state));
    assert.equal(t.status, 'error', state);
  }
  const d = qwenSession();
  applyQwen(d, userRec('p1', 'go'));
  applyQwen(d, callRec());
  applyQwen(d, turnResult('p1', 'completed'));
  assert.equal(d.status, 'done');
  // the turn end clears the pending calls
  assert.equal(d.qwenPending.size, 0);
});

test('a turn_result whose promptId is not the current turn is ignored', () => {
  const s = qwenSession();
  applyQwen(s, userRec('p1', 'first'));
  applyQwen(s, callRec());
  // a new turn starts; the cancel of p1 lands late
  applyQwen(s, userRec('p2', 'second'));
  applyQwen(s, turnResult('p1', 'cancelled'));
  assert.equal(s.status, 'thinking');
  applyQwen(s, turnResult('p2', 'completed'));
  assert.equal(s.status, 'done');
});

test('a system custom_title records a manual or auto title without touching the status', () => {
  const s = qwenSession();
  applyQwen(s, userRec('p1', 'hi'));
  applyQwen(s, { type: 'system', subtype: 'custom_title', timestamp: now(), systemPayload: { customTitle: '手動名', titleSource: 'manual' } });
  assert.deepEqual(s.qwenTitle, { text: '手動名', source: 'manual' });
  assert.equal(s.status, 'thinking');
  const lastEventAt = s.lastEventAt;
  // an auto title never replaces the name you gave…
  applyQwen(s, { type: 'system', subtype: 'custom_title', timestamp: now(), systemPayload: { customTitle: '自動名' } });
  assert.deepEqual(s.qwenTitle, { text: '手動名', source: 'manual' });
  assert.equal(s.lastEventAt, lastEventAt);
  // …a newer manual one does
  applyQwen(s, { type: 'system', subtype: 'custom_title', timestamp: now(), systemPayload: { customTitle: '新名', titleSource: 'manual' } });
  assert.deepEqual(s.qwenTitle, { text: '新名', source: 'manual' });
  const a = qwenSession();
  applyQwen(a, { type: 'system', subtype: 'custom_title', timestamp: now(), systemPayload: { customTitle: '自動名' } });
  assert.deepEqual(a.qwenTitle, { text: '自動名', source: 'auto' });
});

test('a qwen chat title: manual beats an auto sidecar, the sidecar beats an auto log title', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-titles', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (o) => JSON.stringify({ timestamp: now(), ...o }) + '\n';
  fs.writeFileSync(path.join(dir, 'ct.jsonl'),
    rec({ type: 'user', message: { role: 'user', parts: [{ text: '提示文字' }] } }) +
    rec({ type: 'system', subtype: 'custom_title', systemPayload: { customTitle: '手動名', titleSource: 'manual' } }));
  fs.writeFileSync(path.join(dir, 'auto.jsonl'),
    rec({ type: 'user', message: { role: 'user', parts: [{ text: 'p' }] } }) +
    rec({ type: 'system', subtype: 'custom_title', systemPayload: { customTitle: '舊自動', titleSource: 'auto' } }));
  const w = new Watcher();
  w.tick();
  const title = (id) => w.sessions().find((s) => s.id === id).title;
  // no sidecar: the log's titles show
  assert.equal(title('ct'), '手動名');
  assert.equal(title('auto'), '舊自動');
  const side = (id, displayName, source) => fs.writeFileSync(path.join(dir, `${id}.title.json`), JSON.stringify({ version: 1, displayName, source, updatedAt: now() }));
  side('ct', '自動名', 'auto');
  w.tick();
  assert.equal(title('ct'), '手動名'); // manual beats an auto sidecar
  side('auto', '新自動', 'auto');
  w.tick();
  assert.equal(title('auto'), '新自動'); // the sidecar is the current state: it wins among autos
});

test('a qwen session is dead when its runtime pid is gone, reused or not node', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-live', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (o) => JSON.stringify({ timestamp: now(), ...o }) + '\n';
  const toolChat = rec({ type: 'user', message: { role: 'user', parts: [{ text: 'go' }] } }) +
    rec({ type: 'assistant', message: { role: 'model', parts: [{ functionCall: { id: 'a', name: 'run_shell_command', args: { command: 'x' } } }] } });
  for (const id of ['deadgone', 'reused', 'notnode', 'live1', 'live2', 'boundary', 'notui']) fs.writeFileSync(path.join(dir, `${id}.jsonl`), toolChat);
  fs.writeFileSync(path.join(dir, 'done1.jsonl'),
    rec({ type: 'user', promptId: 'p1', message: { role: 'user', parts: [{ text: 'go' }] } }) +
    rec({ type: 'system', subtype: 'turn_result', promptId: 'p1', systemPayload: { promptId: 'p1', state: 'completed' } }));
  const started = Date.now() - 60000;
  const runtime = (id, pid) => fs.writeFileSync(path.join(dir, `${id}.runtime.json`), JSON.stringify({ schema_version: 1, pid, started_at: started / 1000 }));
  runtime('deadgone', 111111); // not in the ps output: the process is gone
  runtime('live1', 222222);    // alive: started before the runtime file, a node process
  runtime('reused', 333333);   // pid reused: the new process started a minute later
  runtime('notnode', 444444);  // pid taken over by another program
  runtime('live2', 555555);    // alive: comm is the qwen binary
  runtime('boundary', 888888); // started exactly 2 s after started_at: still the same process
  runtime('done1', 666666);    // a finished turn whose process is gone
  let calls = 0;
  const seen = [];
  const w = new Watcher({
    psQuery: (pids) => {
      calls++;
      seen.push([...pids].sort((a, b) => a - b));
      return [
        `222222 ${lstart(started + 500)} /opt/homebrew/Cellar/node/25.0.0/bin/node`,
        `333333 ${lstart(started + 60000)} /usr/sbin/systemstats`,
        `444444 ${lstart(started + 100)} /usr/libexec/xpcproxy`,
        `555555 ${lstart(started)} /opt/homebrew/bin/qwen`,
        `888888 ${lstart(started + 2000)} /opt/homebrew/bin/node`,
      ].join('\n');
    },
  });
  w.tick();
  const by = (id) => w.sessions().find((s) => s.id === id);
  assert.equal(by('deadgone').alive, false);
  assert.equal(by('deadgone').status, 'interrupted');
  assert.equal(by('reused').alive, false);
  assert.equal(by('reused').status, 'interrupted');
  assert.equal(by('notnode').alive, false);
  assert.equal(by('notnode').status, 'interrupted');
  // alive: presence stays undecided and the status is untouched
  assert.equal(by('live1').alive, undefined);
  assert.equal(by('live1').status, 'tool');
  assert.equal(by('live2').alive, undefined);
  assert.equal(by('live2').status, 'tool');
  assert.equal(by('boundary').alive, undefined);
  assert.equal(by('boundary').status, 'tool');
  // no runtime.json (T3 / Desktop): never touched, not even in the ps batch
  assert.equal(by('notui').alive, undefined);
  assert.equal(by('notui').status, 'tool');
  // a finished turn keeps its status; the seat frees up
  assert.equal(by('done1').alive, false);
  assert.equal(by('done1').status, 'done');
  // one tick: one batched ps query over every runtime pid, cached for 5 s
  assert.equal(calls, 1);
  assert.deepEqual(seen[0], [111111, 222222, 333333, 444444, 555555, 666666, 888888]);
  w.tick();
  assert.equal(calls, 1);
});

test('a failing ps query defers the verdict instead of marking the session dead', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-psfail', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (o) => JSON.stringify({ timestamp: now(), ...o }) + '\n';
  fs.writeFileSync(path.join(dir, 'crash.jsonl'),
    rec({ type: 'user', message: { role: 'user', parts: [{ text: 'go' }] } }) +
    rec({ type: 'assistant', message: { role: 'model', parts: [{ functionCall: { id: 'a', name: 'run_shell_command', args: { command: 'x' } } }] } }));
  fs.writeFileSync(path.join(dir, 'crash.runtime.json'), JSON.stringify({ pid: 777777, started_at: (Date.now() - 1000) / 1000 }));
  let mode = 'throw';
  const w = new Watcher({
    psQuery: () => {
      if (mode === 'throw') throw new Error('spawn ps ENOENT');
      if (mode === 'null') return null;
      return ''; // recovered: pid 777777 is not in the output
    },
  });
  const tracker = () => w.trackers.get(path.join(dir, 'crash.jsonl'));
  const status = () => w.sessions().find((x) => x.id === 'crash');
  // a ps that could not run decides nothing: alive stays undecided
  assert.doesNotThrow(() => w.tick());
  assert.equal(status().alive, undefined);
  assert.equal(status().status, 'tool');
  // neither does a null answer
  mode = 'null';
  tracker().rt.checkedAt = 0; // let the 5 s cache expire
  w.tick();
  assert.equal(status().alive, undefined);
  assert.equal(status().status, 'tool');
  // only when ps runs again and reports no process is it dead
  mode = 'gone';
  tracker().rt.checkedAt = 0;
  w.tick();
  assert.equal(status().alive, false);
  assert.equal(status().status, 'interrupted');
});

test('a finished qwen session whose process exits leaves the office with a change event', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-doneexit', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (o) => JSON.stringify({ timestamp: now(), ...o }) + '\n';
  fs.writeFileSync(path.join(dir, 'doneexit.jsonl'),
    rec({ type: 'user', promptId: 'p1', message: { role: 'user', parts: [{ text: 'hi' }] } }) +
    rec({ type: 'assistant', message: { role: 'model', parts: [{ text: 'hello' }] } }) +
    rec({ type: 'system', subtype: 'turn_result', promptId: 'p1', systemPayload: { promptId: 'p1', state: 'completed' } }));
  const started = Date.now() - 1000;
  fs.writeFileSync(path.join(dir, 'doneexit.runtime.json'), JSON.stringify({ pid: 246802, started_at: started / 1000 }));
  const d = new Date(started - 500);
  const lstart = `${d.toDateString().slice(0, 10)} ${d.toTimeString().slice(0, 8)} ${d.getFullYear()}`;
  let alive = true;
  const w = new Watcher({ psQuery: () => (alive ? `246802 ${lstart} /opt/homebrew/bin/node\n` : '') });
  w.tick();
  const s = () => w.sessions().find((x) => x.id === 'doneexit');
  assert.equal(s().alive, undefined);
  assert.equal(s().status, 'done');
  let changes = 0;
  w.on('change', () => changes++);
  alive = false;
  w.trackers.get(path.join(dir, 'doneexit.jsonl')).rt.checkedAt = 0;
  w.tick();
  assert.equal(s().alive, false);
  assert.equal(changes, 1);
});

test('defaultPsQuery: exit 1 is an answer (rows or none), a spawn error, timeout or signal is not', () => {
  const { defaultPsQuery } = require('../src/watcher');
  const fail = (props) => () => { throw Object.assign(new Error('Command failed'), props); };
  const row = '22222 Wed Dec 17 10:23:45 2026 /opt/homebrew/bin/node\n';
  // some pids gone: the rows found
  assert.equal(defaultPsQuery([22222, 33333], fail({ status: 1, stdout: row })), row);
  // every pid gone: real macOS ps exits 1 with no output at all
  assert.equal(defaultPsQuery([33333], fail({ status: 1, stdout: '' })), '');
  assert.equal(defaultPsQuery([1], fail({ code: 'ENOENT', errno: -2 })), null);
  assert.equal(defaultPsQuery([1], fail({ code: 'ETIMEDOUT', signal: 'SIGTERM', status: null })), null);
  assert.equal(defaultPsQuery([1], fail({ status: null, signal: 'SIGKILL' })), null);
  assert.equal(defaultPsQuery([22222], () => row), row);
});

test('defaultPsQuery never sends a pid above the macOS limit and runs ps in the C locale', () => {
  const { defaultPsQuery } = require('../src/watcher');
  let seen = null;
  const run = (cmd, args, opts) => { seen = { args, opts }; return ''; };
  // all too large: no ps at all, every one counts as gone
  assert.equal(defaultPsQuery([999999], () => { throw new Error('must not run'); }), '');
  defaultPsQuery([999999, 4242], run);
  assert.deepEqual(seen.args.slice(-1), ['4242']);
  assert.equal(seen.opts.env.LC_ALL, 'C');
  assert.ok(seen.opts.timeout > 0);
});

test('real ps: a pid that does not exist is reported gone, our own pid is read', { skip: process.platform !== 'darwin' && process.platform !== 'linux' }, () => {
  const { defaultPsQuery } = require('../src/watcher');
  let gone = 99990;
  while (gone > 2 && (() => { try { process.kill(gone, 0); return true; } catch (e) { return e.code === 'EPERM'; } })()) gone--;
  assert.equal(defaultPsQuery([gone]), '');
  const own = defaultPsQuery([process.pid]);
  assert.match(own, new RegExp(`^\\s*${process.pid}\\s+\\w{3} \\w{3}\\s+\\d+ \\d{2}:\\d{2}:\\d{2} \\d{4}\\s+\\S+`));
});

test('a start time ps printed that cannot be read decides nothing', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-garbled', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (o) => JSON.stringify({ timestamp: now(), ...o }) + '\n';
  fs.writeFileSync(path.join(dir, 'garbled.jsonl'),
    rec({ type: 'user', promptId: 'p1', message: { role: 'user', parts: [{ text: 'go' }] } }));
  fs.writeFileSync(path.join(dir, 'garbled.runtime.json'), JSON.stringify({ pid: 13579, started_at: (Date.now() - 1000) / 1000 }));
  // a non-C locale: 四 12月/17 21:42:36 2026
  const w = new Watcher({ psQuery: () => '13579 \u56db 12\u6708/17 21:42:36 2026 /opt/homebrew/bin/node\n' });
  w.tick();
  const s = w.sessions().find((x) => x.id === 'garbled');
  assert.equal(s.alive, undefined);
  assert.notEqual(s.status, 'interrupted');
});

test('a session judged dead comes back when its log moves on without a new runtime file', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-logback', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'logback.jsonl');
  const rec = (o, ts = now()) => JSON.stringify({ timestamp: ts, ...o }) + '\n';
  fs.writeFileSync(log, rec({ type: 'user', promptId: 'p1', message: { role: 'user', parts: [{ text: 'go' }] } }, new Date(Date.now() - 5000).toISOString()));
  fs.writeFileSync(path.join(dir, 'logback.runtime.json'), JSON.stringify({ pid: 24680, started_at: (Date.now() - 60000) / 1000 }));
  let alive = false;
  const w = new Watcher({ psQuery: () => (alive ? `24680 ${lstart(Date.now() - 60000)} /opt/homebrew/bin/node\n` : '') });
  w.tick();
  assert.equal(w.sessions().find((x) => x.id === 'logback').alive, false);
  // the session logs again while the old pid is still gone (resumed by a
  // process that did not rewrite the runtime file): that pid is no longer
  // evidence, so the session stays on the board until the file changes
  fs.appendFileSync(log, rec({ type: 'user', promptId: 'p2', message: { role: 'user', parts: [{ text: 'again' }] } }));
  w.tick();
  const t = w.trackers.get(log);
  t.rt.checkedAt = 0;
  w.tick();
  const s = w.sessions().find((x) => x.id === 'logback');
  assert.equal(s.alive, undefined);
  assert.equal(s.status, 'thinking');
  // a new runtime file is evidence again
  fs.writeFileSync(path.join(dir, 'logback.runtime.json'), JSON.stringify({ pid: 24681, started_at: (Date.now() - 1000) / 1000 }));
  w.tick();
  assert.equal(w.sessions().find((x) => x.id === 'logback').alive, false);
});

test('a resumed session lifts the runtime death when its runtime file comes back', () => {
  const dir = path.join(BASE, 'qwen', 'projects', '-p-resume', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const rec = (o) => JSON.stringify({ timestamp: now(), ...o }) + '\n';
  fs.writeFileSync(path.join(dir, 'res.jsonl'),
    rec({ type: 'user', message: { role: 'user', parts: [{ text: 'go' }] } }) +
    rec({ type: 'assistant', message: { role: 'model', parts: [{ functionCall: { id: 'a', name: 'run_shell_command', args: { command: 'x' } } }] } }));
  const runtimeFile = path.join(dir, 'res.runtime.json');
  fs.writeFileSync(runtimeFile, JSON.stringify({ pid: 111111, started_at: (Date.now() - 60000) / 1000 }));
  let alive = false;
  const w = new Watcher({ psQuery: () => (alive ? `333333 ${lstart(Date.now() - 5000)} /opt/homebrew/bin/node` : '') });
  w.tick();
  assert.equal(w.sessions().find((s) => s.id === 'res').alive, false);
  assert.equal(w.sessions().find((s) => s.id === 'res').status, 'interrupted');
  // qwen --resume: a new process rewrites the runtime file
  fs.writeFileSync(runtimeFile, JSON.stringify({ pid: 333333, started_at: (Date.now() - 5000) / 1000 }));
  alive = true;
  w.tick();
  assert.equal(w.sessions().find((s) => s.id === 'res').alive, undefined);
  // a second death is marked again…
  fs.writeFileSync(runtimeFile, JSON.stringify({ pid: 444444, started_at: (Date.now() - 1000) / 1000 }));
  alive = false;
  w.tick();
  assert.equal(w.sessions().find((s) => s.id === 'res').alive, false);
  // …and the runtime file going away lifts the mark
  fs.unlinkSync(runtimeFile);
  w.tick();
  assert.equal(w.sessions().find((s) => s.id === 'res').alive, undefined);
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

test('a watcher in the tests reads the T3 db under the test dir, never the real one', () => {
  const w = new Watcher();
  assert.ok(w.t3.file.startsWith(BASE), w.t3.file);
});

test('a finished qwen session with no process or T3 thread to show it running leaves after 30 minutes', () => {
  const dir = path.join(BASE, 'qwen', 'projects', 'untracked', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  const at = (ms) => new Date(Date.now() - ms).toISOString();
  const doneLog = (id, ago) => fs.writeFileSync(path.join(dir, `${id}.jsonl`), [
    { type: 'user', timestamp: at(ago), promptId: 'p1', message: { role: 'user', parts: [{ text: 'hi' }] } },
    { type: 'system', timestamp: at(ago), subtype: 'turn_result', promptId: 'p1', systemPayload: { promptId: 'p1', state: 'completed' } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  doneLog('untracked-old', 31 * 60000);
  doneLog('untracked-new', 5 * 60000);
  // a CLI closed mid-turn: the log ends on the user's prompt (typing)
  fs.writeFileSync(path.join(dir, 'untracked-cut.jsonl'), JSON.stringify({ type: 'user', timestamp: at(40 * 60000), promptId: 'p1', message: { role: 'user', parts: [{ text: 'hi' }] } }) + '\n');
  // a tool call 40 minutes quiet is still within the board's 45 minutes
  fs.writeFileSync(path.join(dir, 'untracked-tool.jsonl'), JSON.stringify({ type: 'assistant', timestamp: at(40 * 60000), message: { role: 'model', parts: [{ functionCall: { id: 'a', name: 'run_shell_command', args: { command: 'x' } } }] } }) + '\n');
  const w = new Watcher({ psQuery: () => '' });
  w.tick();
  const s = (id) => w.sessions().find((x) => x.id === id);
  assert.equal(s('untracked-old').status, 'done');
  assert.equal(s('untracked-old').alive, false);
  assert.notEqual(s('untracked-new').alive, false);
  assert.equal(s('untracked-cut').alive, false);
  assert.notEqual(s('untracked-tool').alive, false);
});
