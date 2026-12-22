'use strict';

// Finds recent session logs on disk and keeps reading them as they grow.
// Polling (not fs.watch) because it behaves the same on macOS, Linux and
// Windows, and a 1s stat loop over a few hundred files is cheap.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { newSession, applyClaude, applyCodex, applyGemini, applyGeminiDocument, applyQwen, applyMuse, clearMuseTurn, QWEN_JOB_TOOLS, extractClaudeMeta, noteOldResults, noteOldCalls, claudeTitle, graphemeCap, CLAUDE_META } = require('./parsers');
const { T3Store } = require('./t3');

const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 768 * 1024;
// The middle a big Claude log skips on open is read backwards later, for the
// stage, the names and the sessions it launched, in slices so a burst of huge
// logs can't stall a tick.
const BACKFILL = { chunk: 1024 * 1024, perFile: 64 * 1024 * 1024, perTick: 16 * 1024 * 1024 };
// A line longer than this is a tool result, never a reply or a name.
const BACKFILL_MAX_LINE = 8 * 1024 * 1024;
const META_MAX_BYTES = 64 * 1024;
const TASK_MAX = 200;
const QWEN_TITLE_MAX = 200;
const T3_TITLE_MAX = 200;

// What a Claude subagent was sent to do: the `description` its parent gave
// the Agent call, which Claude Code keeps in agent-<id>.meta.json next to the
// log. Anything but a non-blank string is no description.
function taskOf(meta) {
  const d = meta && typeof meta === 'object' ? meta.description : null;
  if (typeof d !== 'string' || !d.trim()) return null;
  return graphemeCap(d.trim(), TASK_MAX);
}

const home = os.homedir();
const CLAUDE_DIR = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects');
const CODEX_HOME = process.env.CODEX_HOME || path.join(home, '.codex');
const CODEX_DIR = path.join(CODEX_HOME, 'sessions');
const CODEX_INDEX = path.join(CODEX_HOME, 'session_index.jsonl');
// Codex Desktop imports other agents' sessions (Claude conversations) into
// its own session files; the board hides them.
const CODEX_IMPORTS = path.join(CODEX_HOME, 'external_agent_session_imports.json');
// a list this big is not the import index Codex writes; never read it whole
const CODEX_IMPORTS_MAX_BYTES = 8 * 1024 * 1024;
// Gemini CLI: ~/.gemini (or $GEMINI_CLI_HOME/.gemini); sandboxed runs on
// macOS keep their state under ~/.cache/.gemini instead.
const GEMINI_HOMES = [
  path.join(process.env.GEMINI_CLI_HOME || home, '.gemini'),
  path.join(home, '.cache', '.gemini'),
];
const GEMINI_DIR = path.join(GEMINI_HOMES[0], 'tmp');
// Qwen Code: ~/.qwen/projects/<project>/chats/*.jsonl. Jobs dispatched by
// the local-llm-delegate plugin run in their own worktree under
// <state>/jobs/<jobId>/home/.qwen/projects; the job's request.json names the
// real repo.
const QWEN_DIR = path.join(process.env.QWEN_HOME || path.join(home, '.qwen'), 'projects');
const LLM_STATE_DIR = process.env.LOCAL_LLM_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'local-llm-delegate');
const QWEN_JOBS_DIR = path.join(LLM_STATE_DIR, 'jobs');
// Muse: <data>/muse/sessions/YYYY/MM/DD/<session id>/session.jsonl, a
// subagent's in <parent>/subagent/<session id>/.
const MUSE_DIR = path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'muse', 'sessions');
// How long after Claude ran a Bash command a `muse exec` in it can still
// start (a script may run several, one after the other).
const MUSE_EXEC_WINDOW_MS = 60 * 60_000;
// How often the day folders before the window are searched for a Muse session
// that was taken up again.
const MUSE_OLD_SCAN_MS = 60_000;
// The records of a big Muse log's skipped middle that are read all the same:
// a turn easily outgrows the tail, and these say where it started and what is
// still open. What is left out — reasoning, output, inbox — is the bulk.
const MUSE_MIDDLE = ['"kind":"metadata"', '"kind":"run_model"', '"kind":"started"', '"kind":"user_prompt_display"', '"session.name.changed"', '"kind":"assistant_tool_calls_committed"',
  '"kind":"tool_result_batch_committed"', '"kind":"tool_batch_effect"', '"kind":"approval"', '"kind":"assistant_message_committed"', '"kind":"terminal"',
  '"kind":"completed"', '"kind":"failed"', '"kind":"cancelled"'];
const MIDDLE_CHUNK = 4 * 1024 * 1024;
// A job's terminal status in its state.json, as the status its session ends
// in. A cut-off or failed job is reported to the Claude session that started
// it, so it never lands in "needs you"; a failure keeps its message.
const JOB_FINAL = { ok: 'done', incomplete: 'interrupted', cancelled: 'interrupted', error: 'interrupted' };
const JOB_LIVE = new Set(['thinking', 'tool', 'typing', 'waiting']);
const JOB_STATE_MAX_BYTES = 4 * 1024 * 1024;
// Looking a job's parent up in whole Claude logs: how often, and how much.
const QWEN_PARENT_RETRY_MS = 30_000;
const QWEN_PARENT_MAX_FILE = 64 * 1024 * 1024;

// The Claude session whose delegate_local (or, failing that, local_job_wait /
// local_job_result) call got this job id back, searched in whole logs: in a
// long session that call sits in the middle the head/tail read skips.
// files: [{ id, file }] of Claude logs written since the job started.
function findQwenParent(jobId, files) {
  let polled = null;
  const needle = Buffer.from(jobId);
  for (const { id, file } of files) {
    const st = statSafe(file);
    if (!st || st.size > QWEN_PARENT_MAX_FILE) continue;
    let buf;
    try { buf = fs.readFileSync(file); } catch { continue; }
    const lineAt = (i) => {
      const a = buf.lastIndexOf(0x0a, i) + 1;
      let b = buf.indexOf(0x0a, i);
      if (b === -1) b = buf.length;
      try { return JSON.parse(buf.subarray(a, b).toString('utf8')); } catch { return null; }
    };
    for (let i = buf.indexOf(needle); i !== -1; i = buf.indexOf(needle, i + needle.length)) {
      const d = lineAt(i);
      const content = d && d.type === 'user' && Array.isArray(d.message?.content) ? d.message.content : [];
      for (const x of content) {
        if (x.type !== 'tool_result' || typeof x.tool_use_id !== 'string') continue;
        const text = typeof x.content === 'string' ? x.content
          : Array.isArray(x.content) ? x.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : '';
        const m = text.match(/"job_id"\s*:\s*"(j_\d{8}_[0-9a-f]{8})"/);
        if (!m || m[1] !== jobId) continue;
        // the call that produced this result decides whether it counts
        const at = buf.indexOf(Buffer.from(`"id":"${x.tool_use_id}"`));
        const u = at === -1 ? null : lineAt(at);
        const use = u && Array.isArray(u.message?.content) ? u.message.content.find((b) => b.type === 'tool_use' && b.id === x.tool_use_id) : null;
        const kind = use && typeof use.name === 'string' ? use.name.match(QWEN_JOB_TOOLS) : null;
        if (!kind) continue;
        if (kind[1] === 'delegate_local') return id;
        if (!polled) polled = id;
      }
    }
  }
  return polled;
}

