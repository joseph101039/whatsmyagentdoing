'use strict';

// Muse Code: ~/.local/share/muse/sessions/YYYY/MM/DD/<id>/session.jsonl, an
// event log, with .session.lock beside it naming the process that runs the
// session. Muse is started by T3 Code (a thread or a delegation), by a
// `muse exec` Claude runs in Bash, or by you.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {}
const dbTest = DatabaseSync ? test : (name) => test.skip(name);

// watcher.js resolves its directories at require time.
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-muse-'));
process.env.CLAUDE_CONFIG_DIR = path.join(BASE, 'claude');
process.env.CODEX_HOME = path.join(BASE, 'codex');
process.env.T3CODE_HOME = path.join(BASE, 't3');
process.env.GEMINI_CLI_HOME = path.join(BASE, 'gemini');
process.env.QWEN_HOME = path.join(BASE, 'qwen');
process.env.LOCAL_LLM_STATE_DIR = path.join(BASE, 'llm-state');
process.env.XDG_DATA_HOME = path.join(BASE, 'xdg');
const { Watcher, MUSE_DIR } = require('../src/watcher');
const { newSession, applyMuse, applyClaude } = require('../src/parsers');
const { museExecCalls } = require('../src/shell');
const { snapshot } = require('../src/server');
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));

const RUN = 'run-1';
const muse = () => newSession('muse', 'x', 'f');
const at = (ms = Date.now()) => ms * 1000; // recorded_at is in microseconds
const rec = (payload, ms, payload_type = 'runtime.session') => ({ recorded_at: at(ms), payload_type, payload });
const run = (kind, extra = {}, { id = RUN, ms } = {}) => rec({ kind: 'run', run_id: id, event: { kind, ...extra } }, ms);
const meta = (cwd = '/p/app', ms) => rec({ kind: 'metadata', record: { workspace_root: cwd, model_id: 'muse' } }, ms);
const call = (id, name, args = {}) => ({ id: `fc_${id}`, call_id: id, name, args: JSON.stringify(args) });
const calls = (...list) => run('assistant_tool_calls_committed', { tool_calls: list });
const ended = (id) => rec({ kind: 'tool_batch_effect', run_id: RUN, record: { kind: 'terminal', call_id: id } });
const approval = (kind, extra = {}) => rec({ kind: 'approval', run_id: RUN, event: { kind, pending_action_id: 'a1', ...extra } });
const feed = (s, ...records) => { for (const r of records) applyMuse(s, r); return s; };

