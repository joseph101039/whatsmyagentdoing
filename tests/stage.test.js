'use strict';

// The stage line ("2.Planning") comes from "[X/N] Stage" markers in a main
// Claude session's replies; the name comes from your rename, the agent name,
// a `/rename …` the reply suggested, or Claude Code's ai-title. Big logs are
// read head + tail on open, so the skipped middle is read backwards later
// for those fields only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// watcher.js resolves its directories at require time.
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-stage-'));
process.env.CLAUDE_CONFIG_DIR = path.join(BASE, 'claude');
process.env.CODEX_HOME = path.join(BASE, 'codex');
process.env.T3CODE_HOME = path.join(BASE, 't3'); // never the developer's real T3 db
process.env.GEMINI_CLI_HOME = path.join(BASE, 'gemini');
process.env.QWEN_HOME = path.join(BASE, 'qwen');
process.env.XDG_DATA_HOME = path.join(BASE, 'xdg'); // Muse sessions
process.env.LOCAL_LLM_STATE_DIR = path.join(BASE, 'llm-state');
const { Watcher } = require('../src/watcher');
const { newSession, applyClaude, applyCodex, pendingBackground } = require('../src/parsers');
const { mergeSessions } = require('../src/agentdeck');
const { snapshot } = require('../src/server');
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));

const T0 = Date.parse('2026-11-25T04:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

const reply = (text, over = {}) => ({
  type: 'assistant', timestamp: iso(T0), ...over,
  message: { model: 'claude-opus', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
});
const prompt = (content, over = {}) => ({ type: 'user', timestamp: iso(T0), message: { role: 'user', content }, ...over });

function run(lines, s = newSession('claude', 'c1', '/x.jsonl')) {
  for (const d of lines) applyClaude(s, d);
  return s;
}
const stageOf = (...lines) => run(lines).stage || null;
const brief = (st) => st && { n: st.n, total: st.total, name: st.name };

// ---------------------------------------------------------------- markers

test('F1: a marker inside a tool result is not a stage', () => {
  const read = { type: 'user', timestamp: iso(T0), message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '[1/12] Brainstorming\n[2/12] Planning' }] } };
  const arr = { type: 'user', timestamp: iso(T0), message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', content: [{ type: 'text', text: '[1/12] Brainstorming' }] }] } };
  assert.equal(stageOf(read, arr), null);
});

test('F2: your prompt, a meta line and a compact summary are not stages', () => {
  assert.equal(stageOf(prompt('[3/10] x')), null);
  assert.equal(stageOf(prompt([{ type: 'text', text: '[3/10] x' }])), null);
  assert.equal(stageOf(prompt('[3/10] x', { isMeta: true })), null);
  assert.equal(stageOf(prompt('This session is being continued…\n[3/10] x', { isCompactSummary: true })), null);
});

test('F3: a marker mid-sentence is not a stage', () => {
  assert.equal(stageOf(reply('E2E failed, so back to [4/12] Implementation.')), null);
  assert.equal(stageOf(reply('退回 [4/12] 重做')), null);
});

