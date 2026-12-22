'use strict';

// Turns raw session-log lines from Claude Code and Codex into one shared
// session shape. Both tools append JSONL as they work, so the last meaningful
// line tells us what the agent is doing right now.
//
// Status values:
//   thinking  – model is reasoning / waiting on the API
//   tool      – a tool call is in flight (activity says which)
//   typing    – it has started writing its reply but the turn is not over
//   waiting   – it asked you something and is blocked on you
//   done      – the turn finished
//   interrupted, error, idle

const path = require('path');
const { museExecCalls, promptKey } = require('./shell');

const WAITING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const STOP_TOOLS = new Set(['TaskStop', 'KillShell']);
// A background task outliving its turn this long is assumed lost (its
// completion notice fell outside the log tail, or the session was rewound).
const BG_MAX_MS = 60 * 60_000;

function newSession(agent, id, file) {
  return {
    agent,
    id,
    file,
    cwd: null,
    title: null,
    model: null,
    subagent: false,
    parentId: null,
    status: 'idle',
    activity: null,
    prompt: null,
    reply: null,
    error: null,
    turnStartedAt: null,
    lastEventAt: null,
    startedAt: null,
    // Claude: when each recent assistant message id first appeared, and that
    // time for the newest line's message; a message streamed across lines —
    // even interleaved with another — keeps its first line's time.
    assistantFirstSeen: null,
    lastAssistantId: null,
    lastAssistantFirstAt: null,
    // Qwen: the title from the log's custom_title records, the promptId of
    // the current turn, the runtime check's death mark, pending tool calls.
    qwenTitle: null,
    qwenPromptId: null,
    qwenRuntimeDead: null,
    qwenPending: null,
    // Muse: the name you gave the session, the run that is the current turn,
    // its open tool calls and approvals, and the first prompt as typed (the
    // watcher matches it to the `muse exec` command that started it).
    museTitle: null,
    museRunId: null,
    museRunOver: false,
    museCalls: null,
    museApprovals: null,
    museFirstPrompt: null,
    // Claude: the `muse exec` commands it ran in Bash.
    museExecs: null,
    // T3: ids of launch calls awaiting their result (the t3 MCP tool and the
    // `t3 thread start` CLI in Bash), and the thread ids collected from those
    // results (the watcher links the launched sessions).
    t3Calls: null,
    t3BashCalls: null,
    t3Threads: null,
  };
}