// `ps -o lstart=` in the C locale
const lstart = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.toString().slice(0, 3)} ${d.toString().slice(4, 7)} ${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${d.getFullYear()}`;
};

function museDir(id, parentDir = null) {
  const d = new Date();
  const day = path.join(MUSE_DIR, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  return parentDir ? path.join(parentDir, 'subagent', id) : path.join(day, id);
}

function museLog(id, records, { lock = '', parentDir = null } = {}) {
  const dir = museDir(id, parentDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  if (lock !== null) fs.writeFileSync(path.join(dir, '.session.lock'), lock);
  return dir;
}

const append = (dir, ...records) => fs.appendFileSync(path.join(dir, 'session.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
const lockFor = (pid) => `pid=${pid}\nhost=mac\nrole=serve\n`;
// every pid asked about is a living Muse that started a minute ago
const allAlive = (pids) => pids.map((p) => `${p} ${lstart(Date.now() - 60000)} /u/.local/bin/muse-bin-1.5.1-R11278.1`).join('\n');
const find = (w, id) => w.sessions().find((s) => s.id === id);

// a claude session that ran one Bash command
function claudeBash(id, command, ms, extra = []) {
  const file = path.join(BASE, 'claude', 'projects', 'p', `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (type, content, t) => JSON.stringify({ type, timestamp: new Date(t).toISOString(), cwd: '/p/app', message: { role: type, content } }) + '\n';
  fs.writeFileSync(file, line('user', 'go', ms - 1000)
    + line('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command } }, ...extra], ms));
}

// ------------------------------------------------------------ one turn's events

test('a turn goes thinking, tool, thinking, typing, done', () => {
  const s = feed(muse(), meta(), run('started', { prompt: 'fix the bug' }));
  assert.equal(s.status, 'thinking');
  assert.equal(s.prompt, 'fix the bug');
  assert.equal(s.cwd, '/p/app');
  assert.equal(s.model, 'muse');
  assert.ok(Math.abs(s.turnStartedAt - Date.now()) < 5000, 'microseconds are read as such');
  feed(s, run('assistant_message_committed', { text: 'Looking first.' }), calls(call('c1', 'bash', { command: 'npm test', description: 'Run the tests' })));
  assert.equal(s.status, 'tool');
  assert.equal(s.activity, 'Shell: Run the tests');
  feed(s, ended('c1'), run('tool_result_batch_committed', { results: [{ tool_call_id: 'c1', text: 'ok' }] }));
  assert.equal(s.status, 'thinking');
  assert.equal(s.activity, null);
  feed(s, run('assistant_message_committed', { text: 'All fixed.' }));
  assert.equal(s.status, 'typing');
  feed(s, run('model_completed'), run('resource_usage_sampled'), run('terminal', { terminal: 'completed' }));
  assert.equal(s.status, 'done');
  assert.equal(s.reply, 'All fixed.');
});

test('reasoning never becomes the reply, and does not hide a running call', () => {
  const s = feed(muse(), run('started', { prompt: 'x' }), run('reasoning_summary_delta', { text: 'secret' }), run('reasoning_committed', { text: 'secret plan' }));
  assert.equal(s.status, 'thinking');
  assert.equal(s.reply, null);
  feed(s, calls(call('c1', 'read_file', { path: '/p/a.js' })), run('reasoning_summary_delta', { text: 'more' }));
  assert.equal(s.status, 'tool');
  assert.equal(s.activity, 'Read a.js');
});

test('parallel calls: running until every one is answered', () => {
  const s = feed(muse(), run('started', { prompt: 'x' }), calls(call('a', 'read_file', { path: '/p/a.js' }), call('b', 'bash', { command: 'ls' })));
  assert.equal(s.activity, 'Shell: ls');
  feed(s, ended('b'));
  assert.equal(s.status, 'tool');
  assert.equal(s.activity, 'Read a.js');
  feed(s, ended('a'));
  assert.equal(s.status, 'thinking');
});

test('a call refused before it ran does not stay running', () => {
  const s = feed(muse(), run('started', { prompt: 'x' }), calls(call('a', 'no_such_tool')));
  assert.equal(s.status, 'tool');
  // no tool_batch_effect for it: only the batch's results answer it
  feed(s, run('tool_result_batch_committed', { results: [{ tool_call_id: 'a', text: 'unknown tool' }] }));
  assert.equal(s.status, 'thinking');
});

test('an approval the judge reviews is not yours; one it hands back, or never takes, is', () => {
  const ask = approval('requested', { tool_name: 'bash', raw_args: '{"command":"rm x"}' });
  const s = feed(muse(), run('started', { prompt: 'x' }), calls(call('a', 'bash', { command: 'rm x' })), ask, approval('automated_review_started'));
  assert.equal(s.status, 'tool');
  feed(s, approval('automated_review_completed', { status: 'approved' }));
  assert.equal(s.status, 'tool', 'the decision is applied right after');
  feed(s, approval('decision_applied', { decision: 'approved' }));
  assert.equal(s.status, 'tool');

  feed(s, ask, approval('automated_review_started'), approval('automated_review_not_applied'));
  assert.equal(s.status, 'waiting');
  feed(s, approval('decision_applied', { decision: 'approved' }));
  assert.equal(s.status, 'tool');

  feed(s, ask);
  assert.equal(s.status, 'waiting');
  assert.equal(s.activity, 'Shell: rm x');
});

test('a question to you is waiting until it is answered', () => {
  const s = feed(muse(), run('started', { prompt: 'x' }), calls(call('q', 'request_user_input', { questions: [] })));
  assert.equal(s.status, 'waiting');
  assert.equal(s.activity, 'Asking you a question');
  feed(s, ended('q'));
  assert.equal(s.status, 'thinking');
});

test('a cancelled run is interrupted, a failed one an error with its reason', () => {
  const s = feed(muse(), run('started', { prompt: 'x' }), calls(call('a', 'bash', { command: 'sleep 9' })), run('terminal', { terminal: 'cancelled', reason: 'cancelled during model step' }));
  assert.equal(s.status, 'interrupted');
  assert.equal(s.activity, null);
  feed(s, run('started', { prompt: 'y' }, { id: 'run-2' }), run('terminal', { terminal: 'failed', reason: 'provider unavailable' }, { id: 'run-2' }));
  assert.equal(s.status, 'error');
  assert.equal(s.error, 'provider unavailable');
});

test('the end of an earlier run landing late does not end the current turn', () => {
  const s = feed(muse(), run('started', { prompt: 'one' }), run('started', { prompt: 'two' }, { id: 'run-2' }), run('terminal', { terminal: 'cancelled' }));
  assert.equal(s.status, 'thinking');
  assert.equal(s.prompt, 'two');
});

test('what lands after a run ended does not reopen it', () => {
  const s = feed(muse(), run('started', { prompt: 'x' }), calls(call('a', 'bash', { command: 'x' })),
    approval('requested', { tool_name: 'bash', raw_args: '{}' }), run('terminal', { terminal: 'cancelled' }));
  feed(s, approval('decision_applied'), ended('a'), run('assistant_message_committed', { text: 'late' }));
  assert.equal(s.status, 'interrupted');
  assert.equal(feed(s, run('started', { prompt: 'y' }, { id: 'run-2' })).status, 'thinking');
});

test('a command left running in the background holds the finished turn until it ends', () => {
  const id = crypto.randomUUID();
  const task = (kind) => rec({ kind: 'task', run_id: RUN, task_id: 't1', event: { kind, task_id: 't1' } });
  const dir = museLog(id, [meta(), run('started', { prompt: 'build it' }), calls(call('a', 'bash', { command: 'make' })), task('started'),
    rec({ kind: 'tool_batch_effect', run_id: RUN, record: { kind: 'terminal', call_id: 'a', task_id: 't1', outcome: { kind: 'completed', task_completion: { kind: 'pending' } } } }),
    run('tool_result_batch_committed', { results: [] }), run('assistant_message_committed', { text: 'running' }), run('terminal', { terminal: 'completed' })], { lock: lockFor(3701) });
  const w = new Watcher({ psQuery: allAlive });
  const row = () => { w.tick(); const s = snapshot(w, {}).sessions.find((x) => x.id === id); return [s.status, s.bgTasks ?? 0, s.prompt]; };
  assert.deepEqual(row(), ['tool', 1, 'build it']);
  // Muse wakes itself up with an empty prompt; the task ends under its old run
  append(dir, run('started', { prompt: '' }, { id: 'run-2' }));
  assert.deepEqual(row(), ['thinking', 0, 'build it']);
  append(dir, task('cancelled'), run('terminal', { terminal: 'completed' }, { id: 'run-2' }));
  assert.deepEqual(row(), ['done', 0, 'build it']);
});

test('the prompt drops what T3 Code puts around it', () => {
  const s = feed(muse(), run('started', { prompt: '<runtime_info>You run in T3 Code.</runtime_info>\n[T3 Code: the agent in T3 thread "mcp:1" sent this message, not the user.]\n\nadd a test' }));
  assert.equal(s.prompt, 'add a test');
  feed(s, run('user_prompt_display', { prompt: '[T3 Code: sent by a tool.]\nadd two tests' }));
  assert.equal(s.prompt, 'add two tests');
});

test('only a name you gave is a title, not the two words Muse picks', () => {
  const name = (new_name, source) => rec({ new_name, source }, undefined, 'session.name.changed');
  const s = feed(muse(), name('misty-zaniah', 'automatic'));
  assert.equal(s.museTitle, null);
  feed(s, name('checkout-fix', 'manual'));
  assert.equal(s.museTitle, 'checkout-fix');
});

test('tool names: mcp with or without the muse prefix, and broken arguments', () => {
  const act = (name, args) => { const s = feed(muse(), run('started', { prompt: 'x' })); applyMuse(s, run('assistant_tool_calls_committed', { tool_calls: [{ call_id: 'a', name, args }] })); return s.activity; };
  assert.equal(act('mcp__okit__skill_list', '{}'), 'okit · skill_list');
  assert.equal(act('muse.mcp__t3_code__delegate_task', '{}'), 't3_code · delegate_task');
  assert.equal(act('edit_file', '{"path":"/p/src/a.js"}'), 'Edit a.js');
  assert.equal(act('bash', '{not json'), 'Shell: ');
  assert.equal(act('something_new', 'null'), 'something_new');
});

test('odd records are ignored', () => {
  const s = muse();
  for (const d of [null, 1, {}, { payload: null }, { payload: 'x' }, { payload: { kind: 'run' } }, { payload: { kind: 'approval' } },
    { retained_frame: 'x', children: [] }, run('assistant_tool_calls_committed', { tool_calls: [null, {}] }), run('tool_result_batch_committed', { results: 5 })]) applyMuse(s, d);
  assert.equal(s.lastEventAt === null || Number.isFinite(s.lastEventAt), true);
});

// ------------------------------------------------------------------- presence

test('the lock decides who is present: held by a living Muse, released, killed, reused', () => {
  const open = [meta(), run('started', { prompt: 'go' }), calls(call('a', 'bash', { command: 'sleep 99' }))];
  const over = [...open.slice(0, 2), run('assistant_message_committed', { text: 'ok' }), run('terminal', { terminal: 'completed' })];
  const ids = Object.fromEntries(['live', 'idle', 'released', 'killed', 'reused', 'other', 'nolock'].map((k) => [k, crypto.randomUUID()]));
  museLog(ids.live, open, { lock: lockFor(1001) });
  museLog(ids.idle, over, { lock: lockFor(1002) });
  museLog(ids.released, over);
  museLog(ids.killed, open, { lock: lockFor(1003) });
  museLog(ids.reused, open, { lock: lockFor(1004) });
  museLog(ids.other, open, { lock: lockFor(1005) });
  museLog(ids.nolock, over, { lock: null });
  const t = Date.now();
  let asked = 0;
  const w = new Watcher({ psQuery: () => {
    asked++;
    return [`1001 ${lstart(t - 60000)} /u/muse-bin-1.5.1-R11278.1`, `1002 ${lstart(t - 60000)} /u/muse-bin-1.5.1-R11278.1`,
      `1004 ${lstart(t + 60000)} /u/muse-bin-1.5.1-R11278.1`, `1005 ${lstart(t - 60000)} /usr/sbin/cupsd`].join('\n');
  } });
  w.tick();
  const got = (k) => { const s = find(w, ids[k]); return [s.status, s.alive]; };
  assert.deepEqual(got('live'), ['tool', true]);
  assert.deepEqual(got('idle'), ['done', true]);
  assert.deepEqual(got('released'), ['done', false]);
  assert.deepEqual(got('killed'), ['interrupted', false]);
  assert.deepEqual(got('reused'), ['interrupted', false]);
  assert.deepEqual(got('other'), ['interrupted', false]);
  assert.deepEqual(got('nolock'), ['done', false]);
  assert.equal(asked, 1, 'one ps for all of them');
  w.tick();
  assert.equal(asked, 1, 'and not again within 5 s');
});

test('a released lock before the log is read to its end is not an interruption', () => {
  const id = crypto.randomUUID();
  const dir = museLog(id, [meta(), run('started', { prompt: 'go' })], { lock: lockFor(2001) });
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.equal(find(w, id).alive, true);
  // the process ends its turn and lets go between this tick's read of the
  // log and its look at the lock
  const track = w.track.bind(w);
  w.track = (c, since) => {
    const r = track(c, since);
    if (c.id === id) { append(dir, run('terminal', { terminal: 'completed' })); fs.writeFileSync(path.join(dir, '.session.lock'), ''); w.track = track; }
    return r;
  };
  w.tick();
  assert.equal(find(w, id).status, 'thinking');
  assert.equal(find(w, id).alive, false);
  w.tick();
  assert.equal(find(w, id).status, 'done');
});

test('a session comes back when its lock is taken again, and a failed ps decides nothing', () => {
  const id = crypto.randomUUID();
  const dir = museLog(id, [meta(), run('started', { prompt: 'go' }), run('terminal', { terminal: 'completed' })]);
  let ps = () => null;
  const w = new Watcher({ psQuery: (pids) => ps(pids) });
  w.tick();
  assert.equal(find(w, id).alive, false);
  fs.writeFileSync(path.join(dir, '.session.lock'), lockFor(3001));
  append(dir, run('started', { prompt: 'again' }, { id: 'run-2' }));
  w.tick();
  assert.equal(find(w, id).status, 'thinking', 'ps failed: not interrupted');
  assert.notEqual(find(w, id).alive, false, 'and not kept away from its desk');
  ps = allAlive;
  for (const t of w.trackers.values()) if (t.lock) t.lock.checkedAt = 0;
  w.tick();
  assert.deepEqual([find(w, id).status, find(w, id).alive], ['thinking', true]);
});

test('a long wait on the model or a long command is not taken for an idle session', () => {
  const id = crypto.randomUUID();
  const old = Date.now() - 3 * 3600_000;
  museLog(id, [meta('/p/app', old), run('started', { prompt: 'go' }, { ms: old })], { lock: lockFor(3101) });
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  const row = snapshot(w, {}).sessions.find((s) => s.id === id);
  assert.equal(row.status, 'thinking');
});

test('a deleted session leaves at the next scan', () => {
  const id = crypto.randomUUID();
  const dir = museLog(id, [meta(), run('started', { prompt: 'go' })]);
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.ok(find(w, id));
  fs.rmSync(dir, { recursive: true });
  w.lastScan = 0;
  w.tick();
  assert.equal(find(w, id), undefined);
});

test('an approval that arrives for the LLM judge is never called yours', () => {
  const ask = (phase) => approval('requested', { tool_name: 'bash', raw_args: '{"command":"x"}', presentation_phase: phase });
  const go = () => feed(muse(), run('started', { prompt: 'go' }), calls(call('a', 'bash', { command: 'x' })));
  assert.equal(feed(go(), ask('automated_reviewing')).status, 'tool');
  assert.equal(feed(go(), ask('human_pending')).status, 'waiting');
  assert.equal(feed(go(), ask('automated_reviewing'), approval('automated_review_not_applied')).status, 'waiting', 'the judge passed on it');
});

test('approvals and tool ends of an earlier run landing late do not touch the current turn', () => {
  const s = feed(muse(), run('started', { prompt: 'one' }), run('started', { prompt: 'two' }, { id: 'run-2' }),
    run('assistant_tool_calls_committed', { tool_calls: [call('a', 'bash', { command: 'x' })] }, { id: 'run-2' }));
  feed(s, approval('requested', { tool_name: 'bash', raw_args: '{}' }), ended('a'));
  assert.equal(s.status, 'tool');
  assert.equal(s.prompt, 'two');
});

test('a big log shows the turn that started in its skipped middle', () => {
  const id = crypto.randomUUID();
  const t = Date.now();
  const filler = (run_) => Array.from({ length: 2500 }, () => run('reasoning_summary_delta', { text: 'x'.repeat(400) }, { id: run_ }));
  museLog(id, [meta(), run('started', { prompt: 'one' }, { ms: t - 60000 }), calls(call('lost', 'bash', { command: 'x' })), ...filler(RUN),
    rec({ new_name: 'renamed', source: 'user' }, t, 'session.name.changed'), meta('/p/moved'), rec({ kind: 'run_model', record: { model_id: 'muse-2' } }),
    run('assistant_message_committed', { text: 'answer one' }), run('terminal', { terminal: 'completed' }),
    run('started', { prompt: 'two' }, { id: 'run-2', ms: t - 5000 }), ...filler('run-2')], { lock: lockFor(3301) });
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  const s = find(w, id);
  assert.deepEqual([s.status, s.prompt, s.reply, s.turnStartedAt, s.title, s.cwd, s.model], ['thinking', 'two', null, t - 5000, 'renamed', '/p/moved', 'muse-2']);
  append(museDir(id), run('terminal', { terminal: 'completed' }, { id: 'run-2' }));
  w.tick();
  assert.equal(find(w, id).status, 'done');
});

test('a call still running from the skipped middle of a big log is shown', () => {
  const [open, answered] = [crypto.randomUUID(), crypto.randomUUID()];
  const filler = (kind) => Array.from({ length: 2500 }, () => rec({ kind, event: { kind: 'x', text: 'x'.repeat(400) } }));
  const head = [meta(), run('started', { prompt: 'one' }), calls(call('first', 'bash', { command: 'one' })), ...filler('inbox')];
  const next = [run('tool_result_batch_committed', { results: [] }), calls(call('b', 'bash', { command: 'sleep 99' }))];
  museLog(open, [...head, ...next, ...filler('inbox')], { lock: lockFor(3302) });
  museLog(answered, [...head, next[0], ...filler('inbox')], { lock: lockFor(3303) });
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.deepEqual([find(w, open).status, find(w, open).activity], ['tool', 'Shell: sleep 99']);
  assert.equal(find(w, answered).status, 'thinking');
});

test('a broken line and a half-written lock are read again, not trusted', () => {
  const id = crypto.randomUUID();
  const dir = museLog(id, [meta(), run('started', { prompt: 'go' })], { lock: 'pid=' });
  fs.appendFileSync(path.join(dir, 'session.jsonl'), '{"payload": oops\nnull\n');
  append(dir, calls(call('a', 'bash', { command: 'x' })));
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.deepEqual([find(w, id).status, find(w, id).alive ?? null], ['tool', null]);
  fs.writeFileSync(path.join(dir, '.session.lock'), 'pid=34');
  w.tick();
  assert.equal(find(w, id).alive ?? null, null, 'pid=34 may be the start of a longer pid');
  fs.writeFileSync(path.join(dir, '.session.lock'), lockFor(3401));
  w.tick();
  assert.equal(find(w, id).alive, true);
});

test('a lock that cannot be looked at, or changes while ps runs, decides nothing', () => {
  const id = crypto.randomUUID();
  const dir = museLog(id, [meta(), run('started', { prompt: 'go' }), approval('requested', { tool_name: 'bash', raw_args: '{}' })], { lock: lockFor(3501) });
  const lock = path.join(dir, '.session.lock');
  let ps = allAlive;
  const w = new Watcher({ psQuery: (pids) => ps(pids) });
  w.tick();
  const stat = fs.statSync;
  fs.statSync = (f, ...a) => { if (f === lock) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return stat(f, ...a); };
  try { w.tick(); } finally { fs.statSync = stat; }
  assert.deepEqual([find(w, id).status, find(w, id).alive], ['waiting', true]);
  // the holder lets go while ps still sees it
  const again = () => { for (const t of w.trackers.values()) if (t.lock) t.lock.checkedAt = 0; };
  ps = (pids) => { fs.writeFileSync(lock, ''); return allAlive(pids); };
  find(w, id); w.trackers.get(path.join(dir, 'session.jsonl')).session.alive = undefined;
  again();
  w.tick();
  assert.equal(find(w, id).alive, undefined);
  fs.writeFileSync(lock, lockFor(3501));
  ps = allAlive;
  w.tick();
  assert.equal(find(w, id).alive, true);
  // the holder dies and another Muse takes the lock while ps is running
  ps = () => { fs.writeFileSync(lock, `${lockFor(35020)}\n`); return ''; };
  again();
  w.tick();
  assert.deepEqual([find(w, id).status, find(w, id).alive], ['waiting', true]);
});

test('a session from an old day folder shows up again when it is taken up again', () => {
  const [again, old] = [crypto.randomUUID(), crypto.randomUUID()];
  for (const id of [again, old]) {
    const dir = path.join(MUSE_DIR, '2026', '01', '05', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.jsonl'), [meta(), run('started', { prompt: 'go' })].map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(path.join(dir, '.session.lock'), lockFor(3601));
    if (id === old) fs.utimesSync(path.join(dir, 'session.jsonl'), new Date(2026, 0, 5), new Date(2026, 0, 5));
  }
  const child = crypto.randomUUID(); // busy, under a parent that is not
  museLog(child, [meta(), run('started', { prompt: 'go' })], { lock: lockFor(3601), parentDir: path.join(MUSE_DIR, '2026', '01', '05', old) });
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.equal(find(w, again).status, 'thinking');
  assert.equal(find(w, old), undefined);
  assert.equal(find(w, child).status, 'thinking');
});

// -------------------------------------------------------------------- parents

test("a Muse subagent sits with the Muse that spawned it and shows its objective", () => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID(), grand = crypto.randomUUID();
  const dir = museLog(parent, [meta(), run('started', { prompt: 'delegate' }), calls(call('w', 'subagent_wait', {}))], { lock: lockFor(4001) });
  const sub = museLog(child, [meta(), run('started', { prompt: 'Role: general-purpose\nObjective: run echo pong\nand report' })], { lock: lockFor(4001), parentDir: dir });
  museLog(grand, [meta(), run('started', { prompt: 'Role: x\nObjective: deeper' })], { lock: lockFor(4001), parentDir: sub });
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  const rows = snapshot(w, {}).sessions;
  const c = rows.find((s) => s.id === child);
  assert.deepEqual([c.subagent, c.parentId, c.task], [true, parent, 'run echo pong']);
  assert.equal(rows.find((s) => s.id === grand).parentId, child);
  assert.equal(rows.find((s) => s.id === parent).activity, 'Waiting for a subagent');
});

test('muse exec run by Claude in Bash sits with that Claude, whatever the quoting', () => {
  const t = Date.now() - 60000;
  const prompt = 'Fix "calc.py" so that `sum` works.\nThen run the tests.';
  const [byPrompt, byId, stranger, early] = Array.from({ length: 4 }, () => crypto.randomUUID());
  claudeBash('cl-exec', `mkdir -p x; ~/.local/bin/muse exec --json --workspace /p/app "Fix \\"calc.py\\" so that \\\`sum\\\` works.\nThen run the tests." > out &\nmuse exec --session-id ${byId} --prompt-file p.txt`, t);
  museLog(byPrompt, [meta('/p/app', t + 900), run('started', { prompt }, { ms: t + 1000 })]);
  museLog(byId, [meta('/p/app', t + 900), run('started', { prompt: 'from a file' }, { ms: t + 1000 })]);
  museLog(stranger, [meta('/p/app', t + 900), run('started', { prompt: 'something else entirely' }, { ms: t + 1000 })]);
  museLog(early, [meta('/p/app', t - 9000), run('started', { prompt }, { ms: t - 8000 })]);
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  const link = (id) => { const s = find(w, id); return [s.parentId, s.subagent, s.spawnedBy ?? null]; };
  assert.deepEqual(link(byPrompt), ['cl-exec', true, 'claude']);
  assert.deepEqual(link(byId), ['cl-exec', true, 'claude']);
  assert.deepEqual(link(stranger), [null, false, null]);
  assert.deepEqual(link(early), [null, false, null], 'it started before the command');
});

test('muse exec: only the whole prompt counts, once per call, within the hour', () => {
  const t = Date.now() - 90 * 60000;
  const at_ = (prompt, ms) => { const id = crypto.randomUUID(); museLog(id, [meta('/p/app', ms), run('started', { prompt }, { ms })]); return id; };
  claudeBash('cl-whole', 'muse exec "Fix README" # and Fix\nmuse exec "late one"\nmuse exec "slow one"', t);
  const part = at_('Fix', t + 1000);
  const first = at_('Fix README', t + 1000);
  const second = at_('Fix README', t + 60000);
  const late = at_('late one', t + 61 * 60000);
  const inTime = at_('slow one', t + 59 * 60000);
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.deepEqual([part, first, second, late, inTime].map((id) => find(w, id).parentId), [null, 'cl-whole', null, null, 'cl-whole']);
});

test('the same prompt from two Claude sessions: the workspace tells, else neither', () => {
  const t = Date.now() - 60000;
  const go = (cwd, prompt, ms) => { const id = crypto.randomUUID(); museLog(id, [meta(cwd, ms), run('started', { prompt }, { ms })]); return id; };
  claudeBash('cl-one', 'muse exec --workspace /tmp/one "Run tests"\nmuse exec "Guess who"', t);
  claudeBash('cl-two', 'muse exec --workspace /tmp/two/ "Run tests"\nmuse exec "Guess who"', t + 10);
  const ids = [go('/private/tmp/one', 'Run tests', t + 500), go('/private/tmp/two', 'Run tests', t + 600), go('/p', 'Guess who', t + 700)];
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.deepEqual(ids.map((id) => find(w, id).parentId), ['cl-one', 'cl-two', null]);
});

test('the same prompt from two Claudes, one after a cd: neither is a parent', () => {
  const t = Date.now() - 60000;
  const go = (cwd, prompt, ms) => { const id = crypto.randomUUID(); museLog(id, [meta(cwd, ms), run('started', { prompt }, { ms })]); return id; };
  claudeBash('cl-cd', 'cd /p/ws && muse exec "Say hi"', t);
  claudeBash('cl-named', 'muse exec --workspace /p/ws "Say hi"', t + 10);
  const ids = [go('/p/ws', 'Say hi', t + 500), go('/p/ws', 'Say hi', t + 600)];
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.deepEqual(ids.map((id) => find(w, id).parentId), [null, null]);
});

test('muse exec --session-id taking up a session that is older than the command', () => {
  const t = Date.now() - 60000;
  const [resumed, untouched, byHand] = Array.from({ length: 3 }, () => crypto.randomUUID());
  const before = t - 2 * 3600_000;
  claudeBash('cl-failed', `muse exec --session-id ${byHand} "never ran"`, before);
  museLog(byHand, [meta('/p/app', before - 1000), run('started', { prompt: 'x' }, { ms: before - 1000 }), run('started', { prompt: 'me again' }, { id: 'run-2', ms: t })]);
  claudeBash('cl-resume', `muse exec --session-id ${resumed} "go on"; muse exec --session-id=${untouched} "never ran"`, t);
  museLog(resumed, [meta('/p/app', t - 3600_000), run('started', { prompt: 'x' }, { ms: t - 3600_000 }), run('terminal', { terminal: 'completed' }, { ms: t - 3500_000 }), run('started', { prompt: 'go on' }, { id: 'run-2', ms: t + 500 })]);
  museLog(untouched, [meta('/p/app', t - 3600_000), run('started', { prompt: 'x' }, { ms: t - 3600_000 })]);
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.equal(find(w, resumed).parentId, 'cl-resume');
  assert.equal(find(w, untouched).parentId, null);
  assert.equal(find(w, byHand).parentId, null, 'taken up by hand two hours after the command');
});

test('the muse exec calls in a command, as an agent writes them', () => {
  const prompts = (cmd) => museExecCalls(cmd).map((c) => c.prompt);
  const has = (cmd, prompt) => assert.ok(prompts(cmd).includes(prompt), `${cmd}\n-> ${JSON.stringify(prompts(cmd))}`);
  has('muse exec "Fix it"', 'Fix it');
  has("cd x && nohup /u/.local/bin/muse exec --json 'Fix it' </dev/null >o 2>&1 &", 'Fix it');
  has('/usr/bin/time -p timeout 60 muse --provider meta exec "Fix it"', 'Fix it');
  has('M=/u/bin/muse; P="Fix it"\n"$M" exec --json "$P"', 'Fix it');
  has('"$HOME/.local/bin/muse" \\\n  exec "Fix it"', 'Fix it');
  has(`muse exec "$(cat <<'EOF'\nSay "hi" \\ and $go\n  twice\nEOF\n)"`, 'Say "hi" \\ and $go\n  twice');
  const only = (cmd, ...want) => assert.deepEqual(museExecCalls(cmd).map((c) => c.id ?? [c.prompt]), want, cmd);
  only('muse exec --workspace /tmp/project -w create --effort=low "Fix it" > result.txt 2>&1 &', ['Fix it']);
  only('muse exec "Fix it" 2>/dev/null </dev/null >>log', ['Fix it']);
  only('echo "Review the checkout notes"; muse exec "Fix it"', ['Fix it']);
  only('muse exec --session-id AB-1 "Fix it"', 'ab-1');
  only("cat <<EOF\n EOF\nmuse exec 'x'\nEOF\nmuse exec 'y'", ['y']);
  only("cat <<-EOF >f\n\tmuse exec 'x'\n\tEOF\nmuse exec 'y'", ['y']);
  only("cat <<A <<B\nmuse exec 'x'\nA\nmuse exec 'x'\nB\nmuse exec 'y'", ['y']);
  only("cat > doc <<'END-OF-SCRIPT'\nmuse exec 'x'\nEND-OF-SCRIPT\nmuse exec 'y'", ['y']);
  only('run(){ muse exec --session-id "$ID" "$@"; }; run "Fix it"', '$id');
  only('prepare(){ echo "$1"; }; prepare "Review notes"; muse exec "Fix it"', ['Fix it']);
  only('P="Real"; P="Other" printf x; muse exec "$P"', ['Real']);
  // through a function that runs what it is given
  only('M=/u/bin/muse\nt(){ local n=$1; shift; "$@" </dev/null >"$n.out" 2>&1; }\nt one "$M" exec --json "Fix it" & t two "$M" exec "Then this"', ['Fix it'], ['Then this']);
  only('function t { time "$@"; }\nt muse exec "Fix it"', ['Fix it']);
  only('function t() { "$@"; }; t muse exec "Fix it"', ['Fix it']);
  only('function t()\n{\n  "$@"\n}\nu(){ "$@"; }\nu muse exec "Fix it"', ['Fix it']);
  only('t(){ [ "$1" = -q ] && shift; "$@"; }; t echo muse exec "Fix it"');
  only('t(){ if [ "$1" = -q ]; then shift; fi; "$@"; }; t echo muse exec "Fix it"');
  only('t(){ echo "$@"; }; t muse exec "Fix it"');
  only('t(){ "$@"; }; echo muse exec "Fix it"');
  only('t(){ echo "$@"; }; u(){ "$@"; }; t muse exec "Fix it"');
  only('t(){ "$@"; }; t echo muse exec "Fix it"');
  only('muse exec "Fix it" 10>/tmp/log', ['Fix it']);
  only('muse exec "0">out', ['0']);
  only('muse exec -- "--session-id=abc"', ['--session-id=abc']);
  assert.notDeepEqual(prompts('muse exec "Compare /tmp/a b"'), prompts('muse exec "Compare /tmp/a  b"'));
  assert.deepEqual(['/a/b', 'rel', '"$D"'].map((d) => museExecCalls(`muse exec --workspace ${d} "x"`)[0].workspace), ['/a/b', null, null]);
  const long = 'word '.repeat(600);
  assert.notDeepEqual(prompts(`muse exec "${long}a"`), prompts(`muse exec "${long}b"`));
  for (const cmd of ['ls ~/.local/share/muse; exec zsh', 'echo amuse exec "x"', 'grep -r "muse exec" .', 'echo muse exec "x"', '# muse exec "x"',
    'muse exec --list-models', "cat > notes <<'E'\nmuse exec \"x\"\nE", 'muse exec "unclosed', '']) {
    assert.ok(!prompts(cmd).includes('x'), cmd);
  }
});

test('only the muse exec calls Claude makes in Bash are remembered, the last 30', () => {
  const s = newSession('claude', 'c', 'f');
  const tool = (name, command) => applyClaude(s, { type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: crypto.randomUUID(), name, input: { command } }] } });
  tool('Bash', 'ls ~/.local/share/muse; exec zsh');
  tool('Grep', 'muse exec "x"');
  assert.equal(s.museExecs, null);
  for (let i = 0; i < 40; i++) tool('Bash', `muse exec "${i}"`);
  assert.deepEqual([s.museExecs.length, s.museExecs[29].prompt], [30, '39']);
});