test('F4: wrapped and bracketed markers all read as the same stage', () => {
  for (const text of ['**[2/12] Planning**', '`[2/12] Planning`', '[2/12] [Planning]', '__[2/12] Planning__', '  [2/12] Planning']) {
    assert.deepEqual(brief(stageOf(reply(text))), { n: 2, total: 12, name: 'Planning' }, text);
  }
  // the sentence that carries on after the name is not part of it
  assert.equal(stageOf(reply('[1/12] Brainstorming — 先查事實')).name, 'Brainstorming');
  assert.equal(stageOf(reply('`[4/12] Implementation` — dispatched')).name, 'Implementation');
  assert.equal(stageOf(reply('[4/12] Implementation（跳過 Stage 1–3）')).name, 'Implementation');
  assert.equal(stageOf(reply('**[10/10] PR / 推送**：先推 MR')).name, 'PR / 推送');
  assert.deepEqual(brief(stageOf(reply('[1/3] Decompose\n\nFirst, the facts.'))), { n: 1, total: 3, name: 'Decompose' });
  assert.equal(stageOf(reply('[5/12] ' + 'x'.repeat(60))).name.length, 40);
  // commas are part of a name; only explanations after a separator are cut
  assert.equal(stageOf(reply('[2/12] Review, Security')).name, 'Review, Security');
  assert.equal(stageOf(reply('[6/12] Testing 結束，接下來是 Commit。')).name, 'Testing 結束');
  assert.equal(stageOf(reply('[6/12] Testing。下一步')).name, 'Testing');
  assert.equal(stageOf(reply('[6/12] Testing；然後 Commit')).name, 'Testing');
  assert.equal(stageOf(reply('[3/10] Minimal Fix. Then the test')).name, 'Minimal Fix');
  assert.equal(stageOf(reply('[3/10] Minimal Fix; then the test')).name, 'Minimal Fix');
  assert.equal(stageOf(reply('[3/10] Minimal Fix.')).name, 'Minimal Fix');
  assert.equal(stageOf(reply('[4/12] v1.2 rollout')).name, 'v1.2 rollout');
  // the 40-character cap counts graphemes, so an emoji is never cut in half
  const emoji = stageOf(reply('[5/12] ' + 'x'.repeat(39) + '👨‍👩‍👧😀')).name;
  assert.equal(emoji, 'x'.repeat(39) + '👨‍👩‍👧');
  assert.equal(stageOf(reply('[5/12] ' + 'x'.repeat(39) + '😀😀')).name, 'x'.repeat(39) + '😀');
  const st = stageOf(reply('[2/12] Planning'));
  assert.equal(st.at, T0);
});

test('F5: a count outside 3–15 or a step outside 1–N is not a stage', () => {
  for (const text of ['[1/2] x', '[1/16] x', '[13/12] x', '[0/12] x', '[2/12]', '[2/12]   ']) {
    assert.equal(stageOf(reply(text)), null, text);
  }
  assert.equal(stageOf(reply('[15/15] Last')).n, 15);
  assert.equal(stageOf(reply('[3/3] Evaluate Output')).n, 3);
});

test('F6: the last marker in a block wins, and a later one replaces it', () => {
  assert.equal(stageOf(reply('[6/12] Testing\ndone.\n[7/12] Commit')).n, 7);
  const s = run([reply('[2/12] Planning'), prompt('go on'), reply('more planning'), reply('[3/12] Spec Alignment Check')]);
  assert.equal(s.stage.n, 3);
});

test('a stage outlives the turns inside it', () => {
  const s = run([reply('[4/12] Implementation'), prompt('next'), reply('still working'), prompt('and?')]);
  assert.deepEqual(brief(s.stage), { n: 4, total: 12, name: 'Implementation' });
});

test('F7: code fences and quotes show markers and renames as examples', () => {
  const fenced = 'Print it like this:\n```\n[3/12] Spec Alignment Check\n/rename t2078-x\n`/rename t2078-fence`\n```\nok';
  const quoted = '> [3/12] Spec Alignment Check\n> `/rename t2078-quote`';
  const s = run([reply(fenced), reply(quoted)]);
  assert.equal(s.stage || null, null);
  assert.equal(s.suggestedTitle || null, null);
  assert.equal(s.title, null);
});

test('F7: a fence opened in one text block and closed in a later one hides what is between', () => {
  const blocks = (...texts) => ({ type: 'assistant', timestamp: iso(T0), message: { stop_reason: 'end_turn', content: texts.map((text) => ({ type: 'text', text })) } });
  const s = run([blocks('```', '[3/12] Spec Alignment Check\n`/rename t1-fenced`', '```'), blocks('```js\nconst a = 1;', '[4/12] Implementation', 'still code\n```')]);
  assert.equal(s.stage || null, null);
  assert.equal(s.title, null);
  // the fence state does not leak into the next message
  assert.equal(run([blocks('```\nopen'), reply('[5/12] Review')]).stage.n, 5);
});