// A Qwen CLI session writes chats/<id>.runtime.json when its process starts.
// A pid that is gone — or reused by a newer process — means the session
// ended without a turn_result (crash, killed terminal…). One batched ps per
// tick answers it; the result is cached per pid for PS_TTL_MS.
const PS_TTL_MS = 5000;
// The runtime file is written by the process itself, so its own start is at
// or just before started_at; a pid reused later starts clearly after it.
const START_SLOP_MS = 2000;
// a finished qwen session with no process or T3 thread to show it running
// leaves the office after this much quiet
const QWEN_UNTRACKED_LEAVE_MS = 30 * 60_000;
const QWEN_ENDED = new Set(['done', 'idle', 'interrupted']);
// comm= prints the executable path on macOS: match its basename only
const QWEN_COMM_RE = /^(node|qwen.*)$/i;
// The Muse binary carries its version: muse-bin-1.5.1-R11278.1
const MUSE_COMM_RE = /^muse/i;
// macOS pid_max; a larger pid makes ps fail the whole batch ("process id too
// large"), so such a pid is never queried and counts as gone
const PID_MAX = 99999;
const LSTART_MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const LSTART_TIME_RE = /^(\d{1,2}):(\d{2}):(\d{2})$/;

// `ps -o lstart=` prints "Wed Dec 17 10:23:45 2026" in local time.
function parseLstart(fields) {
  const mon = LSTART_MONTHS[fields[1]];
  const time = LSTART_TIME_RE.exec(fields[3]);
  const year = Number(fields[4]);
  if (mon === undefined || !time || !Number.isFinite(year)) return NaN;
  return new Date(year, mon, Number(fields[2]), Number(time[1]), Number(time[2]), Number(time[3])).getTime();
}

// Returns the ps output as text, or null when the query could not run. ps
// exits 1 when some or all pids are gone and still prints the rows it found
// (nothing at all when every pid is gone), so exit status 1 is an answer;
// a spawn error, a timeout or a signal is none. The C locale keeps lstart in
// the English form parseLstart reads. Injectable through the Watcher so tests
// never run a real ps.
function defaultPsQuery(pids, run = execFileSync) {
  const valid = pids.filter((p) => p <= PID_MAX);
  if (!valid.length) return '';
  try {
    return run('ps', ['-o', 'pid=,lstart=,comm=', '-p', valid.join(',')], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      timeout: 2000,
      maxBuffer: 1 << 20,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (err && err.status === 1 && !err.code && !err.signal) return typeof err.stdout === 'string' ? err.stdout : '';
    return null;
  }
}

// One batched lookup: pid -> { startAt, comm } parsed from the ps output, or
// null when the query could not run (this tick then decides nothing).
function runPsQuery(psQuery, pids) {
  const out = new Map();
  if (!pids.length) return out;
  let text;
  try { text = psQuery(pids); } catch { return null; }
  if (text == null) return null;
  for (const line of String(text).split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 6) continue;
    const pid = Number(f[0]);
    if (!Number.isInteger(pid)) continue;
    out.set(pid, { startAt: parseLstart(f.slice(1, 6)), comm: path.basename(f.slice(6).join(' ')) });
  }
  return out;
}

function ls(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function statSafe(f) {
  try { return fs.statSync(f); } catch { return null; }
}

function pathMissing(err) {
  return err.code === 'ENOENT' || err.code === 'ENOTDIR';
}

// Which version of a Muse session's lock is on disk ('none' when there is no
// file); a null stamp when it could not be read, which says nothing.
function lockStamp(file) {
  try {
    const st = fs.statSync(file);
    return { st, stamp: `${st.ino}:${st.mtimeMs}:${st.size}` };
  } catch (err) {
    return { st: null, stamp: pathMissing(err) ? 'none' : null };
  }
}

function fileMissing(file) {
  try { fs.statSync(file); } catch (err) { return pathMissing(err); }
  return false;
}

function readBytes(file, start, end) {
  const len = Math.max(0, end - start);
  if (!len) return Buffer.alloc(0);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return n < len ? buf.subarray(0, n) : buf;
  } finally {
    fs.closeSync(fd);
  }
}

function readRange(file, start, end) {
  return readBytes(file, start, end).toString('utf8');
}

// Cheap byte tests before JSON.parse: only lines that can carry a name or a
// stage marker are decoded.
const META_TYPES = ['"type":"custom-title"', '"type":"agent-name"', '"type":"ai-title"'];
const MARKER = /\/rename|\[\d{1,2}\/\d{1,2}\]/;
function metaCandidate(line, wantText) {
  if (META_TYPES.some((k) => line.includes(k))) return line.toString('utf8');
  if (!wantText || !line.includes('"type":"assistant"') || !line.includes('"type":"text"')) return null;
  const str = line.toString('utf8');
  return MARKER.test(str) ? str : null;
}

// The same for the lines that launch a Muse or a T3 thread, or answer one.
const isLaunchResult = (line) => line.includes('"type":"tool_result"') && (line.includes('threadId') || line.includes('mcp:'));
const isLaunchCall = (line) => line.includes('"type":"tool_use"')
  && (line.includes('t3_thread_launch') || (line.includes('"Bash"') && (line.includes('muse') || line.includes('t3'))));

function claudeFiles() {
  const out = [];
  for (const proj of ls(CLAUDE_DIR)) {
    if (!proj.isDirectory()) continue;
    const pdir = path.join(CLAUDE_DIR, proj.name);
    for (const e of ls(pdir)) {
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        out.push({ agent: 'claude', file: path.join(pdir, e.name), id: e.name.slice(0, -6) });
      } else if (e.isDirectory()) {
        const sub = path.join(pdir, e.name, 'subagents');
        for (const s of ls(sub)) {
          if (s.isFile() && s.name.endsWith('.jsonl')) {
            out.push({ agent: 'claude', file: path.join(sub, s.name), id: s.name.slice(0, -6), parentId: e.name });
          }
        }
      }
    }
  }
  return out;
}

function geminiFiles() {
  // <root>/tmp/<project>/chats/session-*.jsonl (+ legacy .json), and
  // subagents in <root>/tmp/<project>/chats/<parentSessionId>/<id>.jsonl
  const out = [];
  for (const root of GEMINI_HOMES) {
    const tmp = path.join(root, 'tmp');
    for (const proj of ls(tmp)) {
      if (!proj.isDirectory()) continue;
      const chats = path.join(tmp, proj.name, 'chats');
      for (const e of ls(chats)) {
        if (e.isFile() && /^session-.*\.jsonl?$/.test(e.name)) {
          out.push({ agent: 'gemini', file: path.join(chats, e.name), id: e.name.replace(/\.jsonl?$/, ''), project: proj.name, root });
        } else if (e.isDirectory()) {
          for (const f of ls(path.join(chats, e.name))) {
            if (f.isFile() && /\.jsonl$/.test(f.name)) {
              out.push({ agent: 'gemini', file: path.join(chats, e.name, f.name), id: f.name.slice(0, -6), project: proj.name, root, parentId: e.name });
            }
          }
        }
      }
    }
  }
  return out;
}

function qwenChats(projectsDir, extra) {
  const out = [];
  for (const proj of ls(projectsDir)) {
    if (!proj.isDirectory()) continue;
    const chats = path.join(projectsDir, proj.name, 'chats');
    for (const e of ls(chats)) {
      if (e.isFile() && e.name.endsWith('.jsonl') && !e.name.endsWith('.ledger.jsonl')) {
        out.push({ agent: 'qwen', file: path.join(chats, e.name), id: e.name.slice(0, -6), ...extra });
      }
    }
  }
  return out;
}