// a Claude log too big to be read whole on open: `head` and `tail` are inside
// the two parts read at once, `middle` is in the part that is skipped
function bigClaude(id, { head = [], middle = [], tail = [] }, t) {
  const file = path.join(BASE, 'claude', 'projects', 'p', `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (l) => JSON.stringify({ timestamp: new Date(t).toISOString(), cwd: '/p/app', ...l }) + '\n';
  const filler = (kb) => line({ type: 'progress', data: 'x'.repeat(1000) }).repeat(kb);
  fs.writeFileSync(file, line({ type: 'user', message: { role: 'user', content: 'go' } }) + head.map(line).join('')
    + filler(200) + middle.map(line).join('') + filler(800) + tail.map(line).join(''));
  return file;
}
const use = (id, name, input = {}) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, content) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });

test('a muse exec in the skipped middle of a big Claude log still links', () => {
  const t = Date.now() - 60000;
  const started = (prompt) => { const id = crypto.randomUUID(); museLog(id, [meta('/p/app', t + 900), run('started', { prompt }, { ms: t + 1000 })]); return id; };
  // every name is in the tail, so nothing else is left to look for
  const names = [{ type: 'custom-title', customTitle: 'n' }, { type: 'agent-name', agentName: 'n' }, { type: 'ai-title', aiTitle: 'n' },
    { type: 'assistant', message: { content: [{ type: 'text', text: '[2/12] Planning\n`/rename t1-n`' }] } }];
  bigClaude('cl-mid', {
    middle: [use('a', 'Bash', { command: 'muse exec "middle one"' }), use('b', 'Grep', { command: 'muse exec "only read about"' }), result('b', 'muse exec "only read about"')],
    tail: [{ ...use('c', 'Bash', { command: 'muse exec "tail one"' }), timestamp: new Date(t + 10).toISOString() }, ...names],
  }, t);
  const ids = ['middle one', 'tail one', 'only read about'].map(started);
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.equal(w.backfills.size, 0);
  assert.deepEqual(ids.map((id) => find(w, id).parentId), ['cl-mid', 'cl-mid', null]);
  const s = find(w, 'cl-mid');
  assert.deepEqual(s.museExecs.map((x) => x.prompt), ['middle one', 'tail one'], 'oldest first, each once');
  assert.deepEqual([s.title, s.stage.name], ['n', 'Planning']);
});

test('the skipped middle keeps the newest 30 muse exec calls', () => {
  const t = Date.now() - 60000;
  const many = (from, n) => Array.from({ length: n }, (_, i) => ({ ...use(`m${from + i}`, 'Bash', { command: `muse exec "p${from + i}"` }), timestamp: new Date(t + from + i).toISOString() }));
  bigClaude('cl-many', { head: many(0, 5), middle: many(5, 40), tail: many(45, 5) }, t);
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.deepEqual(find(w, 'cl-many').museExecs.map((x) => x.prompt), Array.from({ length: 30 }, (_, i) => `p${20 + i}`));
});

test('T3 threads launched in the skipped middle are remembered, wherever the call and its result sit', () => {
  const t = Date.now() - 60000;
  const bare = `mcp:launch:${'a'.repeat(64)}`;
  bigClaude('cl-t3', {
    head: [use('h', 'mcp__t3-code__t3_thread_launch')],
    middle: [
      result('h', [{ type: 'text', text: '{"threadId":"mcp:head-call"}' }]),
      use('m', 'mcp__t3__t3_thread_launch'), result('m', '{"threadId":"mcp:middle"}'),
      use('b', 'Bash', { command: 't3 thread start p "x"' }), result('b', `started ${bare}`),
      use('o', 'Bash', { command: 'cat log' }), result('o', '{"threadId":"mcp:only-printed"}'),
      use('e', 'mcp__t3-code__t3_thread_launch'), use('live', 'mcp__t3-code__t3_thread_launch'),
    ],
    tail: [result('e', '{"threadId":"mcp:tail-result"}')],
  }, t);
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  assert.deepEqual([...find(w, 'cl-t3').t3Threads].sort(), ['mcp:head-call', 'mcp:middle', 'mcp:tail-result', bare].sort());
  // a call still waiting for its result when the board opened
  fs.appendFileSync(path.join(BASE, 'claude', 'projects', 'p', 'cl-t3.jsonl'), JSON.stringify({ timestamp: new Date().toISOString(), ...result('live', '{"threadId":"mcp:live"}') }) + '\n');
  w.tick();
  assert.ok(find(w, 'cl-t3').t3Threads.includes('mcp:live'));
});

test('a T3 launch answered while the skipped middle is still being read is remembered', () => {
  const file = bigClaude('cl-late', { middle: [use('m', 'mcp__t3__t3_thread_launch')] }, Date.now() - 60000);
  const w = new Watcher({ psQuery: allAlive, backfill: { chunk: 16 * 1024, perTick: 16 * 1024 } });
  w.tick();
  fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...result('m', '{"threadId":"mcp:late"}') }) + '\n');
  for (let i = 0; i < 3000 && w.backfills.has(file); i++) w.tick();
  assert.equal(w.backfills.has(file), false);
  assert.deepEqual(find(w, 'cl-late').t3Threads, ['mcp:late']);
});

dbTest('T3: a delegated Muse thread has its title and its parent, also under a second Claude account', () => {
  const file = path.join(BASE, 't3', 'userdata', 'statev2.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, provider TEXT, status TEXT, updated_at TEXT, payload_json TEXT)');
  db.exec('CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, payload_json TEXT)');
  const add = (thread, provider, driver, nativeId, title, parent = null, status = 'active', deletedAt = null) => {
    db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?)')
      .run(thread, provider, status, new Date(Date.now() + 1000).toISOString(), JSON.stringify({ driver, nativeThreadRef: { nativeId } }));
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)').run(thread, title, JSON.stringify({ lineage: { parentThreadId: parent }, deletedAt }));
  };
  const [delegated, launched, own, idle, deleted] = Array.from({ length: 5 }, () => crypto.randomUUID());
  const t = Date.now() - 1000;
  claudeBash('cl-b', 'ls', t, [{ type: 'tool_use', id: 'l1', name: 'mcp__t3-code__t3_thread_launch', input: {} }]);
  fs.appendFileSync(path.join(BASE, 'claude', 'projects', 'p', 'cl-b.jsonl'),
    JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'l1', content: '{"threadId":"mcp:launched"}' }] } }) + '\n');
  add('th-parent', 'claude-com', 'claudeAgent', 'cl-b', 'Parent');
  add('th-child', 'muse', 'muse', delegated, 'Write the tests', 'th-parent');
  add('mcp:launched', 'muse', 'muse', launched, 'A thread of its own');
  add('th-own', 'my-muse', 'muse', own, 'Opened by hand');
  add('th-idle', 'muse', 'muse', idle, 'Idle', null, 'idle');
  add('th-gone', 'muse', 'muse', deleted, 'Deleted thread', 'th-parent', 'idle', new Date().toISOString());
  db.close();
  for (const id of [delegated, launched, own, idle, deleted]) museLog(id, [meta(), run('started', { prompt: 'go' })], { lock: lockFor(5001) });
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  const got = (id) => { const s = find(w, id); return [s.title, s.parentId, s.spawnedBy ?? null]; };
  assert.deepEqual(got(delegated), ['Write the tests', 'cl-b', 'claude']);
  assert.deepEqual(got(launched), ['A thread of its own', 'cl-b', 'claude']);
  assert.deepEqual(got(own), ['Opened by hand', null, null]);
  assert.deepEqual(got(deleted), [null, 'cl-b', 'claude'], 'T3 replaces the title of a thread you delete');
  assert.equal(find(w, 'cl-b').title, 'Parent');
  assert.equal(find(w, idle).status, 'thinking', 'T3 calls the thread idle; the log has not ended the turn');
});

test('a Muse that launches a T3 thread remembers its id', () => {
  for (const name of ['mcp__t3_code__t3_thread_launch', 'muse.mcp__t3_code__t3_thread_launch', 'mcp__t3__t3_thread_launch']) {
    const s = feed(muse(), run('started', { prompt: 'x' }), calls(call('l', name), call('o', 'bash', { command: 'cat log' })),
      run('tool_result_batch_committed', { results: [{ tool_call_id: 'l', text: '{"threadId":"mcp:abc"}' }, { tool_call_id: 'o', text: '{"threadId":"mcp:nope"}' }] }));
    assert.deepEqual(s.t3Threads, ['mcp:abc']);
  }
});

test('privacy mode hides what a Muse session says', () => {
  const id = crypto.randomUUID();
  museLog(id, [meta(), run('started', { prompt: 'secret' }), calls(call('a', 'bash', { command: 'cat secret' }))], { lock: lockFor(6001) });
  const w = new Watcher({ psQuery: allAlive });
  w.tick();
  const row = snapshot(w, { privacy: true }).sessions.find((s) => s.id === id);
  assert.deepEqual([row.prompt, row.reply, row.title, row.activity], [null, null, null, 'Shell']);
});