test('F8: a subagent line or an API error does not set the stage or name', () => {
  const s = run([
    reply('[2/12] Planning\n`/rename t1-side`', { isSidechain: true }),
    reply('[3/12] Spec Alignment Check\n`/rename t1-err`', { isApiErrorMessage: true }),
  ]);
  assert.equal(s.stage || null, null);
  assert.equal(s.title, null);
});

// ------------------------------------------------------------------ names

test('F9: placeholder renames from rule text do not name the session', () => {
  for (const cmd of ['`/rename t{單號}-…`', '`/rename t2273-xxx`', '`/rename t2078-desc`', '`/rename xxx`', '`/rename <name>`', '`/rename t2078-...`']) {
    assert.equal(run([reply(`Paste ${cmd} to rename.`)]).title, null, cmd);
  }
  const s = run([reply('Ticket known: paste `/rename t2273-collect-words` once.')]);
  assert.equal(s.suggestedTitle, 't2273-collect-words');
  assert.equal(s.title, 't2273-collect-words');
  // a rename outside backticks is prose, not a command to paste
  assert.equal(run([reply('I would /rename t1-plain later')]).title, null);
});

const custom = { type: 'custom-title', customTitle: 'my name', sessionId: 'c1' };
const agent = { type: 'agent-name', agentName: 'agent-x', sessionId: 'c1' };
const aiTitle = { type: 'ai-title', aiTitle: 'Wingscode Taiga issue 2328', sessionId: 'c1' };
const suggest = reply('Paste `/rename t2328-fix-login`');

function permutations(a) {
  if (a.length <= 1) return [a];
  return a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));
}

test('F10: your rename wins over the suggested name and the ai-title in any order', () => {
  for (const order of permutations([custom, suggest, aiTitle])) assert.equal(run(order).title, 'my name');
  for (const order of permutations([agent, suggest, aiTitle])) assert.equal(run(order).title, 'agent-x');
  for (const order of permutations([suggest, aiTitle])) assert.equal(run(order).title, 't2328-fix-login');
  // a later rename of yours replaces the earlier one
  assert.equal(run([custom, { ...custom, customTitle: 'renamed again' }]).title, 'renamed again');
});

test('F11: with only an ai-title, the ai-title names the session', () => {
  assert.equal(run([prompt('hello'), aiTitle]).title, 'Wingscode Taiga issue 2328');
});

test('a subagent still falls back to the first line of its task', () => {
  const s = newSession('claude', 'sub', '/x.jsonl');
  s.subagent = true;
  run([prompt('Review the parser change', { isSidechain: true }), prompt('second task', { isSidechain: true })], s);
  assert.equal(s.title, 'Review the parser change');
});