function clean(text, max = 220) {
  if (!text) return null;
  let t = String(text);
  // Codex wraps the real prompt after injected context blocks.
  const marker = t.lastIndexOf('## My request:');
  if (marker !== -1) t = t.slice(marker + 14);
  t = t
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .replace(/<command-(message|args)>[\s\S]*?<\/command-\1>/g, ' ')
    // Drop injected context blocks (<foo attr="…">…</foo>); keep short inline tags' text.
    .replace(/<([a-zA-Z][\w-]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g, (m) => (m.length > 300 ? ' ' : m.replace(/<[^>]+>/g, ' ')))
    // Markdown noise reads badly in a two-line preview.
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`+|^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return null;
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function short(s, max = 90) {
  if (s == null) return '';
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function stamp(s, ts) {
  const t = ts ? Date.parse(ts) : NaN;
  if (Number.isFinite(t)) {
    s.lastEventAt = Math.max(s.lastEventAt || 0, t);
    if (!s.startedAt) s.startedAt = t;
  }
  return Number.isFinite(t) ? t : null;
}

function set(s, status, activity) {
  s.status = status;
  if (activity !== undefined) s.activity = activity;
  if (status !== 'error') s.error = null;
}

// ---------------------------------------------------------------- Claude Code

function describeClaudeTool(name, input = {}) {
  const base = (p) => (p ? path.basename(String(p)) : '');
  if (name.startsWith('mcp__')) {
    const [, server, ...rest] = name.split('__');
    return `${server} · ${rest.join('__')}`;
  }
  switch (name) {
    case 'Bash':
      return `Bash: ${short(input.description || input.command)}`;
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `${name} ${base(input.file_path || input.notebook_path)}`;
    case 'Grep':
    case 'Glob':
      return `${name} ${short(input.pattern, 60)}`;
    case 'WebFetch':
      try { return `WebFetch ${new URL(input.url).host}`; } catch { return 'WebFetch'; }
    case 'WebSearch':
      return `WebSearch “${short(input.query, 60)}”`;
    case 'Agent':
    case 'Task':
      return `Subagent: ${short(input.description || input.subagent_type, 60)}`;
    case 'Skill':
      return `Skill ${input.skill || ''}`;
    case 'TodoWrite':
      return 'Updating todo list';
    default:
      return name;
  }
}

// Background tasks (Bash run_in_background or timed out into the background,
// Monitor) outlive the turn that started them; the agent is woken by a
// <task-notification> once one ends. A stopped task gets no notice, so a
// successful TaskStop / KillShell ends it too. Results are matched to the
// call that made them, so only these tools can start or stop a task. Async
// subagents are left out: their own logs say whether they are busy.
const BG_TOOLS = new Set(['Bash', 'Monitor', ...STOP_TOOLS]);

function noteBackgroundCall(s, b) {
  if (!BG_TOOLS.has(b.name) || typeof b.id !== 'string') return;
  (s.bgCalls ||= Object.create(null))[b.id] = { name: b.name, stopId: b.input?.task_id || b.input?.shell_id };
}

function trackBackground(s, id, ts, ttl = BG_MAX_MS) {
  if (typeof id !== 'string' || !id) return;
  const at = ts || Date.now();
  s.bg ||= Object.create(null);
  for (const k in s.bg) if (s.bg[k] <= at) delete s.bg[k];
  s.bg[id] = at + ttl;
}

function endBackground(s, id) {
  if (s.bg && typeof id === 'string') delete s.bg[id];
}

function applyBackgroundResult(s, block, r, ts) {
  const call = s.bgCalls?.[block.tool_use_id];
  if (!call) return;
  delete s.bgCalls[block.tool_use_id];
  if (STOP_TOOLS.has(call.name)) { if (!block.is_error) endBackground(s, call.stopId); return; }
  if (!r || typeof r !== 'object') return;
  if (call.name === 'Bash') trackBackground(s, r.backgroundTaskId, ts);
  else trackBackground(s, r.taskId, ts, Math.max(BG_MAX_MS, (Number(r.timeoutMs) || 0) + 60_000));
}

// A notice with a <status> is the final one; Monitor events carry none.
function applyNotification(s, text) {
  if (!s.bg || typeof text !== 'string' || !text.includes('<task-notification>')) return;
  for (const m of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const id = m[1].match(/<task-id>([^<]+)<\/task-id>/);
    if (id && /<status>[^<]+<\/status>/.test(m[1])) endBackground(s, id[1].trim());
  }
}

function pendingBackground(s, now = Date.now()) {
  if (!s.bg) return 0;
  let n = 0;
  for (const k in s.bg) if (s.bg[k] > now) n++;
  return n;
}

// A Claude session that dispatched a local-llm-delegate job gets the job's id
// back in the result of that call; the watcher links the job's qwen session
// to this parent, and again from local_job_wait / local_job_result, which
// the parent calls later (so they often sit in the tail of a big log).
// Only those tools count: any other tool
// (a cat of state.json, a grep of the docs) can print a job id too.
// delegate_local is the dispatch itself; wait/result only poll a job, and a
// session may poll one it did not start, so the watcher prefers dispatches.
const QWEN_JOB_TOOLS = /(?:^|__)(delegate_local|local_job_wait|local_job_result)$/;
function noteQwenCall(s, b) {
  const m = typeof b.name === 'string' && typeof b.id === 'string' ? b.name.match(QWEN_JOB_TOOLS) : null;
  if (!m) return;
  const calls = (s.qwenCalls ||= []);
  calls.push({ id: b.id, dispatch: m[1] === 'delegate_local' });
  while (calls.length > 50) calls.shift();
}

function noteQwenJobs(s, x) {
  const call = s.qwenCalls && s.qwenCalls.find((c) => c.id === x.tool_use_id);
  if (!call) return;
  const txt = typeof x.content === 'string' ? x.content
    : Array.isArray(x.content) ? x.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
    : '';
  const m = txt.match(/"job_id"\s*:\s*"(j_\d{8}_[0-9a-f]{8})"/);
  if (!m) return;
  const jobs = call.dispatch ? (s.qwenJobs ||= []) : (s.qwenPolled ||= []);
  if (!jobs.includes(m[1])) jobs.push(m[1]);
  while (jobs.length > 50) jobs.shift();
}

// Threads opened through T3 Code report their thread id in the result of the
// launch call; the watcher links every launched session back to the session
// that launched it. Only the launch tools count — any other tool can print a
// thread id, so results are matched to a recorded call id, never grepped.
// Claude and Qwen name the t3 MCP tool in full.
// The server is `t3-code` inside T3 Code and `t3` outside it.
const T3_LAUNCH_MCP = new Set(['mcp__t3__t3_thread_launch', 'mcp__t3-code__t3_thread_launch']);
// Muse writes the server's dash as an underscore, sometimes behind `muse.`.
const T3_LAUNCH_MUSE_RE = /^(?:muse\.)?mcp__t3(?:[_-]code)?__t3_thread_launch$/;
// Codex logs the bare tool name with its MCP namespace beside it
// (mcp__t3_code_direct inside T3, mcp__t3 outside); a call logged without a
// namespace (older Codex) is taken by name alone.
const T3_LAUNCH_CODEX = new Set(['t3_thread_launch', 'delegate_task']);
const T3_CODEX_NAMESPACE_RE = /^mcp__t3(?:_code_direct)?$/;
const T3_THREAD_RE = /"threadId"\s*:\s*"([^"]+)"/;
const T3_CHILD_RE = /"childThreadId"\s*:\s*"([^"]+)"/;
const T3_MAX_THREADS = 100;
const ASSISTANT_SEEN_MAX = 50;
const T3_MAX_CALLS = 50;

function noteT3Launch(s, id) {
  if (typeof id !== 'string' || !id) return;
  const calls = (s.t3Calls ||= []);
  calls.push(id);
  while (calls.length > T3_MAX_CALLS) calls.shift();
}

function pushT3Thread(s, id) {
  if (typeof id !== 'string' || !id) return;
  const list = (s.t3Threads ||= []);
  if (list.includes(id)) return;
  list.push(id);
  while (list.length > T3_MAX_THREADS) list.shift();
}

function toolResultText(x) {
  return typeof x.content === 'string' ? x.content
    : Array.isArray(x.content) ? x.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
    : '';
}

// Claude: the tool_result of a recorded t3 MCP launch call.
function noteT3Result(s, x) {
  if (!s.t3Calls || typeof x.tool_use_id !== 'string' || !s.t3Calls.includes(x.tool_use_id)) return;
  const m = toolResultText(x).match(T3_THREAD_RE);
  if (m) pushT3Thread(s, m[1]);
}

// Claude also dispatches through the T3 CLI in Bash (the qwen-dispatch
// skill): `t3 thread start [--wait --json] <project> <message>`, sometimes
// as ~/.t3/bin/t3. With --json the result is JSON carrying "threadId";
// without it the CLI prints the id — in either thread id form. `t3 thread
// send` continues a thread and does not open one. Known limit: a run
// backgrounded with its output redirected to a file leaves no id in the
// tool_result, so that launch stays unlinked. The command is matched as
// text, so one that merely mentions `t3 thread start` (a grep over docs) is
// recorded too; its output is then searched for a thread id.
const T3_BASH_START_RE = /(^|[\s;&|/])t3\s+thread\s+start\b/;
const T3_BARE_ID_RE = /\bmcp:(?:launch:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/;

function isT3BashStart(b) {
  return b.name === 'Bash' && typeof b.id === 'string'
    && typeof b.input?.command === 'string' && T3_BASH_START_RE.test(b.input.command);
}

function noteT3BashCall(s, b) {
  if (!isT3BashStart(b)) return;
  const calls = (s.t3BashCalls ||= []);
  calls.push(b.id);
  while (calls.length > T3_MAX_CALLS) calls.shift();
}

// Claude: the tool_result of a recorded `t3 thread start` call — the JSON
// "threadId" first, the printed id as the fallback.
function noteT3BashResult(s, x) {
  if (!s.t3BashCalls || typeof x.tool_use_id !== 'string' || !s.t3BashCalls.includes(x.tool_use_id)) return;
  const txt = toolResultText(x);
  const m = txt.match(T3_THREAD_RE);
  if (m) { pushT3Thread(s, m[1]); return; }
  const bare = txt.match(T3_BARE_ID_RE);
  if (bare) pushT3Thread(s, bare[0]);
}

// The launches in lines older than the ones already applied: the watcher
// reads the skipped middle of a big Claude log backwards, so a call's result
// comes before the call. `results` holds what the results seen so far
// printed, by call id. Both return true when the session changed.
function noteOldResults(s, d, results) {
  const content = d && d.type === 'user' && Array.isArray(d.message?.content) ? d.message.content : [];
  let changed = false;
  for (const x of content) {
    if (!x || x.type !== 'tool_result' || typeof x.tool_use_id !== 'string') continue;
    const txt = toolResultText(x);
    const json = (txt.match(T3_THREAD_RE) || [])[1] || null;
    const bare = (txt.match(T3_BARE_ID_RE) || [])[0] || null;
    if (!json && !bare) continue;
    results.set(x.tool_use_id, { json, bare });
    // its call was in the head
    const known = (s.t3Calls || []).includes(x.tool_use_id) ? json : (s.t3BashCalls || []).includes(x.tool_use_id) ? json || bare : null;
    if (known && addOldest(s, 't3Threads', known, T3_MAX_THREADS)) changed = true;
  }
  return changed;
}

function noteOldCalls(s, d, results) {
  const content = d && d.type === 'assistant' && Array.isArray(d.message?.content) ? d.message.content : [];
  const ts = Date.parse(d && d.timestamp);
  let changed = false;
  for (const b of content) {
    if (!b || b.type !== 'tool_use') continue;
    if (noteMuseExec(s, b, ts)) changed = true;
    const bash = isT3BashStart(b);
    if (!bash && !(T3_LAUNCH_MCP.has(b.name) && typeof b.id === 'string')) continue;
    const r = results.get(b.id);
    const thread = r && (r.json || (bash ? r.bare : null));
    if (thread) { if (addOldest(s, 't3Threads', thread, T3_MAX_THREADS)) changed = true; }
    // no result yet: one that comes later still matches
    else if (!r) addOldest(s, bash ? 't3BashCalls' : 't3Calls', b.id, T3_MAX_CALLS);
  }
  return changed;
}

// Into a capped list that drops its oldest first: only where there is room.
function addOldest(s, key, value, max) {
  const list = (s[key] ||= []);
  if (list.includes(value) || list.length >= max) return false;
  list.unshift(value);
  return true;
}

// Claude can run Muse headless in Bash (`muse exec … "<prompt>"`). Muse's log
// does not say who started it, so what each call was given is kept and the
// watcher pairs it with the session that has that prompt (or --session-id).
const MUSE_EXEC_MAX = 30;
const MUSE_EXEC_TEXT_MAX = 64 * 1024;

// Returns true when there were any. Older lines may come after newer ones
// (noteOldCalls), so the list is kept in time order.
function noteMuseExec(s, b, ts) {
  if (b.name !== 'Bash' || !ts) return false;
  const cmd = b.input && typeof b.input.command === 'string' ? b.input.command : '';
  const calls = cmd.length > MUSE_EXEC_TEXT_MAX ? [] : museExecCalls(cmd);
  if (!calls.length) return false;
  const list = (s.museExecs ||= []);
  for (const c of calls) list.push({ at: ts, ...c });
  list.sort((a, c) => a.at - c.at);
  while (list.length > MUSE_EXEC_MAX) list.shift();
  return true;
}

// Lines of a reply that are prose: fenced code and `>` quotes often show a
// marker or command as an example rather than say it. A fence can open in
// one text block of a message and close in a later one, so the caller
// passes the same state through all of them.
function proseLines(text, state = { fence: false }) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (line.startsWith('```')) { state.fence = !state.fence; continue; }
    if (state.fence || line.startsWith('>')) continue;
    out.push(line);
  }
  return out;
}

// The first n user-perceived characters, so an emoji or an accented letter
// is never cut in half.
const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
function graphemeCap(text, n) {
  const gs = segmenter ? Array.from(segmenter.segment(text), (x) => x.segment) : Array.from(text);
  return gs.length > n ? gs.slice(0, n).join('') : text;
}

// A workflow that prints "[X/N] Stage" at the start of each stage, maybe
// wrapped in ** / __ / ` and with the name in []. Only a marker at the start
// of a line counts, so "back to [4/12]" mid-sentence does not. The name ends
// at the closing wrapper, where an explanation starts ("— …", ": …",
// "(…)") or where the sentence ends ("。", "；", ". ", "; "). A comma is
// part of a name like "Review, Security"; a full-width one ends a clause.
const STAGE_RE = /^(?:\*\*|__|`)?\[(\d{1,2})\/(\d{1,2})\](?:\*\*|__|`)?[ \t]+(.+)$/;
const STAGE_NAME_END = /\*\*|__|`|\s[—–-]\s|[:：(（，。；]|[.;](?=\s|$)/;

function findStage(lines) {
  let hit = null;
  for (const line of lines) {
    const m = line.match(STAGE_RE);
    if (!m) continue;
    const n = Number(m[1]), total = Number(m[2]);
    if (total < 3 || total > 15 || n < 1 || n > total) continue;
    const bracketed = m[3].match(/^\[([^\]\n]+)\]/);
    const name = graphemeCap((bracketed ? bracketed[1] : m[3].split(STAGE_NAME_END)[0]).replace(/[`*[\]]/g, '').trim(), 40);
    if (name) hit = { n, total, name };
  }
  return hit;
}