function qwenFiles(sinceMs) {
  const out = qwenChats(QWEN_DIR, {});
  const cutoff = new Date(sinceMs - 86400000);
  const minDay = `${cutoff.getFullYear()}${String(cutoff.getMonth() + 1).padStart(2, '0')}${String(cutoff.getDate()).padStart(2, '0')}`;
  for (const job of ls(QWEN_JOBS_DIR)) {
    // job ids carry their start date (local time): skip days before the window
    if (!job.isDirectory() || !/^j_\d{8}_[0-9a-f]{8}$/.test(job.name) || job.name.slice(2, 10) < minDay) continue;
    out.push(...qwenChats(path.join(QWEN_JOBS_DIR, job.name, 'home', '.qwen', 'projects'), { jobId: job.name, jobDir: path.join(QWEN_JOBS_DIR, job.name) }));
  }
  return out;
}

// The day folders (<root>/YYYY/MM/DD) inside the window.
function dayDirs(root, sinceMs) {
  const out = [];
  const cutoff = new Date(sinceMs - 86400000);
  const key = (y, m, d) => `${y}-${m}-${d}`;
  const minKey = key(cutoff.getFullYear(), String(cutoff.getMonth() + 1).padStart(2, '0'), String(cutoff.getDate()).padStart(2, '0'));
  for (const y of ls(root)) {
    if (!y.isDirectory()) continue;
    for (const m of ls(path.join(root, y.name))) {
      if (!m.isDirectory()) continue;
      for (const d of ls(path.join(root, y.name, m.name))) {
        if (d.isDirectory() && key(y.name, m.name, d.name) >= minKey) out.push(path.join(root, y.name, m.name, d.name));
      }
    }
  }
  return out;
}

function codexFiles(sinceMs) {
  // sessions/YYYY/MM/DD/rollout-*.jsonl — only walk days inside the window.
  const out = [];
  for (const dir of dayDirs(CODEX_DIR, sinceMs)) {
    for (const f of ls(dir)) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const id = (f.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/) || [])[1] || f.name;
      out.push({ agent: 'codex', file: path.join(dir, f.name), id });
    }
  }
  return out;
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// The session folders in dir (only those logged to since sinceMs, when
// given), and the subagents each keeps in its own <session>/subagent folder
// (they can have subagents too).
function museSessions(dir, parentId, out, sinceMs = null) {
  for (const e of ls(dir)) {
    if (!e.isDirectory() || !UUID_RE.test(e.name)) continue;
    const c = { agent: 'muse', file: path.join(dir, e.name, 'session.jsonl'), id: e.name };
    if (parentId) c.parentId = parentId;
    if (sinceMs === null || (statSafe(c.file) || { mtimeMs: -1 }).mtimeMs >= sinceMs) out.push(c);
    museSessions(path.join(dir, e.name, 'subagent'), e.name, out, sinceMs);
  }
  return out;
}

function museFiles(sinceMs) {
  const out = [];
  for (const dir of dayDirs(MUSE_DIR, sinceMs)) museSessions(dir, null, out);
  return out;
}

// A session keeps the day folder it started in, so one taken up again days
// later (an old T3 thread, `muse resume`) sits in a folder before the window.
function museOldFiles(sinceMs) {
  const recent = new Set(dayDirs(MUSE_DIR, sinceMs));
  const out = [];
  for (const dir of dayDirs(MUSE_DIR, 0)) if (!recent.has(dir)) museSessions(dir, null, out, sinceMs);
  return out;
}

// The whole lines of file between start and end that hold one of the needles.
function linesWith(file, start, end, needles) {
  const out = [];
  let carry = null;
  for (let pos = start; pos < end; pos += MIDDLE_CHUNK) {
    const buf = readBytes(file, pos, Math.min(end, pos + MIDDLE_CHUNK));
    const data = carry ? Buffer.concat([carry, buf]) : buf;
    const last = pos + MIDDLE_CHUNK >= end ? data.length : data.lastIndexOf(0x0a) + 1;
    const found = new Set();
    for (const needle of needles) {
      for (let i = data.indexOf(needle); i !== -1 && i < last;) {
        const from = data.lastIndexOf(0x0a, i) + 1;
        const nl = data.indexOf(0x0a, i);
        found.add(from);
        if (nl === -1) break;
        i = data.indexOf(needle, nl);
      }
    }
    for (const from of [...found].sort((a, b) => a - b)) {
      const nl = data.indexOf(0x0a, from);
      out.push(data.subarray(from, nl === -1 ? data.length : nl).toString('utf8'));
    }
    carry = Buffer.from(data.subarray(last));
  }
  return out;
}

// Makes parent the parent of child unless child already has one, they are
// the same session, or parent descends from child (a cycle). Returns true
// when the link was made.
function linkParent(child, parent, byId) {
  if (!child || !parent || child.parentId || child.id === parent.id) return false;
  // walk parent's ancestry to its end, however long; an existing loop above
  // parent (seen twice) ends the walk too
  const seen = new Set();
  for (let p = parent; p && !seen.has(p.id); p = p.parentId ? byId.get(p.parentId) : null) {
    if (p.parentId === child.id) return false;
    seen.add(p.id);
  }
  child.parentId = parent.id;
  child.subagent = true;
  child.spawnedBy = parent.agent;
  return true;
}

class Watcher extends EventEmitter {
  constructor({ hours = 24, interval = 1000, backfill = {}, psQuery = defaultPsQuery, t3 = null } = {}) {
    super();
    this.psQuery = psQuery;
    this.t3 = t3 || new T3Store();
    this.backfillLimits = { ...BACKFILL, ...backfill };
    this.backfills = new Map(); // file -> job reading a big log's skipped middle
    this.windowMs = hours * 3600 * 1000;
    this.interval = interval;
    this.trackers = new Map(); // file -> { session, offset, partial, apply }
    this.failed = new Map();   // file -> retry-after time, for logs we couldn't read
    this.codexNames = new Map();
    this.geminiProjects = new Map(); // tmp dir name -> project path
    this.qwenLinks = new Map(); // job id -> { parent, checkedAt, done }
    this.codexImports = new Set(); // imported_thread_id values to hide
    this.geminiRegistryMtime = 0;
    this.codexIndexMtime = 0;
    this.codexImportsStamp = null;
    this.lastScan = 0;
    this.museOld = { at: 0, list: [] };
    this.candidates = [];
    // Files last seen older than the window: most of the history. They are
    // re-checked on the 5s directory scan only, not stat'ed every second.
    this.cold = new Set();
    // Sessions another source (AgentDeck) knows are still running: tracked
    // whatever their age, so a session idle for days still shows up.
    this.pinned = new Set();     // "agent:id"
    this.pinnedExtra = new Map(); // "codex:id" -> candidate outside the day window
    this.codexPaths = new Map();  // pinned codex id -> rollout path, from full walks
    this.codexMiss = new Map();   // codex id -> { until, delay } before the next walk for it
    this.lastWalk = 0;
  }

  setPinned(list) {
    this.pinned = new Set((list || []).map((p) => `${p.agent}:${p.id}`));
    for (const k of [...this.pinnedExtra.keys()]) if (!this.pinned.has(k)) this.pinnedExtra.delete(k);
    for (const m of [this.codexPaths, this.codexMiss]) {
      for (const id of [...m.keys()]) if (!this.pinned.has(`codex:${id}`)) m.delete(id);
    }
  }