test('F12: Codex and AgentDeck names keep their own paths', () => {
  // AgentDeck's name fills only a log without one
  const NOW = Date.now();
  const row = { key: 'claude-c1', provider: 'claude', sessionId: 'c1', state: 'working', updatedAt: iso(NOW - 1000), projectPath: '/p', agentPid: 1, name: 'deck name', running: true };
  const feed = { schemaVersion: 1, generatedAt: iso(NOW - 1000), sessions: [row] };
  const bare = { ...newSession('claude', 'c1', '/x.jsonl'), lastEventAt: NOW - 500 };
  assert.equal(mergeSessions([bare], feed, new Map(), NOW)[0].title, 'deck name');
  const named = { ...run([aiTitle]), id: 'c1', lastEventAt: NOW - 500 };
  assert.equal(mergeSessions([named], feed, new Map(), NOW)[0].title, 'Wingscode Taiga issue 2328');

  // a Codex reply suggesting a rename or carrying a marker changes neither
  const cx = newSession('codex', 'x1', '/r.jsonl');
  applyCodex(cx, { type: 'event_msg', timestamp: iso(T0), payload: { type: 'agent_message', message: '[2/12] Planning\n`/rename t1-codex`' } });
  assert.equal(cx.title, null);
  assert.equal(cx.stage, undefined);

  // the Codex session index still names its session
  const id = '01a185c7-9657-7472-b346-4cdd7651fd5b';
  const now = new Date();
  const dir = path.join(BASE, 'codex', 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-2026-11-25T00-00-00-${id}.jsonl`),
    JSON.stringify({ timestamp: now.toISOString(), type: 'session_meta', payload: { id, cwd: '/p/codex' } }) + '\n');
  fs.writeFileSync(path.join(BASE, 'codex', 'session_index.jsonl'), JSON.stringify({ id, thread_name: 'codex name' }) + '\n');
  const w = new Watcher({ hours: 24 });
  w.tick();
  assert.equal(w.sessions().find((s) => s.id === id).title, 'codex name');
});

// ----------------------------------------------------------- big-log backfill

const KB = 1024;
const PROJECT = path.join(BASE, 'claude', 'projects', '-p-big');
let seq = 0;
// Every watcher reads every log on disk, so each test's logs go when it ends
// and one test's backfill never spends another's budget.
const written = [];
test.afterEach(() => { for (const f of written.splice(0)) fs.rmSync(f, { force: true }); });

// head (prompt) · filler · middle · filler past the tail window · tail
function bigLog(middle, tail, { headPad = 200 * KB, tailPad = 800 * KB, head = [] } = {}) {
  const id = `big${++seq}`;
  const now = Date.now();
  const ts = (ago) => new Date(now - ago).toISOString();
  const filler = (n) => {
    const out = [];
    // multi-byte filler, so chunk edges land inside characters
    const line = { type: 'progress', timestamp: ts(30_000), data: '中文填充'.repeat(80) };
    const size = Buffer.byteLength(JSON.stringify(line)) + 1;
    for (let b = 0; b < n; b += size) out.push(line);
    return out;
  };
  const lines = [
    { type: 'user', timestamp: ts(60_000), cwd: '/p/big', sessionId: id, message: { role: 'user', content: 'hello' } },
    ...head.map((l) => ({ timestamp: ts(50_000), ...l })),
    ...filler(headPad),
    ...middle.map((l) => ({ timestamp: ts(40_000), ...l })),
    ...filler(tailPad),
    ...tail.map((l) => ({ timestamp: ts(1000), ...l })),
  ];
  const file = path.join(PROJECT, `${id}.jsonl`);
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  written.push(file);
  return { id, file };
}
const session = (w, id) => w.sessions().find((s) => s.id === id);
const endTurn = reply('all done');

test('F13: a stage and a rename only in the skipped middle are filled in; status comes from the tail', () => {
  const { id } = bigLog([
    reply('[3/10] Minimal Fix'),
    custom,
    // would read as waiting / a pending task if the backfill applied it
    { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_q', name: 'AskUserQuestion', input: {} }] } },
    { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_b', name: 'Bash', input: { command: 'sleep 9', run_in_background: true } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_b', content: 'running' }] }, toolUseResult: { backgroundTaskId: 'bmid' } },
  ], [endTurn]);
  const w = new Watcher({ hours: 24 });
  w.tick();
  const s = session(w, id);
  assert.deepEqual(brief(s.stage), { n: 3, total: 10, name: 'Minimal Fix' });
  assert.equal(s.title, 'my name');
  assert.equal(s.status, 'done');
  assert.equal(pendingBackground(s), 0);
  assert.equal(s.cwd, '/p/big');
  assert.equal(w.backfills.size, 0);
});

test('F14: the tail keeps its newer stage; the middle fills only what is missing', () => {
  const { id } = bigLog(
    [aiTitle, reply('[2/12] Planning'), custom, reply('[3/12] Spec Alignment Check\n`/rename t9-old`')],
    [reply('[5/12] Review'), reply('`/rename t9-new`')],
  );
  const w = new Watcher({ hours: 24 });
  w.tick();
  const s = session(w, id);
  assert.deepEqual(brief(s.stage), { n: 5, total: 12, name: 'Review' });
  assert.equal(s.suggestedTitle, 't9-new');
  assert.equal(s.customTitle, 'my name');
  assert.equal(s.aiTitle, 'Wingscode Taiga issue 2328');
  assert.equal(s.title, 'my name');
});

test('a newer middle value replaces the head\'s; a tail value is never replaced', () => {
  const { id } = bigLog(
    [reply('[1/12] Brainstorming (middle, older)'), { ...custom, customTitle: 'middle older' }, reply('[2/12] Planning'), { ...custom, customTitle: 'middle name' }],
    [endTurn],
    { head: [reply('[1/12] Brainstorming'), { ...custom, customTitle: 'head name' }, aiTitle] },
  );
  const w = new Watcher({ hours: 24 });
  w.tick();
  const s = session(w, id);
  assert.deepEqual(brief(s.stage), { n: 2, total: 12, name: 'Planning' });
  assert.equal(s.title, 'middle name');
  // the head's value stays where the middle has none
  assert.equal(s.aiTitle, 'Wingscode Taiga issue 2328');

  const tailWins = bigLog(
    [reply('[2/12] Planning'), { ...custom, customTitle: 'middle name' }],
    [reply('[1/12] Brainstorming'), { ...custom, customTitle: 'head name' }, endTurn],
    { head: [reply('[1/12] Brainstorming'), { ...custom, customTitle: 'head name' }] },
  );
  const w2 = new Watcher({ hours: 24 });
  w2.tick();
  const t = session(w2, tailWins.id);
  // the tail repeats the head's values: they are the newest, so they stay
  assert.equal(t.stage.n, 1);
  assert.equal(t.title, 'head name');
});

test('a live update to a head-sourced field is not undone by the backfill', () => {
  const { id, file } = bigLog([reply('[2/12] Planning')], [endTurn], { head: [reply('[1/12] Brainstorming')], tailPad: 1100 * KB });
  const w = new Watcher({ hours: 24, backfill: { chunk: 16 * KB, perTick: 16 * KB } });
  w.tick();
  assert.equal(session(w, id).stage.n, 1);
  fs.appendFileSync(file, JSON.stringify(reply('[4/12] Implementation', { timestamp: new Date().toISOString() })) + '\n');
  for (let i = 0; i < 200 && w.backfills.has(file); i++) w.tick();
  assert.equal(session(w, id).stage.n, 4);
});

test('a live line that sets a field back to the head value still beats the middle', () => {
  const { id, file } = bigLog(
    [{ ...custom, customTitle: 'B' }, reply('[2/12] Planning')],
    [endTurn],
    { head: [{ ...custom, customTitle: 'A' }, reply('[1/12] Brainstorming')], tailPad: 1100 * KB },
  );
  const w = new Watcher({ hours: 24, backfill: { chunk: 16 * KB, perTick: 16 * KB } });
  w.tick();
  assert.equal(session(w, id).title, 'A');
  assert.ok(w.backfills.has(file), 'backfill still pending');
  // the newest lines repeat the head's values exactly
  const now = new Date().toISOString();
  fs.appendFileSync(file, JSON.stringify({ ...custom, customTitle: 'A' }) + '\n' + JSON.stringify(reply('[1/12] Brainstorming', { timestamp: now })) + '\n');
  for (let i = 0; i < 200 && w.backfills.has(file); i++) w.tick();
  assert.equal(w.backfills.has(file), false);
  const s = session(w, id);
  assert.equal(s.title, 'A');
  assert.equal(s.stage.n, 1);
});

test('the newest of several middle values is the one kept', () => {
  const { id } = bigLog([
    { ...custom, customTitle: 'older name' }, reply('[2/12] Planning'),
    { ...custom, customTitle: 'newer name' }, reply('[4/12] Implementation'),
  ], [endTurn]);
  const w = new Watcher({ hours: 24 });
  w.tick();
  const s = session(w, id);
  assert.equal(s.title, 'newer name');
  assert.equal(s.stage.n, 4);
});

test('F15: lines cut across chunk edges and inside multi-byte characters are read whole', () => {
  const name = '實作階段名稱測試';
  const middle = [
    reply(`[4/12] ${name}\n\n` + '說明文字'.repeat(40)),
    { ...custom, customTitle: '中文名稱' + '字'.repeat(30) },
    { ...aiTitle, aiTitle: '自動標題測試' },
  ];
  const { id } = bigLog(middle, [endTurn], { tailPad: 770 * KB });
  for (let chunk = 61; chunk < 140; chunk += 7) {
    const w = new Watcher({ hours: 24, backfill: { chunk } });
    w.tick();
    const s = session(w, id);
    assert.equal(s.stage && s.stage.name, name, `chunk ${chunk}`);
    assert.equal(s.customTitle, '中文名稱' + '字'.repeat(30), `chunk ${chunk}`);
    assert.equal(s.aiTitle, '自動標題測試', `chunk ${chunk}`);
  }
});

test('lines cut by the head and tail windows are read by the backfill', () => {
  // size the head so the custom-title line straddles HEAD_BYTES, and the
  // tail so the ai-title line straddles size - TAIL_BYTES
  const HEAD = 128 * KB, TAIL = 768 * KB;
  const first = { type: 'user', timestamp: iso(T0), cwd: '/p/edge', message: { role: 'user', content: 'hi' } };
  const pad = (n) => ({ type: 'progress', timestamp: iso(T0), data: 'x'.repeat(n) });
  const edgeA = { ...custom, customTitle: 'edge name', pad: 'y'.repeat(400) };
  const edgeB = { ...aiTitle, pad: 'z'.repeat(400) };
  const line = (d) => JSON.stringify(d) + '\n';
  const bytes = (str) => Buffer.byteLength(str);
  const over = bytes(line(pad(0)));
  // each edge falls 100 bytes into a ~450-byte line
  const headPart = line(first) + line(pad(HEAD - 100 - bytes(line(first)) - over));
  const middle = line(edgeA) + line(pad(300 * KB));
  const tailPart = line(pad(TAIL - 100 - bytes(line(endTurn)) - over)) + line(endTurn);
  const text = headPart + middle + line(edgeB) + tailPart;
  const size = Buffer.byteLength(text);
  const a = Buffer.byteLength(headPart);
  const b = Buffer.byteLength(headPart + middle);
  assert.ok(a < HEAD && a + Buffer.byteLength(line(edgeA)) > HEAD, 'custom-title straddles the head edge');
  assert.ok(b < size - TAIL && b + Buffer.byteLength(line(edgeB)) > size - TAIL, 'ai-title straddles the tail edge');
  const file = path.join(PROJECT, 'edge.jsonl');
  fs.writeFileSync(file, text);
  written.push(file);
  const w = new Watcher({ hours: 24 });
  w.tick();
  const s = session(w, 'edge');
  assert.equal(s.customTitle, 'edge name');
  assert.equal(s.aiTitle, 'Wingscode Taiga issue 2328');
  assert.equal(s.status, 'done');
});

test('F16: a spent tick budget resumes on the next tick', () => {
  // the marker is the oldest middle line, so the whole range must be read
  const { id, file } = bigLog([reply('[6/12] Testing')], [endTurn], { tailPad: 1100 * KB });
  const w = new Watcher({ hours: 24, backfill: { chunk: 16 * KB, perTick: 64 * KB } });
  w.tick();
  assert.equal(session(w, id).stage || null, null);
  const job = w.backfills.get(file);
  assert.ok(job, 'backfill still pending');
  const ticks = Math.ceil((job.end - job.start) / (64 * KB));
  let last = job.pos;
  for (let i = 1; i < ticks && w.backfills.has(file); i++) {
    w.tick();
    if (w.backfills.has(file)) { assert.ok(job.pos < last, 'it moves on each tick'); last = job.pos; }
  }
  w.tick();
  assert.equal(session(w, id).stage.n, 6);
  assert.equal(w.backfills.has(file), false);
});

test('F16: a file that shrinks mid-scan drops its backfill without an error', () => {
  const { file } = bigLog([reply('[6/12] Testing')], [endTurn], { tailPad: 1100 * KB });
  const w = new Watcher({ hours: 24, backfill: { chunk: 16 * KB, perTick: 64 * KB } });
  w.tick();
  const job = w.backfills.get(file);
  assert.ok(job);
  fs.truncateSync(file, job.end - 10);
  assert.doesNotThrow(() => w.runBackfills());
  assert.equal(w.backfills.has(file), false);
  assert.doesNotThrow(() => w.tick());
});

test('a log that still wants a name is read before those that only look for launches', () => {
  const all = [{ ...custom, customTitle: 'n' }, { type: 'agent-name', agentName: 'n' }, aiTitle, reply('[2/12] Planning\n`/rename t9-n`')];
  for (let i = 0; i < 4; i++) bigLog([], all);
  const { id, file } = bigLog([custom], [endTurn]);
  // enough for one log's middle, not for two
  const w = new Watcher({ hours: 24, backfill: { chunk: 64 * KB, perTick: 320 * KB } });
  w.tick();
  assert.equal(session(w, id).title, 'my name');
  assert.ok(w.backfills.size > 1, 'the others are still being read');
  for (let i = 0; i < 100 && w.backfills.size; i++) w.tick();
  assert.equal(w.backfills.size, 0);
  assert.equal(w.trackers.get(file).fromHead, undefined);
});

test('the per-file cap ends a backfill that finds nothing', () => {
  const { id, file } = bigLog([reply('[6/12] Testing')], [endTurn], { tailPad: 1100 * KB });
  const w = new Watcher({ hours: 24, backfill: { chunk: 16 * KB, perFile: 128 * KB } });
  w.tick();
  assert.equal(session(w, id).stage || null, null);
  assert.equal(w.backfills.has(file), false);
});

test('subagent logs and complete small logs get no backfill', () => {
  const sub = path.join(PROJECT, 'parent1', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const { file } = bigLog([reply('[2/12] Planning')], [endTurn]);
  fs.copyFileSync(file, path.join(sub, 'agent-1.jsonl'));
  written.push(path.join(sub, 'agent-1.jsonl'));
  const w = new Watcher({ hours: 24 });
  w.open({ agent: 'claude', file: path.join(sub, 'agent-1.jsonl'), id: 'agent-1', parentId: 'parent1' }, fs.statSync(path.join(sub, 'agent-1.jsonl')));
  assert.equal(w.backfills.size, 0);
});

// ------------------------------------------------------------------- view

test('F17: subagents show no stage; privacy keeps only the position', () => {
  const main = { ...run([reply('[2/12] Planning')]), id: 'm', lastEventAt: Date.now() };
  const sub = { ...run([reply('[3/12] Spec')]), id: 's', subagent: true, parentId: 'm', lastEventAt: Date.now() };
  const view = (privacy) => Object.fromEntries(snapshot({ sessions: () => [main, sub] }, { privacy, demo: true }).sessions.map((x) => [x.id, x]));
  const open = view(false);
  assert.deepEqual(open.m.stage, { n: 2, total: 12, name: 'Planning' });
  assert.equal(open.s.stage, null);
  const priv = view(true);
  assert.deepEqual(priv.m.stage, { n: 2, total: 12, name: null });
  assert.equal(priv.s.stage, null);
  // privacy must not change the session itself
  assert.equal(main.stage.name, 'Planning');
});

// ------------------------------------------------------------ subagent task

const SUBS = path.join(PROJECT, 'parent-task', 'subagents');

function subLog(id) {
  fs.mkdirSync(SUBS, { recursive: true });
  const file = path.join(SUBS, `${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify(prompt('Look into the parser', { isSidechain: true, timestamp: new Date().toISOString() })) + '\n');
  written.push(file);
  return { id, meta: path.join(SUBS, `${id}.meta.json`) };
}
let metaClock = Date.now() - 60_000;
function writeMeta(file, body) {
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  // a distinct mtime per write, whatever the filesystem's resolution
  metaClock += 1000;
  fs.utimesSync(file, new Date(metaClock), new Date(metaClock));
  if (!written.includes(file)) written.push(file);
}
// counts reads (opens) of one path while fn runs
function opens(file, fn) {
  const real = fs.openSync;
  let n = 0;
  fs.openSync = (p, ...rest) => { if (p === file) n++; return real(p, ...rest); };
  try { fn(); } finally { fs.openSync = real; }
  return n;
}

test('F19: a task meta that appears late, or is repaired, is picked up on its next change', () => {
  const { id, meta } = subLog('agent-late');
  const w = new Watcher({ hours: 24 });
  w.tick();
  assert.equal(session(w, id).task, null);
  // missing: stat only, never opened
  assert.equal(opens(meta, () => { w.tick(); w.tick(); }), 0);
  writeMeta(meta, '{"description": "Fix the pars');
  w.tick();
  assert.equal(session(w, id).task, null);
  // unchanged broken file is not read again
  assert.equal(opens(meta, () => { w.tick(); w.tick(); }), 0);
  writeMeta(meta, { agentType: 'general-purpose', description: '  Fix the parser  ' });
  assert.equal(opens(meta, () => w.tick()), 1);
  assert.equal(session(w, id).task, 'Fix the parser');
  // a valid task is final
  writeMeta(meta, { description: 'Something else' });
  assert.equal(opens(meta, () => w.tick()), 0);
  assert.equal(session(w, id).task, 'Fix the parser');
});

test('F19: a blank, non-string or missing description is no task; a long one is cut to 200', () => {
  const cases = [
    [{ description: '   ' }, null],
    [{ description: 42 }, null],
    [{ agentType: 'x' }, null],
    [[1, 2], null],
    ['null', null],
    [{ description: '任'.repeat(300) }, '任'.repeat(200)],
    [{ description: '😀'.repeat(250) }, '😀'.repeat(200)],
  ];
  cases.forEach(([body, want], i) => {
    const { id, meta } = subLog(`agent-case${i}`);
    writeMeta(meta, body);
    const w = new Watcher({ hours: 24 });
    w.tick();
    assert.equal(session(w, id).task, want, JSON.stringify(body).slice(0, 40));
  });
  // a meta file over 64KB is not read past the cap, so it is no task
  const { id, meta } = subLog('agent-huge');
  writeMeta(meta, { description: 'big', pad: 'x'.repeat(70 * 1024) });
  const w = new Watcher({ hours: 24 });
  w.tick();
  assert.equal(session(w, id).task, null);
});

test('F20: privacy hides a subagent task; a main session never has one', () => {
  const sub = { ...newSession('claude', 's', '/x.jsonl'), subagent: true, parentId: 'm', task: 'Fix the parser', lastEventAt: Date.now() };
  const main = { ...newSession('claude', 'm', '/x.jsonl'), task: 'stray', lastEventAt: Date.now() };
  const view = (privacy) => Object.fromEntries(snapshot({ sessions: () => [main, sub] }, { privacy, demo: true }).sessions.map((x) => [x.id, x]));
  assert.equal(view(false).s.task, 'Fix the parser');
  assert.equal(view(false).m.task, null);
  assert.equal(view(true).s.task, null);
});

// office.js is a browser script; run it with the two globals it touches at load.
function taskLabel() {
  const vm = require('node:vm');
  const ctx = { window: {}, Image: class {}, Intl };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/office.js'), 'utf8'), ctx);
  return ctx.window.OfficeTaskLabel;
}

test('F18: a subagent task is cut to about six wide characters by grapheme', () => {
  const label = taskLabel();
  assert.equal(label('修正集字交付文件並重傳 Taiga'), '修正集字交…');
  assert.equal(label('Implement wmad stage line'), 'Implement w…');
  assert.equal(label('W1-C 稽核'), 'W1-C 稽核');
  assert.equal(label('修正集字交付'), '修正集字交付');
  assert.equal(label('ab修正集字交'), 'ab修正集字交');
  assert.equal(label('Implement wm'), 'Implement wm');
  // a ZWJ family is one wide grapheme and is never split
  assert.equal(label('👨‍👩‍👧修正集字交付'), '👨‍👩‍👧修正集字…');
  assert.equal(label('🇹🇼🇹🇼🇹🇼🇹🇼🇹🇼🇹🇼🇹🇼'), '🇹🇼🇹🇼🇹🇼🇹🇼🇹🇼…');
  // a combining accent stays on its letter
  assert.equal(label('Café résumé review'), 'Café résumé…');
  assert.equal(label('  spaced\n  out  '), 'spaced out');
});