// A reply that hands you a `/rename NAME` to paste is naming the session.
// Rule text quoting the pattern (t{number}-…, t2273-xxx, t2078-desc) is not.
function findRename(lines) {
  let hit = null;
  for (const line of lines) {
    for (const m of line.matchAll(/`\/rename[ \t]+([^\s`]+)[ \t]*`/g)) {
      const name = m[1];
      if (/[{}<>…]|\.\.\./.test(name) || name === 'xxx' || name.endsWith('-xxx') || name.endsWith('desc')) continue;
      hit = name;
    }
  }
  return hit;
}

// What one Claude log line says about the session's name and stage, without
// touching its status. Shared by applyClaude and the watcher's backfill of
// the skipped middle of big logs.
function extractClaudeMeta(d) {
  if (!d || typeof d !== 'object') return {};
  switch (d.type) {
    case 'custom-title': return d.customTitle ? { customTitle: d.customTitle } : {};
    case 'agent-name': return d.agentName ? { agentName: d.agentName } : {};
    case 'ai-title': return d.aiTitle ? { aiTitle: d.aiTitle } : {};
    case 'assistant': {
      // Subagents and API errors don't speak for the main session.
      if (d.isSidechain || d.isApiErrorMessage) return {};
      const blocks = Array.isArray(d.message?.content) ? d.message.content : [];
      const out = {};
      const fence = { fence: false };
      for (const b of blocks) {
        if (b.type !== 'text' || typeof b.text !== 'string') continue;
        const lines = proseLines(b.text, fence);
        const stage = findStage(lines);
        if (stage) {
          const at = Date.parse(d.timestamp);
          out.stage = { ...stage, at: Number.isFinite(at) ? at : null };
        }
        const name = findRename(lines);
        if (name) out.suggestedTitle = name;
      }
      return out;
    }
  }
  return {};
}

const CLAUDE_META = ['stage', 'suggestedTitle', 'customTitle', 'agentName', 'aiTitle'];

// Your own rename beats everything, then the agent name, then the name the
// reply suggested, then Claude Code's summary; a subagent falls back to the
// first line of its task.
function claudeTitle(s) {
  s.title = s.customTitle || s.agentName || s.suggestedTitle || s.aiTitle || s.firstLine || null;
}

function applyClaude(s, d) {
  const ts = stamp(s, d.timestamp);
  if (d.cwd) s.cwd = d.cwd;

  switch (d.type) {
    case 'queue-operation':
      if (d.operation === 'enqueue') applyNotification(s, d.content);
      return;
    case 'attachment':
      if (d.attachment?.type === 'queued_command') applyNotification(s, d.attachment.prompt);
      return;
    case 'custom-title':
    case 'agent-name':
    case 'ai-title':
      Object.assign(s, extractClaudeMeta(d));
      claudeTitle(s);
      return;
    case 'system':
      if (d.subtype === 'stop_hook_summary') set(s, 'done', null);
      else if (d.subtype === 'api_error') {
        set(s, 'error', null);
        s.error = short(d.error?.formatted || d.error?.message || 'API error', 120);
      }
      return;
    case 'user': {
      const c = d.message?.content;
      // A subagent whose turn ended is woken by a meta line that wraps the
      // notice in a preamble; it still ends the task.
      if (d.isMeta) { if (typeof c === 'string') applyNotification(s, c); return; }
      if (Array.isArray(c) && c.some((x) => x.type === 'tool_result')) {
        for (const x of c) if (x.type === 'tool_result') { applyBackgroundResult(s, x, d.toolUseResult, ts); noteQwenJobs(s, x); noteT3Result(s, x); noteT3BashResult(s, x); }
        // Tool finished (or you answered its question); model reads the result.
        set(s, 'thinking');
        return;
      }
      const text = typeof c === 'string'
        ? c
        : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join('\n') : '';
      if (!text) return;
      if (text.startsWith('[Request interrupted')) { set(s, 'interrupted', null); return; }
      if (text.includes('<local-command-stdout>') || text.includes('<local-command-caveat>')) return;
      const cmd = text.match(/<command-name>([^<]+)<\/command-name>/);
      const isNotification = text.trimStart().startsWith('<task-notification>');
      if (isNotification) applyNotification(s, text);
      else {
        s.prompt = cmd ? cmd[1].trim() : clean(text);
        if (!s.firstLine && d.isSidechain) { s.firstLine = clean(text, 80); claudeTitle(s); }
        s.reply = null;
      }
      s.turnStartedAt = ts;
      set(s, 'thinking', null);
      return;
    }
    case 'assistant': {
      const m = d.message || {};
      // The newest assistant message id, kept with the time that id first
      // appeared: an AgentDeck waiting only yields once a message the hook
      // never saw has started replying.
      if (typeof m.id === 'string' && m.id) {
        const seen = (s.assistantFirstSeen ||= new Map());
        if (!seen.has(m.id)) {
          seen.set(m.id, Number.isFinite(ts) ? ts : null);
          // insertion order: the first key is the oldest
          while (seen.size > ASSISTANT_SEEN_MAX) seen.delete(seen.keys().next().value);
        }
        s.lastAssistantId = m.id;
        s.lastAssistantFirstAt = seen.get(m.id);
      }
      if (m.model && m.model !== '<synthetic>') s.model = m.model;
      const blocks = Array.isArray(m.content) ? m.content : [];
      for (const b of blocks) {
        if (b.type === 'thinking' || b.type === 'redacted_thinking') set(s, 'thinking');
        else if (b.type === 'text') {
          s.reply = clean(b.text) || s.reply;
          set(s, m.stop_reason === 'end_turn' || m.stop_reason === 'stop_sequence' ? 'done' : 'typing', null);
        } else if (b.type === 'tool_use') {
          noteBackgroundCall(s, b);
          noteQwenCall(s, b);
          if (T3_LAUNCH_MCP.has(b.name)) noteT3Launch(s, b.id);
          noteT3BashCall(s, b);
          noteMuseExec(s, b, ts);
          set(s, WAITING_TOOLS.has(b.name) ? 'waiting' : 'tool', describeClaudeTool(b.name, b.input));
        }
      }
      if (d.isApiErrorMessage) {
        set(s, 'error', null);
        s.error = s.reply;
      }
      // A stage spans many turns, so a new marker replaces the old one but
      // nothing clears it.
      const meta = extractClaudeMeta(d);
      if (meta.stage) s.stage = meta.stage;
      if (meta.suggestedTitle) { s.suggestedTitle = meta.suggestedTitle; claudeTitle(s); }
      return;
    }
  }
}

// ---------------------------------------------------------------------- Codex

function codexText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((x) => x.text || '').join('\n');
}

function describeCodexCall(name, raw) {
  let args = raw;
  if (typeof raw === 'string') {
    try { args = JSON.parse(raw); } catch { args = raw; }
  }
  if (name === 'request_user_input' || name === 'request_user_input_async') return 'Asking you a question';
  if (typeof args === 'object' && args) {
    const cmd = args.cmd || args.command;
    if (cmd) return `Shell: ${short(Array.isArray(cmd) ? cmd[cmd.length - 1] : cmd)}`;
    if (args.query) return `${name} “${short(args.query, 60)}”`;
  }
  if (typeof args === 'string') {
    // The `exec` tool wraps other tools in a JS snippet; pull out the command.
    const m = args.match(/(?:cmd|command)\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) return `Shell: ${short(m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"'))}`;
    const t = args.match(/tools\.([a-zA-Z_]+)\(/);
    if (t) return t[1];
  }
  return name;
}

function applyCodex(s, d) {
  const ts = stamp(s, d.timestamp);
  const p = d.payload || {};

  switch (d.type) {
    case 'session_meta':
      if (p.cwd) s.cwd = p.cwd;
      if (p.source && typeof p.source === 'object' && p.source.subagent) s.subagent = true;
      if (p.parent_thread_id) { s.parentId = p.parent_thread_id; s.subagent = true; }
      if (p.thread_source && p.thread_source !== 'user') s.subagent = true;
      return;
    case 'turn_context':
      if (p.model) s.model = p.model;
      if (p.cwd) s.cwd = p.cwd;
      // approvals settled by Codex's own reviewer, not by you
      if (typeof p.approvals_reviewer === 'string') s.autoReview = p.approvals_reviewer === 'auto_review';
      return;
    case 'event_msg':
      switch (p.type) {
        case 'task_started':
          s.turnStartedAt = ts;
          s.reply = null;
          set(s, 'thinking', null);
          return;
        case 'task_complete':
          if (p.last_agent_message) s.reply = clean(p.last_agent_message);
          set(s, 'done', null);
          return;
        case 'turn_aborted':
          set(s, 'interrupted', null);
          return;
        case 'error':
          set(s, 'error', null);
          s.error = short(p.message || 'Error', 120);
          return;
        case 'user_message':
          s.prompt = clean(p.message);
          set(s, 'thinking', null);
          return;
        case 'agent_message':
          s.reply = clean(p.message) || s.reply;
          set(s, 'typing', null);
          return;
        case 'exec_approval_request':
        case 'apply_patch_approval_request':
        case 'request_user_input':
          set(s, 'waiting', 'Needs your approval');
          return;
        case 'item_started':
        case 'item_completed': {
          const it = p.item || {};
          const started = p.type === 'item_started';
          switch (it.type) {
            case 'UserMessage': {
              const text = clean(codexText(it.content));
              if (text) s.prompt = text;
              return;
            }
            case 'AgentMessage':
              s.reply = clean(codexText(it.content)) || s.reply;
              set(s, 'typing', null);
              return;
            case 'Reasoning':
              set(s, 'thinking');
              return;
            case 'CommandExecution': {
              const c = Array.isArray(it.command) ? it.command[it.command.length - 1] : it.command;
              set(s, started ? 'tool' : 'thinking', `Shell: ${short(c)}`);
              return;
            }
            case 'McpToolCall':
              set(s, started ? 'tool' : 'thinking', `${it.server || 'mcp'} · ${it.tool || ''}`);
              return;
            case 'FileChange':
              set(s, started ? 'tool' : 'thinking', `Editing ${Object.keys(it.changes || {}).map((f) => path.basename(f)).join(', ')}`);
              return;
            case 'Extension':
              set(s, started ? 'tool' : 'thinking', `${it.kind || 'tool'} ${short(it.query, 50)}`);
              return;
          }
          return;
        }
      }
      return;
    case 'response_item':
      switch (p.type) {
        case 'reasoning':
          set(s, 'thinking');
          return;
        case 'function_call':
        case 'custom_tool_call':
        case 'local_shell_call':
        case 'web_search_call': {
          const name = p.name || p.type;
          const waiting = name.startsWith('request_user_input');
          // A T3 launch or delegation: its output names the child thread.
          if (p.type === 'function_call' && T3_LAUNCH_CODEX.has(name)
            && (!('namespace' in p) || (typeof p.namespace === 'string' && T3_CODEX_NAMESPACE_RE.test(p.namespace)))) noteT3Launch(s, p.call_id);
          set(s, waiting ? 'waiting' : 'tool', describeCodexCall(name, p.arguments ?? p.input ?? p.action));
          return;
        }
        case 'function_call_output':
        case 'custom_tool_call_output': {
          // Only outputs of recorded launch calls count; free text quoting a
          // thread id is ignored.
          if (p.type === 'function_call_output' && s.t3Calls && typeof p.call_id === 'string' && s.t3Calls.includes(p.call_id)) {
            const out = typeof p.output === 'string' ? p.output : '';
            // a delegation names its parent thread too: the child id wins
            const m = out.match(T3_CHILD_RE) || out.match(T3_THREAD_RE);
            if (m) pushT3Thread(s, m[1]);
          }
          set(s, 'thinking');
          return;
        }
        case 'message':
          if (p.role === 'assistant') {
            s.reply = clean(codexText(p.content)) || s.reply;
            set(s, 'typing', null);
          }
          return;
      }
      return;
  }
}

// --------------------------------------------------------------- Gemini CLI
//
// ~/.gemini/tmp/<project>/chats/session-*.jsonl, append-only: a metadata
// line, then message records. A message is re-appended in full whenever it
// changes (tool calls finishing etc.), so the last line for an id wins.
// Older versions wrote a single .json file instead; see applyGeminiDocument.

const GEMINI_PENDING = new Set(['validating', 'scheduled', 'executing']);

function geminiText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(geminiText).join('');
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function describeGeminiTool(tc) {
  const a = tc.args || {};
  const name = tc.name || tc.displayName || 'tool';
  const file = a.absolute_path || a.file_path || a.path;
  switch (name) {
    case 'run_shell_command':
      return `Shell: ${short(a.description || a.command)}`;
    case 'read_file':
    case 'write_file':
    case 'replace':
    case 'edit':
      return `${tc.displayName || name} ${file ? path.basename(String(file)) : ''}`.trim();
    case 'glob':
    case 'search_file_content':
    case 'grep':
      return `${tc.displayName || name} ${short(a.pattern, 60)}`;
    case 'google_web_search':
      return `WebSearch “${short(a.query, 60)}”`;
    case 'web_fetch':
      return `WebFetch ${short(a.url || a.prompt, 60)}`;
    default:
      return tc.displayName || name;
  }
}

function applyGemini(s, d) {
  if (!d || typeof d !== 'object') return;
  // metadata line / $set updates
  const meta = d.$set || (d.sessionId && !d.type ? d : null);
  if (meta) {
    if (meta.sessionId) s.sessionId = meta.sessionId;
    if (meta.kind === 'subagent') s.subagent = true;
    if (Array.isArray(meta.directories) && meta.directories[0] && !s.cwd) s.cwd = meta.directories[0];
    if (meta.summary) s.title = clean(meta.summary, 80);
    if (meta.startTime) stamp(s, meta.startTime);
    if (Array.isArray(meta.messages)) for (const m of meta.messages) applyGemini(s, m);
    return;
  }
  if (d.$patch || d.$rewindTo || !d.type) return;

  stamp(s, d.timestamp);
  switch (d.type) {
    case 'user': {
      const text = clean(geminiText(d.displayContent ?? d.content));
      if (!text) return;
      if (text.startsWith('/')) { s.prompt = text.split(' ')[0]; } else s.prompt = text;
      s.reply = null;
      s.turnStartedAt = d.timestamp ? Date.parse(d.timestamp) : s.turnStartedAt;
      set(s, 'thinking', null);
      return;
    }
    case 'gemini': {
      if (d.model) s.model = d.model;
      const calls = Array.isArray(d.toolCalls) ? d.toolCalls : [];
      const waiting = calls.find((c) => c.status === 'awaiting_approval');
      const pending = calls.filter((c) => GEMINI_PENDING.has(c.status));
      const text = clean(geminiText(d.content));
      if (waiting) set(s, 'waiting', describeGeminiTool(waiting));
      else if (pending.length) set(s, 'tool', describeGeminiTool(pending[pending.length - 1]));
      else if (calls.length && !text) set(s, 'thinking', null); // tools done, model continues
      else if (text) { s.reply = text; set(s, 'typing', null); }
      else set(s, 'thinking');
      return;
    }
    case 'error':
      set(s, 'error', null);
      s.error = short(geminiText(d.content) || 'Error', 120);
      return;
    case 'info':
    case 'warning': {
      const t = geminiText(d.content).toLowerCase();
      if (t.includes('cancel') || t.includes('interrupt')) set(s, 'interrupted', null);
      return;
    }
  }
}

// Legacy whole-file .json sessions.
function applyGeminiDocument(s, doc) {
  applyGemini(s, { $set: doc });
}

// --------------------------------------------------------------- Qwen Code
//
// ~/.qwen/projects/<project>/chats/<sessionId>.jsonl, one record per line.
// A tool call arrives as a functionCall part and its result as a
// functionResponse part; a call stays pending until its response lands, so
// the last pending call names what the agent is doing.

// Calls that wait for you rather than run.
const QWEN_WAITING_TOOLS = new Set(['ask_user_question', 'exit_plan_mode']);

// Pending calls decide the status: any that waits for you wins, otherwise the
// last one started names what is running.
function qwenStatus(s) {
  const calls = [...s.qwenPending.values()];
  if (!calls.length) { set(s, 'thinking'); return; }
  const ask = calls.find((c) => c.ask);
  if (ask) set(s, 'waiting', ask.desc);
  else set(s, 'tool', calls[calls.length - 1].desc);
}

// System records that speak for the session: the turn's end (turn_result)
// and its title (custom_title). They are never stamped — they settle a turn,
// they are not new activity — and every other subtype is ignored.
function applyQwenSystem(s, d) {
  const p = d.systemPayload || {};
  if (d.subtype === 'custom_title') {
    if (typeof p.customTitle === 'string' && p.customTitle.trim()) {
      const source = p.titleSource === 'manual' ? 'manual' : 'auto';
      // an auto title never replaces a name you gave; a newer manual one does
      if (source === 'auto' && s.qwenTitle && s.qwenTitle.source === 'manual') return;
      s.qwenTitle = { text: p.customTitle, source };
    }
    return;
  }
  if (d.subtype !== 'turn_result') return;
  const pid = typeof d.promptId === 'string' ? d.promptId : (typeof p.promptId === 'string' ? p.promptId : null);
  // Only the current turn's result ends it: a cancel landing after the next
  // prompt belongs to a turn that is long over.
  if (!pid || pid !== s.qwenPromptId) return;
  if (s.qwenPending) s.qwenPending.clear();
  const st = p.state;
  if (st === 'cancelled') set(s, 'interrupted', null);
  else if (st === 'failed' || st === 'error') set(s, 'error', null);
  else set(s, 'done', null);
}

function applyQwen(s, d) {
  if (!d || typeof d !== 'object' || !d.type) return;
  if (d.type === 'system') { applyQwenSystem(s, d); return; }

  stamp(s, d.timestamp);
  if (d.sessionId) s.sessionId = d.sessionId;
  if (d.cwd && !s.cwdLocked) s.cwd = d.cwd;
  const model = d.model || d.executionContext?.modelId;
  if (model) s.model = model;

  const parts = Array.isArray(d.message?.parts) ? d.message.parts : [];
  if (!s.qwenPending) s.qwenPending = new Map();

  switch (d.type) {
    case 'user': {
      const text = clean(parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('\n'));
      if (!text) return;
      // The promptId a later turn_result has to match to end this turn; a
      // prompt without one has no result that can end it.
      s.qwenPromptId = typeof d.promptId === 'string' ? d.promptId : null;
      if (text.startsWith('/')) s.prompt = text.split(' ')[0];
      else s.prompt = text;
      s.reply = null;
      s.turnStartedAt = d.timestamp ? Date.parse(d.timestamp) : s.turnStartedAt;
      s.qwenPending.clear();
      set(s, 'thinking', null);
      return;
    }
    case 'assistant': {
      for (const p of parts) {
        const fc = p.functionCall;
        if (!fc || !fc.id) continue;
        const ask = QWEN_WAITING_TOOLS.has(fc.name);
        s.qwenPending.set(fc.id, { ask, desc: ask ? 'Asking you a question' : describeGeminiTool({ name: fc.name, args: fc.args || {} }) });
        // The t3 MCP arrives wrapped in the generic tool_call: the inner
        // name is what identifies the launch tool.
        if (fc.name === 'tool_call' && fc.args && T3_LAUNCH_MCP.has(fc.args.name)) noteT3Launch(s, fc.id);
      }
      const text = clean(parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('\n'));
      if (text) s.reply = text;
      if (s.qwenPending.size) qwenStatus(s);
      else if (text) set(s, 'typing', null);
      else set(s, 'thinking');
      return;
    }
    case 'tool_result': {
      for (const p of parts) {
        const id = p.functionResponse?.id;
        if (id) s.qwenPending.delete(id);
        // The result of a recorded launch call names the launched thread.
        const fr = p.functionResponse;
        if (fr && s.t3Calls && typeof fr.id === 'string' && s.t3Calls.includes(fr.id)) {
          const out = fr.response && typeof fr.response.output === 'string' ? fr.response.output : '';
          const m = out.match(T3_THREAD_RE);
          if (m) pushT3Thread(s, m[1]);
        }
      }
      if (d.toolCallResult?.callId) s.qwenPending.delete(d.toolCallResult.callId);
      qwenStatus(s);
      return;
    }
  }
}

// ---------------------------------------------------------------------- Muse
//
// ~/.local/share/muse/sessions/YYYY/MM/DD/<session id>/session.jsonl: an
// event log. Each line has recorded_at (microseconds) and a payload whose
// `kind` names the record and whose `event` or `record` holds it. One turn is
// one run: started, model steps and tool batches, then terminal.

// Calls that wait for you rather than run.
const MUSE_WAITING_TOOLS = new Set(['request_user_input']);
const MUSE_TASK_ENDS = new Set(['completed', 'failed', 'cancelled']);
// T3 Code puts a note about the sender in front of a prompt it relays.
const T3_PROMPT_NOTE_RE = /^\s*\[T3 Code:[^\]]*\]\s*/;

function describeMuseTool(name, raw) {
  let a = raw;
  if (typeof raw === 'string') { try { a = JSON.parse(raw); } catch { a = null; } }
  if (!a || typeof a !== 'object') a = {};
  const tool = String(name || 'tool').replace(/^muse\./, '');
  if (tool.startsWith('mcp__')) {
    const [, server, ...rest] = tool.split('__');
    return `${server} · ${rest.join('__')}`;
  }
  const file = a.path ? ` ${path.basename(String(a.path))}` : '';
  switch (tool) {
    case 'bash':
    case 'shell':
      return `Shell: ${short(a.description || a.command)}`;
    case 'read_file': return `Read${file}`;
    case 'write_file': return `Write${file}`;
    case 'edit_file': return `Edit${file}`;
    case 'search': return `Search ${short(a.pattern || a.query, 60)}`.trim();
    case 'tool_search': return `ToolSearch ${short(a.query, 60)}`.trim();
    case 'web_search': return `WebSearch “${short(a.query, 60)}”`;
    case 'web_fetch': return `WebFetch ${short(a.url, 60)}`.trim();
    case 'read_skill': return `Skill ${short(a.name, 60)}`.trim();
    case 'write_todos': return 'Updating todo list';
    case 'subagent_spawn': return `Subagent: ${short(a.task_name || a.objective, 60)}`;
    case 'subagent_wait': return 'Waiting for a subagent';
    default: return tool;
  }
}

// What is open decides the status: something that waits for you wins, then
// the last call started. An approval the LLM judge is reviewing is not
// yours to answer, so it leaves the call showing as running.
function museStatus(s) {
  const calls = [...s.museCalls.values()];
  const held = [...s.museApprovals.values()].find((a) => !a.auto);
  const ask = held || calls.find((c) => c.ask);
  if (ask) set(s, 'waiting', ask.desc);
  else if (calls.length) set(s, 'tool', calls[calls.length - 1].desc);
  else set(s, 'thinking', null);
}

function clearMuseTurn(s) {
  s.museCalls = new Map();
  s.museApprovals = new Map();
}

function musePrompt(text) {
  return clean(String(text).replace(/<runtime_info>[\s\S]*?<\/runtime_info>/g, ' ').replace(T3_PROMPT_NOTE_RE, ''));
}

function applyMuseRun(s, runId, e, ts) {
  if (e.kind === 'started') {
    s.museRunId = runId || null;
    s.museRunOver = false;
    clearMuseTurn(s);
    if (typeof e.prompt === 'string') {
      // a turn Muse starts itself, woken by a background command, has none
      s.prompt = musePrompt(e.prompt) || s.prompt;
      if (!s.museFirstPrompt) s.museFirstPrompt = promptKey(e.prompt);
      // a subagent's prompt is a form: its Objective is what it was sent to do
      const objective = s.subagent && !s.task ? e.prompt.match(/^Objective:[ \t]*(\S.*)$/m) : null;
      if (objective) s.task = clean(objective[1], 200);
    }
    s.reply = null;
    s.turnStartedAt = ts;
    set(s, 'thinking', null);
    return;
  }
  if (!s.museRunId) s.museRunId = runId || null;
  switch (e.kind) {
    case 'user_prompt_display':
      // the prompt as the client shows it, without injected context
      if (typeof e.prompt === 'string') s.prompt = musePrompt(e.prompt) || s.prompt;
      return;
    case 'reasoning_summary_delta':
    case 'reasoning_summary_committed':
    case 'reasoning_committed':
      if (!s.museCalls.size) set(s, 'thinking', null);
      return;
    case 'assistant_message_committed': {
      const text = clean(e.text);
      if (!text) return;
      s.reply = text;
      if (!s.museCalls.size) set(s, 'typing', null);
      return;
    }
    case 'assistant_tool_calls_committed':
      for (const c of Array.isArray(e.tool_calls) ? e.tool_calls : []) {
        if (!c || typeof c.call_id !== 'string') continue;
        const ask = MUSE_WAITING_TOOLS.has(c.name);
        s.museCalls.set(c.call_id, { ask, desc: ask ? 'Asking you a question' : describeMuseTool(c.name, c.args) });
        if (typeof c.name === 'string' && T3_LAUNCH_MUSE_RE.test(c.name)) noteT3Launch(s, c.call_id);
      }
      museStatus(s);
      return;
    case 'tool_result_batch_committed':
      // answers every call of the step, also one refused before it ran
      for (const r of Array.isArray(e.results) ? e.results : []) {
        if (!r || !s.t3Calls || !s.t3Calls.includes(r.tool_call_id)) continue;
        const m = typeof r.text === 'string' ? r.text.match(T3_THREAD_RE) : null;
        if (m) pushT3Thread(s, m[1]);
      }
      clearMuseTurn(s);
      set(s, 'thinking', null);
      return;
    case 'terminal':
      clearMuseTurn(s);
      s.museRunOver = true;
      if (e.terminal === 'completed') set(s, 'done', null);
      else if (e.terminal === 'cancelled') set(s, 'interrupted', null);
      else {
        set(s, 'error', null);
        s.error = short(e.reason || e.terminal || 'Error', 120);
      }
      return;
  }
}

function applyMuse(s, d) {
  const p = d && d.payload;
  if (!p || typeof p !== 'object') return;
  const ts = Number.isFinite(d.recorded_at) ? Math.floor(d.recorded_at / 1000) : null;
  if (!s.museCalls) clearMuseTurn(s);
  if (d.payload_type === 'session.name.changed') {
    // Muse names every session itself (two random words); only a name you
    // gave is a title
    if (p.source !== 'automatic') s.museTitle = typeof p.new_name === 'string' && p.new_name.trim() ? p.new_name.trim() : null;
    return;
  }
  const e = p.event || p.record || {};
  // A command Muse moved to the background: its call returns with the task
  // still pending, and the task ends later, often after the turn that started
  // it. So this comes before the check on the run below.
  if (p.kind === 'tool_batch_effect' && e.kind === 'terminal' && e.outcome?.task_completion?.kind === 'pending') trackBackground(s, e.task_id, ts);
  if (p.kind === 'task' && MUSE_TASK_ENDS.has(e.kind)) endBackground(s, e.task_id);
  // A record of another run — the previous turn's end, or an approval of its,
  // landing late — says nothing about this turn, nor does one that lands
  // after its own run ended.
  if (e.kind !== 'started' || p.kind !== 'run') {
    if (p.run_id && s.museRunId && (p.run_id !== s.museRunId || s.museRunOver)) return;
  }
  switch (p.kind) {
    case 'metadata':
      if (typeof e.workspace_root === 'string') s.cwd = e.workspace_root;
      if (typeof e.model_id === 'string') s.model = e.model_id;
      if (ts && !s.startedAt) s.startedAt = ts;
      return;
    case 'run_model':
      if (typeof e.model_id === 'string') s.model = e.model_id;
      return;
    case 'run':
      if (ts) stamp(s, new Date(ts).toISOString());
      applyMuseRun(s, p.run_id, e, ts);
      return;
    case 'tool_batch_effect':
      if (ts) stamp(s, new Date(ts).toISOString());
      if (e.kind === 'terminal' && s.museCalls.delete(e.call_id)) museStatus(s);
      return;
    case 'approval': {
      if (ts) stamp(s, new Date(ts).toISOString());
      const id = e.pending_action_id;
      if (typeof id !== 'string') return;
      // the request says who looks at it first: you, or the LLM judge
      if (e.kind === 'requested') s.museApprovals.set(id, { auto: /^automated/.test(e.presentation_phase || ''), desc: describeMuseTool(e.tool_name, e.raw_args) });
      else if (e.kind === 'decision_applied') s.museApprovals.delete(id);
      else if (s.museApprovals.has(id)) {
        if (e.kind === 'automated_review_started') s.museApprovals.get(id).auto = true;
        // the judge passed on it: now it is yours
        else if (e.kind === 'automated_review_not_applied') s.museApprovals.get(id).auto = false;
      }
      museStatus(s);
      return;
    }
  }
}

module.exports = {
  QWEN_JOB_TOOLS,
  applyMuse, clearMuseTurn,
  newSession, applyClaude, applyCodex, applyGemini, applyGeminiDocument, applyQwen, clean, pendingBackground, BG_MAX_MS,
  extractClaudeMeta, noteOldResults, noteOldCalls, claudeTitle, graphemeCap, CLAUDE_META,
};