  // Codex rollouts live in date folders and only recent days are walked; a
  // pinned one from an older day needs one walk of the whole tree. The walk
  // is synchronous, so: at most one a minute, and an id that isn't there
  // backs off 1, 2, 4… 16 minutes, then is given up on until it is pinned
  // again (its rollout may never exist).
  findPinnedCodex(now) {
    const inWindow = new Set(this.candidates.filter((c) => c.agent === 'codex').map((c) => c.id));
    const missing = [];
    for (const k of this.pinned) {
      if (!k.startsWith('codex:')) continue;
      const id = k.slice(6);
      if (inWindow.has(id)) { this.pinnedExtra.delete(k); continue; }
      if (this.pinnedExtra.has(k)) continue;
      const known = this.codexPaths.get(id);
      if (known && statSafe(known)) { this.pinnedExtra.set(k, { agent: 'codex', file: known, id }); continue; }
      const miss = this.codexMiss.get(id);
      if (miss && miss.until > now) continue;
      missing.push(id);
    }
    if (!missing.length || now - this.lastWalk < 60000) return;
    this.lastWalk = now;
    const want = new Set(missing);
    for (const c of codexFiles(0)) if (want.has(c.id)) this.codexPaths.set(c.id, c.file);
    for (const id of missing) {
      const file = this.codexPaths.get(id);
      if (file) { this.pinnedExtra.set(`codex:${id}`, { agent: 'codex', file, id }); this.codexMiss.delete(id); continue; }
      const delay = ((this.codexMiss.get(id) || {}).delay || 30000) * 2;
      this.codexMiss.set(id, { until: delay > 16 * 60000 ? Infinity : now + delay, delay });
    }
  }

  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), this.interval);
    return this;
  }

  stop() { clearInterval(this.timer); }

  loadCodexIndex() {
    const st = statSafe(CODEX_INDEX);
    if (!st || st.mtimeMs === this.codexIndexMtime) return false;
    this.codexIndexMtime = st.mtimeMs;
    const start = Math.max(0, st.size - 2 * 1024 * 1024);
    for (const line of readRange(CODEX_INDEX, start, st.size).split('\n')) {
      try {
        const d = JSON.parse(line);
        if (d.id && d.thread_name) this.codexNames.set(d.id, d.thread_name);
      } catch {}
    }
    return true;
  }

  // The import list Codex Desktop keeps for the sessions it imported from
  // other agents. Re-read only when the file changes; a half-written, broken
  // or oversized file keeps the previous list instead of revealing
  // everything, and is tried again on the next tick.
  loadCodexImports() {
    const st = statSafe(CODEX_IMPORTS);
    if (!st || !st.isFile() || st.size > CODEX_IMPORTS_MAX_BYTES) return false;
    const stamp = `${st.ino}:${st.mtimeMs}:${st.size}`;
    if (stamp === this.codexImportsStamp) return false;
    let ids;
    try {
      const j = JSON.parse(readRange(CODEX_IMPORTS, 0, st.size));
      const records = Array.isArray(j?.records) ? j.records : [];
      ids = new Set(records
        .map((r) => (r && typeof r.imported_thread_id === 'string' ? r.imported_thread_id : null))
        .filter(Boolean));
    } catch { return false; }
    this.codexImportsStamp = stamp;
    this.codexImports = ids;
    return true;
  }

  // ~/.gemini/projects.json maps project paths to the short slugs used as
  // tmp dir names; older versions used sha256(path) instead.
  loadGeminiProjects() {
    let mt = 0;
    const files = GEMINI_HOMES.map((r) => path.join(r, 'projects.json'));
    for (const f of files) mt += (statSafe(f) || {}).mtimeMs || 0;
    if (mt === this.geminiRegistryMtime) return false;
    this.geminiRegistryMtime = mt;
    for (const f of files) {
      try {
        const reg = JSON.parse(fs.readFileSync(f, 'utf8'));
        for (const [dir, slug] of Object.entries(reg.projects || {})) {
          this.geminiProjects.set(slug, dir);
          this.geminiProjects.set(crypto.createHash('sha256').update(dir).digest('hex'), dir);
        }
      } catch {}
    }
    return true;
  }

  tick() {
    const now = Date.now();
    const since = now - this.windowMs;
    let changed = this.loadCodexIndex();
    if (this.loadGeminiProjects()) changed = true;
    if (this.loadCodexImports()) changed = true;
    // before the track loop: a Qwen title read may consult the T3 db
    if (this.t3.read(now)) changed = true;

    // Directory walk every 5s; stat known files every tick.
    let scanned = false;
    if (now - this.lastScan > 5000) {
      this.lastScan = now;
      if (now - this.museOld.at >= MUSE_OLD_SCAN_MS) this.museOld = { at: now, list: museOldFiles(since) };
      const files = [...claudeFiles(), ...codexFiles(since), ...geminiFiles(), ...museFiles(since), ...this.museOld.list, ...qwenFiles(since)];
      this.candidates = files;
      this.cold.clear();
      scanned = true;
    }
    if (this.pinned.size) this.findPinnedCodex(now);

    for (const c of [...this.candidates, ...this.pinnedExtra.values()]) {
      // A log we can't read (permissions, deleted mid-read…) is skipped and
      // retried a minute later; it must never take the server down.
      if ((this.failed.get(c.file) || 0) > now) continue;
      const pinned = this.pinned.has(`${c.agent}:${c.id}`);
      if (!scanned && !pinned && this.cold.has(c.file)) continue;
      try {
        if (this.track(c, pinned ? -Infinity : since)) changed = true;
      } catch (err) {
        if ((c.agent === 'qwen' || c.agent === 'muse') && pathMissing(err)) {
          if (this.trackers.delete(c.file)) changed = true;
        } else {
          this.failed.set(c.file, now + 60000);
          this.trackers.delete(c.file);
        }
      }
    }

    for (const [file, t] of this.trackers) {
      // Deleted Qwen and Muse logs disappear from candidates at the next scan.
      if (scanned && (t.session.agent === 'qwen' || t.session.agent === 'muse') && fileMissing(file)) {
        this.trackers.delete(file);
        changed = true;
        continue;
      }
      if (this.pinned.has(`${t.session.agent}:${t.session.id}`)) continue;
      // Same test as track() uses to open: a file whose last event is old
      // but that was written recently (Claude appends untimestamped metadata
      // to idle transcripts) would otherwise be evicted and re-read whole on
      // every tick.
      if (Math.max(t.session.lastEventAt || 0, t.session.mtime || 0) < since) { this.trackers.delete(file); changed = true; }
    }

    if (this.backfills.size && this.runBackfills()) changed = true;
    if (this.loadQwenRuntime(now)) changed = true;
    if (this.loadMuseLocks(now)) changed = true;

    if (changed) this.emit('change');
  }

  // Returns true when this file's session changed.
  track(c, since) {
    const st = statSafe(c.file);
    if (!st) return false;
    const t = this.trackers.get(c.file);
    if (!t) {
      if (st.mtimeMs < since) { this.cold.add(c.file); return false; }
      this.open(c, st);
      return true;
    }
    let changed = this.loadTask(t);
    if (this.loadTitle(t)) changed = true;
    if (t.whole && st.mtimeMs !== t.mtime) {
      // legacy single-document session: re-read it whole
      this.trackers.delete(c.file);
      this.open(c, st);
      return true;
    } else if (st.size > t.offset) {
      this.feed(t, readRange(c.file, t.offset, st.size), false);
      t.offset = st.size;
      changed = true;
    } else if (st.size < t.offset) {
      // File was rewritten; start over.
      this.trackers.delete(c.file);
    }
    t.session.mtime = st.mtimeMs;
    if (this.loadJobState(t)) changed = true;
    return changed;
  }

  // The job's request names the real repo (the log only knows the worktree)
  // and, in its first line, the task. Retried each tick until it parses, so
  // one written after the log, or caught half-written, still lands.
  loadJobRequest(t) {
    if (t.job.request === null) return false;
    const st = statSafe(t.job.request);
    if (!st || st.size > META_MAX_BYTES) return false;
    let req;
    try { req = JSON.parse(readRange(t.job.request, 0, st.size)); } catch { return false; }
    t.job.request = null;
    const s = t.session;
    if (req && typeof req.repo === 'string') { s.cwd = req.repo; s.cwdLocked = true; }
    if (req && typeof req.instruction === 'string' && req.instruction.trim()) s.task = graphemeCap(req.instruction.trim().split('\n')[0], TASK_MAX);
    return true;
  }

  // A delegate job cut off by its budget, a cancel or a crash never logs the
  // result of its last call; the job's state.json says it is over. Returns
  // true when the session's status changed.
  loadJobState(t) {
    if (!t.job) return false;
    let changed = this.loadJobRequest(t);
    const st = statSafe(t.job.file);
    if (st && st.mtimeMs !== t.job.mtime && st.size <= JOB_STATE_MAX_BYTES) {
      // the mtime is kept only after a good parse, so a half-read file is retried
      try {
        const j = JSON.parse(readRange(t.job.file, 0, st.size));
        t.job.mtime = st.mtimeMs;
        t.job.final = JOB_FINAL[j.status] || null;
        t.job.error = j.status === 'error' && j.error && typeof j.error.message === 'string' ? j.error.message : null;
      } catch {}
    }
    const s = t.session;
    if (!t.job.final || !JOB_LIVE.has(s.status)) return changed;
    // a clean finish keeps its last reply on screen as a finished turn
    s.status = t.job.final;
    s.activity = null;
    if (s.qwenPending) s.qwenPending.clear();
    s.error = t.job.error ? graphemeCap(t.job.error, 120) : null;
    return true;
  }

  open(c, st) {
    const session = newSession(c.agent, c.id, c.file);
    if (c.parentId) { session.parentId = c.parentId; session.subagent = true; }
    session.mtime = st.mtimeMs;
    if (c.agent === 'gemini') session.geminiProject = c.project;
    const apply = { claude: applyClaude, codex: applyCodex, gemini: applyGemini, qwen: applyQwen, muse: applyMuse }[c.agent];
    if (c.jobId) {
      // A dispatched job runs in its own worktree; the request names the real
      // repo and the first line of the instruction is its task. Read before
      // the feed so the log's worktree cwd never replaces it.
      session.jobId = c.jobId;
      session.subagent = true;
      session.title = c.jobId;
    }
    const t = { session, offset: st.size, partial: '', apply, mtime: st.mtimeMs };
    if (c.jobId) {
      t.job = { file: path.join(c.jobDir, 'state.json'), mtime: null, final: null, error: null, request: path.join(c.jobDir, 'request.json') };
      this.loadJobRequest(t);
    }
    if (c.agent === 'claude' && c.parentId && c.file.endsWith('.jsonl')) {
      session.task = null;
      t.meta = { file: c.file.slice(0, -6) + '.meta.json', mtime: null };
      this.loadTask(t);
    }
    if (c.agent === 'qwen') {
      t.title = { file: c.file.slice(0, -6) + '.title.json', stamp: null, side: null };
    }
    if (c.agent === 'gemini' && c.file.endsWith('.json')) {
      t.whole = true;
      try { applyGeminiDocument(session, JSON.parse(readRange(c.file, 0, st.size))); } catch {}
      this.trackers.set(c.file, t);
      return t;
    }
    if (st.size <= HEAD_BYTES + TAIL_BYTES) {
      this.feed(t, readRange(c.file, 0, st.size), false);
    } else {
      // Big log: head for metadata (cwd, title, model), tail for current state.
      const head = readBytes(c.file, 0, HEAD_BYTES);
      this.feed(t, head.toString('utf8'), true);
      t.partial = '';
      // The head is for metadata only: a task started there may have ended
      // in the skipped middle, so only the tail decides what is pending.
      // Calls are kept, so a result that lands in the tail still matches.
      delete session.bg;
      // Same for Qwen: a call made in the head was answered in the middle.
      if (session.qwenPending) session.qwenPending.clear();
      // Stage and names from the head are the oldest values in the file, so
      // the middle may replace them. A field stops counting as the head's
      // the moment any later line (tail or live) sets it, whatever its value.
      if (c.agent === 'claude' && !c.parentId) t.fromHead = new Set(CLAUDE_META.filter((k) => session[k] != null));
      const tail = readBytes(c.file, st.size - TAIL_BYTES, st.size);
      // The range skipped runs from the line the head cut off to the end of
      // the one the tail dropped, so both edge lines are read whole.
      const nl = tail.indexOf(0x0a);
      const start = head.lastIndexOf(0x0a) + 1;
      const end = nl === -1 ? st.size - TAIL_BYTES : st.size - TAIL_BYTES + nl + 1;
      if (c.agent === 'muse') {
        for (const line of linesWith(c.file, start, end, MUSE_MIDDLE)) {
          try { applyMuse(session, JSON.parse(line)); } catch {}
        }
      }
      // what launch results printed, until the middle has been read: their
      // calls may be in there
      if (c.agent === 'claude' && !c.parentId) t.launchResults = new Map();
      this.feed(t, tail.toString('utf8'), false, true);
      // The stage marker and the names may sit only in the skipped middle.
      this.backfills.delete(c.file);
      if (c.agent === 'claude' && !c.parentId) {
        if (end > start) this.backfills.set(c.file, { t, start, end, pos: end, carry: null, read: 0 });
        else { delete t.fromHead; delete t.launchResults; }
      }
    }
    this.loadJobState(t);
    // after the feed: the log's custom_title may already have set the title
    if (t.title) this.loadTitle(t);
    this.trackers.set(c.file, t);
    return t;
  }

  // This check is the only source that marks a qwen session not alive; when
  // its evidence goes away (the runtime file rewritten — a `qwen --resume` —
  // or deleted) the mark is lifted, whatever else decided alive. Returns true
  // when something changed.
  liftRuntimeDeath(s) {
    if (!s.qwenRuntimeDead) return false;
    s.qwenRuntimeDead = false;
    if (s.alive === false) delete s.alive;
    return true;
  }

  // Qwen CLI sessions: chats/<id>.runtime.json names the pid that started
  // them. The pid being gone — or a different process now wearing it (its
  // start later than started_at, or a command that is not node/qwen) — means
  // the session ended without logging a turn result; the seat frees up.
  // Re-evaluated only when the runtime file changes, or once the 5 s ps
  // cache ran out; once dead, dead until the runtime file changes or the log
  // moves past the verdict (then the old pid decides nothing more until the
  // file changes). A tick whose ps query could not run, or a row
  // whose start time cannot be read, decides nothing and retries. Returns
  // true when some session changed.
  loadQwenRuntime(now) {
    let changed = false;
    const batch = [];
    for (const [file, t] of this.trackers) {
      const s = t.session;
      if (s.agent !== 'qwen') continue;
      const rtFile = file.slice(0, -6) + '.runtime.json';
      const st = statSafe(rtFile);
      if (!st) {
        if (this.liftRuntimeDeath(s)) changed = true;
        t.rt = null;
        continue;
      }
      const stamp = `${st.ino}:${st.mtimeMs}:${st.size}`;
      if (t.rt && t.rt.stamp === stamp) {
        // the log moving on after the verdict means the session is back,
        // run by a process that did not rewrite the runtime file: its pid
        // is no longer evidence either way until the file changes
        if (t.rt.dead && (s.lastEventAt || 0) > t.rt.deadAt) {
          t.rt.dead = false;
          t.rt.stale = true;
          if (this.liftRuntimeDeath(s)) changed = true;
        }
        if (t.rt.dead || t.rt.stale || now - t.rt.checkedAt < PS_TTL_MS) continue;
      } else {
        // a half-written runtime file is retried on the next tick
        let rt;
        try { rt = JSON.parse(readRange(rtFile, 0, Math.min(st.size, META_MAX_BYTES))); } catch { continue; }
        if (!rt || !Number.isInteger(rt.pid) || rt.pid <= 0) continue;
        t.rt = { stamp, pid: rt.pid, startedAt: typeof rt.started_at === 'number' ? rt.started_at * 1000 : null, dead: false, deadAt: 0, stale: false, checkedAt: 0 };
        // new evidence: a verdict on the old runtime file no longer applies
        if (this.liftRuntimeDeath(s)) changed = true;
      }
      batch.push(t);
    }
    if (!batch.length) return changed;
    const found = runPsQuery(this.psQuery, batch.map((t) => t.rt.pid));
    if (found === null) {
      // ps could not run this tick: no verdicts, the cache brings a retry
      for (const t of batch) t.rt.checkedAt = now;
      return changed;
    }
    for (const t of batch) {
      t.rt.checkedAt = now;
      const got = found.get(t.rt.pid);
      // a start time ps printed but we cannot read decides nothing
      if (got && !Number.isFinite(got.startAt)) continue;
      const same = got && t.rt.startedAt !== null
        && got.startAt <= t.rt.startedAt + START_SLOP_MS && QWEN_COMM_RE.test(got.comm);
      const s = t.session;
      if (same) {
        if (this.liftRuntimeDeath(s)) changed = true; // alive: the clock still applies
        continue;
      }
      t.rt.dead = true;
      t.rt.deadAt = s.lastEventAt || 0;
      // leaving the office is a change even for a session already done
      if (s.alive !== false) changed = true;
      s.alive = false;
      s.qwenRuntimeDead = true;
      if (JOB_LIVE.has(s.status)) {
        s.status = 'interrupted';
        s.activity = null;
        if (s.qwenPending) s.qwenPending.clear();
        changed = true;
      }
    }
    return changed;
  }

  // Muse sessions: .session.lock beside the log says who runs the session.
  // The process that holds it writes its pid there and empties the file on a
  // clean exit; one that was killed leaves its pid behind. So a held lock
  // with a living Muse behind it is a session that is present — whatever the
  // clock says, since its log is written as things happen — and anything
  // else is a session that is over, until someone takes the lock again
  // (`muse resume`, or the next turn in T3). Checked when the lock changes
  // and every 5 s while held. A ps that could not run decides nothing.
  // Returns true when some session changed.
  loadMuseLocks(now) {
    let changed = false;
    const batch = [];
    for (const [file, t] of this.trackers) {
      if (t.session.agent !== 'muse') continue;
      const lock = path.join(path.dirname(file), '.session.lock');
      const { stamp, st } = lockStamp(lock);
      if (!stamp) continue; // unreadable right now: neither held nor released
      if (!t.lock || t.lock.stamp !== stamp) {
        let pid = null;
        if (st && st.size) {
          let text;
          try { text = readRange(lock, 0, Math.min(st.size, META_MAX_BYTES)); } catch { continue; }
          const m = text.match(/^pid=(\d+)\r?\n/m);
          // caught half-written: read again on the next tick
          if (!m) continue;
          pid = Number(m[1]);
        }
        t.lock = { file: lock, stamp, pid, takenAt: st ? st.mtimeMs : 0, held: pid !== null, checkedAt: 0 };
        // someone took the session up again; the ps below confirms it
        if (t.lock.held && t.session.alive === false) { delete t.session.alive; changed = true; }
      }
      if (!t.lock.held) { if (this.museOver(t, file)) changed = true; continue; }
      if (now - t.lock.checkedAt >= PS_TTL_MS) batch.push([file, t]);
    }
    if (!batch.length) return changed;
    const found = runPsQuery(this.psQuery, batch.map(([, t]) => t.lock.pid));
    for (const [file, t] of batch) {
      t.lock.checkedAt = now;
      // a lock that changed while ps ran is looked at on the next tick
      if (found === null || lockStamp(t.lock.file).stamp !== t.lock.stamp) continue;
      const got = found.get(t.lock.pid);
      if (got && !Number.isFinite(got.startAt)) continue;
      // the lock is written by the process itself, so a process that started
      // after it is another one wearing the pid
      if (got && got.startAt <= t.lock.takenAt + START_SLOP_MS && MUSE_COMM_RE.test(got.comm)) {
        if (t.session.alive !== true) { t.session.alive = true; changed = true; }
      } else {
        t.lock.held = false;
        if (this.museOver(t, file)) changed = true;
      }
    }
    return changed;
  }

  // Nobody runs this session any more. A turn still open was cut off — but
  // only once the log is read to its end: a clean exit writes the turn's end
  // first, and this tick may have read the log before that.
  museOver(t, file) {
    const s = t.session;
    let changed = s.alive !== false;
    s.alive = false;
    if (JOB_LIVE.has(s.status) && (statSafe(file) || { size: t.offset }).size <= t.offset) {
      clearMuseTurn(s);
      s.status = 'interrupted';
      s.activity = null;
      changed = true;
    }
    return changed;
  }

  // The meta file can appear after the log, or be half-written when first
  // read: until it gives a description, stat it each tick and re-read it only
  // when it changes. Returns true when the task changed.
  loadTask(t) {
    if (!t.meta) return false;
    const st = statSafe(t.meta.file);
    if (!st || st.mtimeMs === t.meta.mtime) return false;
    t.meta.mtime = st.mtimeMs;
    let task = null;
    try { task = taskOf(JSON.parse(readRange(t.meta.file, 0, Math.min(st.size, META_MAX_BYTES)))); } catch {}
    if (task) t.meta = null;
    if (task === t.session.task) return false;
    t.session.task = task;
    return true;
  }

  // Observes sidecar updates independently of transcript writes. The sidecar
  // holds the current manual or auto name; custom_title records in the log
  // cover a missing or not-yet-written sidecar. Priority: a manual title,
  // then the T3 thread's name (when T3 manages the session), then an auto
  // one; within a source the sidecar (the current state) wins over the log.
  // Prompt text stays out: the dashboard has its own field for it.
  loadTitle(t) {
    if (!t.title) return false;
    let st;
    try { st = fs.lstatSync(t.title.file); } catch (err) {
      if (!pathMissing(err)) return false;
    }
    // Qwen replaces the sidecar atomically. Its new inode can share the mtime.
    const stamp = st ? `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}` : null;
    if (stamp !== t.title.stamp) {
      // A sidecar that is gone counts as none. One that is not a plain file,
      // too big, unreadable or not (yet) JSON keeps the last name read from
      // it; either way the log's and T3's names still take part below, and
      // this version of the file is not read again.
      if (!st) t.title.side = null;
      else if (st.isFile()) {
        try {
          const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
          const fd = fs.openSync(t.title.file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
          try {
            const sidecar = fs.fstatSync(fd);
            if (sidecar.isFile() && sidecar.size <= META_MAX_BYTES) {
              const buf = Buffer.alloc(sidecar.size);
              const n = fs.readSync(fd, buf, 0, buf.length, 0);
              const data = JSON.parse(buf.toString('utf8', 0, n));
              const name = typeof data?.displayName === 'string' ? data.displayName.trim() : '';
              const src = data?.source === 'manual' || data?.source === 'auto' ? data.source : null;
              t.title.side = name && src ? { source: src, name } : null;
            }
          } finally {
            fs.closeSync(fd);
          }
        } catch {}
      }
      t.title.stamp = stamp;
    }
    const side = t.title.side;
    const qt = t.session.qwenTitle;
    const manual = (side && side.source === 'manual') ? side.name
      : (qt && qt.source === 'manual' ? qt.text : null);
    const t3t = manual ? null : this.t3TitleFor(t.session);
    const auto = (manual || t3t) ? null : ((side && side.source === 'auto') ? side.name
      : (qt && qt.source === 'auto' ? qt.text : null));
    const best = manual || t3t || auto;
    const title = best ? best.slice(0, QWEN_TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '') : (t.session.jobId || null);
    if (title === t.session.title) return false;
    t.session.title = title;
    return true;
  }

  // The T3 thread's name for a session, or null: only sessions T3 manages (a
  // provider row names their native id) get a T3 title. Callers check the
  // agent's own explicit rename first — that always beats the T3 name.
  t3TitleFor(s) {
    const info = this.t3.byNative.get(s.id);
    if (!info || typeof info.title !== 'string') return null;
    const t = info.title.trim();
    return t ? t.slice(0, T3_TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '') : null;
  }

  // What the T3 state db says about a session (s is a copy made by
  // sessions(), never a tracked session): its provider thread going
  // idle after the last logged event ends the turn (the log does not record
  // it), and a delegate child's parent thread names the parent session that
  // gives parentId / subagent / spawnedBy. An existing parentId is never
  // overwritten. Titles are applied by the callers (loadTitle for Qwen, the
  // sessions() loop for Claude and Codex) because each agent's own renames
  // take part in the priority differently.
  applyT3(s, byId) {
    const info = this.t3.byNative.get(s.id);
    if (!info) return;
    // idle only says this turn is over — the session itself is not dead
    const at = info.updatedAt ? Date.parse(info.updatedAt) : NaN;
    // an imported thread's row was written when it was imported, which says
    // nothing about the session's turn
    const imported = typeof info.threadId === 'string' && info.threadId.startsWith('import:');
    // Muse logs the end of every turn itself, and its lock tells when it dies
    if (s.agent !== 'muse' && !imported && info.status === 'idle' && Number.isFinite(at) && at >= (s.lastEventAt || 0)
      && (s.status === 'thinking' || s.status === 'tool' || s.status === 'typing')) {
      s.status = 'done';
      s.activity = null;
    }
    if (!s.parentId && info.parentThreadId) {
      const parentNative = this.t3.byThread.get(info.parentThreadId);
      if (parentNative) linkParent(s, byId.get(parentNative), byId);
    }
  }

  // Reads the skipped middles backwards, newest line first, filling only
  // fields that are empty or were set by the head alone, so a newer value is
  // never replaced by an older one, and adding the launches found there to
  // the ones the head and tail hold. Never touches status or background
  // tasks: the tail alone decides those. Returns true when a session changed.
  runBackfills() {
    const { chunk, perFile, perTick } = this.backfillLimits;
    let budget = perTick;
    let changed = false;
    // names first: the logs that have theirs are read on with what is left
    const jobs = [...this.backfills];
    for (const [namesOnly, [file, job]] of [true, false].flatMap((n) => jobs.map((j) => [n, j]))) {
      if (budget <= 0) break;
      if (!this.backfills.has(file)) continue;
      const s = job.t.session;
      // empty, or still only set by the head
      const want = () => CLAUDE_META.filter((k) => s[k] == null || job.t.fromHead.has(k));
      const more = () => !namesOnly || want().length > 0;
      let stop = this.trackers.get(file) !== job.t;
      try {
        // Positions were fixed at open; a file shorter than that was rewritten.
        if (!stop && (statSafe(file) || { size: -1 }).size < job.end) stop = true;
        while (!stop && more() && budget > 0 && job.pos > job.start && job.read < perFile) {
          const from = Math.max(job.start, job.pos - Math.min(chunk, budget, perFile - job.read));
          const buf = readBytes(file, from, job.pos);
          if (buf.length < job.pos - from) { stop = true; break; }
          budget -= buf.length;
          job.read += buf.length;
          job.pos = from;
          const data = job.carry ? Buffer.concat([buf, job.carry]) : buf;
          // Bytes before the first newline belong to a line that began in an
          // earlier chunk; keep them until that chunk is read.
          const cut = from === job.start ? 0 : data.indexOf(0x0a) + 1;
          job.carry = cut > 0 ? Buffer.from(data.subarray(0, cut - 1)) : from === job.start ? null : Buffer.from(data);
          if (job.carry && job.carry.length > BACKFILL_MAX_LINE) job.carry = null;
          if (from !== job.start && cut === 0) continue;
          if (this.backfillLines(s, data.subarray(cut), want, job.t)) changed = true;
        }
      } catch {
        stop = true;
      }
      if (stop || job.pos <= job.start || job.read >= perFile) { this.backfills.delete(file); delete job.t.fromHead; delete job.t.launchResults; }
    }
    return changed;
  }

  backfillLines(s, data, want, { fromHead, launchResults }) {
    let changed = false;
    let named = false;
    let end = data.length;
    while (end > 0) {
      const nl = data.lastIndexOf(0x0a, end - 1);
      const line = data.subarray(nl + 1, end);
      end = nl === -1 ? 0 : nl;
      if (!line.length) continue;
      const need = want();
      const metaLine = need.length ? metaCandidate(line, need.includes('stage') || need.includes('suggestedTitle')) : null;
      const result = isLaunchResult(line);
      const call = isLaunchCall(line);
      if (!metaLine && !result && !call) continue;
      let d;
      try { d = JSON.parse(metaLine || line.toString('utf8')); } catch { continue; }
      if (result && noteOldResults(s, d, launchResults)) changed = true;
      if (call && noteOldCalls(s, d, launchResults)) changed = true;
      if (!metaLine) continue;
      const meta = extractClaudeMeta(d);
      for (const k of need) {
        // newest first: the first middle value found for a field is final
        if (meta[k] != null) { s[k] = meta[k]; fromHead.delete(k); named = true; }
      }
    }
    if (named) claudeTitle(s);
    return changed || named;
  }

  feed(t, chunk, dropLastPartial, dropFirst = false) {
    const lines = (t.partial + chunk).split('\n');
    t.partial = lines.pop();
    if (dropFirst) lines.shift();
    if (dropLastPartial) t.partial = '';
    for (const line of lines) {
      if (!line) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      try { t.apply(t.session, d); } catch {}
      if (t.launchResults) noteOldResults(t.session, d, t.launchResults);
      // while a backfill may still replace head values: a line that sets a
      // field makes it newer than anything the middle holds
      if (t.fromHead && t.fromHead.size) for (const k of Object.keys(extractClaudeMeta(d))) t.fromHead.delete(k);
    }
  }

  sessions() {
    const out = [];
    // A dispatched qwen session belongs to the Claude session whose tool
    // result queued its job; one pass maps job ids to their parent.
    const qwenParents = new Map();
    for (const t of this.trackers.values()) {
      const s = t.session;
      if (s.agent === 'claude' && Array.isArray(s.qwenJobs)) for (const id of s.qwenJobs) if (!qwenParents.has(id)) qwenParents.set(id, s.id);
    }
    // a session that only polled a job is its parent only when none dispatched it
    for (const t of this.trackers.values()) {
      const s = t.session;
      if (s.agent === 'claude' && Array.isArray(s.qwenPolled)) for (const id of s.qwenPolled) if (!qwenParents.has(id)) qwenParents.set(id, s.id);
    }
    // Everything the logs decide is written on the tracked sessions; what T3
    // adds (launcher and delegate parents, its titles, an idle turn's end) is
    // derived again on every call and goes on copies only, so it disappears
    // with the T3 data that gave it.
    const copies = [];
    // qwen sessions whose runtime file names a process not known dead (a
    // file not read yet counts too: no verdict before the first look)
    const runningQwen = new Set();
    for (const [file, t] of this.trackers) {
      const s = t.session;
      if (s.agent === 'qwen' && !s.jobId) {
        const rt = t.rt === undefined ? statSafe(file.slice(0, -6) + '.runtime.json') : t.rt;
        if (rt && !rt.dead && !rt.stale) runningQwen.add(s.id);
      }
      // Codex Desktop imports of other agents' sessions stay off the board,
      // and so can never be anyone's parent either
      if (s.agent === 'codex' && this.codexImports.has(s.id)) continue;
      if (s.agent === 'gemini' && !s.cwd && this.geminiProjects.has(s.geminiProject)) {
        s.cwd = this.geminiProjects.get(s.geminiProject);
      }
      if (s.agent === 'gemini' && !s.cwd) s.cwd = s.geminiProject;
      // Gemini re-appends whole messages with their original timestamps, so
      // the file's own write time is the best "last activity" signal.
      if (s.agent === 'gemini') s.lastEventAt = Math.max(s.lastEventAt || 0, s.mtime || 0);
      // The index only holds /rename names, so the latest one always wins.
      if (s.agent === 'codex') {
        const name = this.codexNames.get(s.id);
        if (name) s.title = name;
      }
      if (s.agent === 'qwen' && s.jobId && !s.parentId) {
        const parent = qwenParents.get(s.jobId) || this.searchQwenParent(t, s);
        if (parent) { s.parentId = parent; s.spawnedBy = 'claude'; }
      }
      const c = { ...s };
      if (c.agent === 'muse') c.title = c.museTitle || this.t3TitleFor(c);
      // Without a rename of its own (Codex: /rename; Claude: custom-title —
      // not an agent name, suggested or AI title, or first line) the T3
      // thread's name stands in. Qwen's is resolved in loadTitle.
      if ((c.agent === 'codex' && !this.codexNames.get(c.id)) || (c.agent === 'claude' && !c.customTitle)) {
        const t3t = this.t3TitleFor(c);
        if (t3t) c.title = t3t;
      }
      copies.push(c);
    }
    const byId = new Map(copies.map((c) => [c.id, c]));
    // A session that opened T3 threads (the t3 MCP, or the CLI in Bash) is
    // the parent of every session it launched: the launched session's own
    // log knows nothing of its launcher. An existing parent wins.
    for (const s of copies) {
      if (!Array.isArray(s.t3Threads) || !s.t3Threads.length) continue;
      for (const tid of s.t3Threads) {
        const nativeId = this.t3.byThread.get(tid);
        if (nativeId) linkParent(byId.get(nativeId), s, byId);
      }
    }
    this.linkMuseExecs(copies, byId);
    const now = Date.now();
    for (const c of copies) {
      this.applyT3(c, byId);
      if (c.agent === 'qwen' && !c.jobId && c.alive !== false && !runningQwen.has(c.id)
        && this.qwenWithoutProcess(c, now)) c.alive = false;
      out.push(c);
    }
    return out;
  }

  // A `muse exec` that Claude ran in Bash belongs to that Claude session. The
  // command names the session (--session-id, maybe one that exists already)
  // or carries the whole prompt, and ran within the hour before it started;
  // each call starts one session. Not linked: a prompt read from a file or
  // stdin, one that several Claude sessions could have sent, and a session T3
  // manages (T3 knows its parent).
  linkMuseExecs(copies, byId) {
    const byKey = new Map(); // "id:…" or "prompt:…" -> calls
    const add = (key, x) => { const l = byKey.get(key); if (l) l.push(x); else byKey.set(key, [x]); };
    for (const s of copies) {
      if (s.agent !== 'claude' || !Array.isArray(s.museExecs)) continue;
      for (const x of s.museExecs) {
        add(x.id ? `id:${x.id}` : `prompt:${x.prompt}`, { s, at: x.at, workspace: x.workspace, used: false });
      }
    }
    if (!byKey.size) return;
    // macOS keeps /tmp and /var under /private
    const dir = (p) => String(p || '').replace(/^\/private(?=\/)/, '').replace(/\/+$/, '');
    const latest = (key, c, starts) => {
      const could = (byKey.get(key) || []).filter((x) => !x.used
        && starts.some((at) => at && at >= x.at && at - x.at <= MUSE_EXEC_WINDOW_MS)
        && (!x.workspace || !c.cwd || dir(x.workspace) === dir(c.cwd)));
      if (could.some((x) => x.s !== could[0].s)) return null;
      return could.reduce((best, x) => (best && best.at >= x.at ? best : x), null);
    };
    const free = copies.filter((c) => c.agent === 'muse' && !c.parentId && c.startedAt && !this.t3.byNative.has(c.id));
    for (const c of free.sort((a, b) => a.startedAt - b.startedAt)) {
      const x = latest(`id:${c.id.toLowerCase()}`, c, [c.startedAt, c.turnStartedAt])
        || (c.museFirstPrompt ? latest(`prompt:${c.museFirstPrompt}`, c, [c.startedAt]) : null);
      if (!x) continue;
      x.used = true;
      linkParent(c, x.s, byId);
    }
  }

  // A finished qwen session that nothing shows running leaves the office.
  // Only CLI runs write a runtime file (its pid decides in loadQwenRuntime);
  // a T3-launched thread has no process of its own, so its provider thread
  // going idle after the last logged event means nobody is working it. With
  // neither, the log's quiet time decides. A new turn moves the log past
  // both, and this is derived again on the next call, so it comes back.
  qwenWithoutProcess(c, now) {
    const info = this.t3.byNative.get(c.id);
    const imported = info && typeof info.threadId === 'string' && info.threadId.startsWith('import:');
    if (info && !imported) {
      const at = info.updatedAt ? Date.parse(info.updatedAt) : NaN;
      return QWEN_ENDED.has(c.status) && info.status === 'idle'
        && Number.isFinite(at) && at >= (c.lastEventAt || 0);
    }
    // the status the board shows after its own decay (server.js view())
    // must be a finished one: a CLI closed mid-turn ends on typing
    const quiet = now - (c.lastEventAt || 0);
    if (quiet <= QWEN_UNTRACKED_LEAVE_MS) return false;
    if (QWEN_ENDED.has(c.status) || c.status === 'typing' || c.status === 'thinking') return true;
    if (c.status === 'tool') return quiet > 45 * 60_000;
    return quiet > 2 * 3600_000;
  }

  // Falls back to reading whole Claude logs for a job whose dispatch the
  // tails did not show. Throttled per job, and given up once the job has
  // ended and one search after that found nothing (a job started by a
  // script has no Claude parent at all).
  searchQwenParent(t, s) {
    const now = Date.now();
    let link = this.qwenLinks.get(s.jobId);
    if (link && (link.parent || link.done)) return link.parent;
    if (link && now - link.checkedAt < QWEN_PARENT_RETRY_MS) return null;
    if (!link) { link = { parent: null, checkedAt: 0, done: false }; this.qwenLinks.set(s.jobId, link); }
    const ended = !!(t.job && t.job.final);
    const since = (s.startedAt || 0) - 60_000;
    const files = (this.candidates || [])
      .filter((c) => c.agent === 'claude' && (statSafe(c.file) || { mtimeMs: 0 }).mtimeMs >= since)
      .map((c) => ({ id: c.id, file: c.file }));
    link.parent = findQwenParent(s.jobId, files);
    link.checkedAt = now;
    link.done = ended;
    return link.parent;
  }
}

module.exports = { Watcher, CLAUDE_DIR, CODEX_DIR, GEMINI_DIR, MUSE_DIR, QWEN_DIR, QWEN_JOBS_DIR, defaultPsQuery, linkParent };
