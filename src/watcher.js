'use strict';

// Finds recent session logs on disk and keeps reading them as they grow.
// Polling (not fs.watch) because it behaves the same on macOS, Linux and
// Windows, and a 1s stat loop over a few hundred files is cheap.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const { newSession, applyClaude, applyCodex, applyGemini, applyGeminiDocument, extractClaudeMeta, claudeTitle, graphemeCap, CLAUDE_META } = require('./parsers');

const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 768 * 1024;
// The middle a big Claude log skips on open is read backwards later, for the
// stage and names only, in slices so a burst of huge logs can't stall a tick.
const BACKFILL = { chunk: 1024 * 1024, perFile: 64 * 1024 * 1024, perTick: 16 * 1024 * 1024 };
// A line longer than this is a tool result, never a reply or a name.
const BACKFILL_MAX_LINE = 8 * 1024 * 1024;
const META_MAX_BYTES = 64 * 1024;
const TASK_MAX = 200;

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
// Gemini CLI: ~/.gemini (or $GEMINI_CLI_HOME/.gemini); sandboxed runs on
// macOS keep their state under ~/.cache/.gemini instead.
const GEMINI_HOMES = [
  path.join(process.env.GEMINI_CLI_HOME || home, '.gemini'),
  path.join(home, '.cache', '.gemini'),
];
const GEMINI_DIR = path.join(GEMINI_HOMES[0], 'tmp');

function ls(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function statSafe(f) {
  try { return fs.statSync(f); } catch { return null; }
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

function codexFiles(sinceMs) {
  // sessions/YYYY/MM/DD/rollout-*.jsonl — only walk days inside the window.
  const out = [];
  const cutoff = new Date(sinceMs - 86400000);
  const key = (y, m, d) => `${y}-${m}-${d}`;
  const minKey = key(cutoff.getFullYear(), String(cutoff.getMonth() + 1).padStart(2, '0'), String(cutoff.getDate()).padStart(2, '0'));
  for (const y of ls(CODEX_DIR)) {
    if (!y.isDirectory()) continue;
    for (const m of ls(path.join(CODEX_DIR, y.name))) {
      if (!m.isDirectory()) continue;
      for (const d of ls(path.join(CODEX_DIR, y.name, m.name))) {
        if (!d.isDirectory() || key(y.name, m.name, d.name) < minKey) continue;
        const dir = path.join(CODEX_DIR, y.name, m.name, d.name);
        for (const f of ls(dir)) {
          if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
          const id = (f.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/) || [])[1] || f.name;
          out.push({ agent: 'codex', file: path.join(dir, f.name), id });
        }
      }
    }
  }
  return out;
}

class Watcher extends EventEmitter {
  constructor({ hours = 24, interval = 1000, backfill = {} } = {}) {
    super();
    this.backfillLimits = { ...BACKFILL, ...backfill };
    this.backfills = new Map(); // file -> job reading a big log's skipped middle
    this.windowMs = hours * 3600 * 1000;
    this.interval = interval;
    this.trackers = new Map(); // file -> { session, offset, partial, apply }
    this.failed = new Map();   // file -> retry-after time, for logs we couldn't read
    this.codexNames = new Map();
    this.geminiProjects = new Map(); // tmp dir name -> project path
    this.geminiRegistryMtime = 0;
    this.codexIndexMtime = 0;
    this.lastScan = 0;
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

    // Directory walk every 5s; stat known files every tick.
    let scanned = false;
    if (now - this.lastScan > 5000) {
      this.lastScan = now;
      this.candidates = [...claudeFiles(), ...codexFiles(since), ...geminiFiles()];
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
      } catch {
        this.failed.set(c.file, now + 60000);
        this.trackers.delete(c.file);
      }
    }

    for (const [file, t] of this.trackers) {
      if (this.pinned.has(`${t.session.agent}:${t.session.id}`)) continue;
      // Same test as track() uses to open: a file whose last event is old
      // but that was written recently (Claude appends untimestamped metadata
      // to idle transcripts) would otherwise be evicted and re-read whole on
      // every tick.
      if (Math.max(t.session.lastEventAt || 0, t.session.mtime || 0) < since) { this.trackers.delete(file); changed = true; }
    }

    if (this.backfills.size && this.runBackfills()) changed = true;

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
    return changed;
  }

  open(c, st) {
    const session = newSession(c.agent, c.id, c.file);
    if (c.parentId) { session.parentId = c.parentId; session.subagent = true; }
    session.mtime = st.mtimeMs;
    if (c.agent === 'gemini') session.geminiProject = c.project;
    const apply = { claude: applyClaude, codex: applyCodex, gemini: applyGemini }[c.agent];
    const t = { session, offset: st.size, partial: '', apply, mtime: st.mtimeMs };
    if (c.agent === 'claude' && c.parentId && c.file.endsWith('.jsonl')) {
      session.task = null;
      t.meta = { file: c.file.slice(0, -6) + '.meta.json', mtime: null };
      this.loadTask(t);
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
      // Stage and names from the head are the oldest values in the file:
      // set them aside so the tail's own show, then keep the head's only
      // where the tail had none, for the middle to replace.
      const headMeta = {};
      if (c.agent === 'claude') for (const k of CLAUDE_META) { headMeta[k] = session[k]; delete session[k]; }
      const tail = readBytes(c.file, st.size - TAIL_BYTES, st.size);
      this.feed(t, tail.toString('utf8'), false, true);
      const fromHead = new Map();
      for (const k of Object.keys(headMeta)) {
        if (session[k] == null && headMeta[k] != null) { session[k] = headMeta[k]; fromHead.set(k, headMeta[k]); }
      }
      if (c.agent === 'claude') claudeTitle(session);
      // The stage marker and the names may sit only in the skipped middle.
      // The range runs from the line the head cut off to the end of the one
      // the tail dropped, so both edge lines are read whole.
      this.backfills.delete(c.file);
      if (c.agent === 'claude' && !c.parentId) {
        const nl = tail.indexOf(0x0a);
        const start = head.lastIndexOf(0x0a) + 1;
        const end = nl === -1 ? st.size - TAIL_BYTES : st.size - TAIL_BYTES + nl + 1;
        if (end > start) this.backfills.set(c.file, { t, start, end, pos: end, carry: null, read: 0, fromHead });
      }
    }
    this.trackers.set(c.file, t);
    return t;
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

  // Reads the skipped middles backwards, newest line first, filling only the
  // fields the head and tail left empty, so a newer value is never replaced
  // by an older one. Never touches status or background tasks: the tail
  // alone decides those. Returns true when a session changed.
  runBackfills() {
    const { chunk, perFile, perTick } = this.backfillLimits;
    let budget = perTick;
    let changed = false;
    for (const [file, job] of this.backfills) {
      if (budget <= 0) break;
      const s = job.t.session;
      // empty, or still the head's value (the live log hasn't replaced it)
      const want = () => CLAUDE_META.filter((k) => s[k] == null || (job.fromHead.has(k) && s[k] === job.fromHead.get(k)));
      let stop = this.trackers.get(file) !== job.t || !want().length;
      try {
        // Positions were fixed at open; a file shorter than that was rewritten.
        if (!stop && (statSafe(file) || { size: -1 }).size < job.end) stop = true;
        while (!stop && budget > 0 && job.pos > job.start && job.read < perFile) {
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
          if (this.backfillLines(s, data.subarray(cut), want, job.fromHead)) changed = true;
          if (!want().length) stop = true;
        }
      } catch {
        stop = true;
      }
      if (stop || job.pos <= job.start || job.read >= perFile) this.backfills.delete(file);
    }
    return changed;
  }

  backfillLines(s, data, want, fromHead) {
    let changed = false;
    let end = data.length;
    while (end > 0) {
      const nl = data.lastIndexOf(0x0a, end - 1);
      const line = data.subarray(nl + 1, end);
      end = nl === -1 ? 0 : nl;
      if (!line.length) continue;
      const need = want();
      if (!need.length) break;
      const str = metaCandidate(line, need.includes('stage') || need.includes('suggestedTitle'));
      if (!str) continue;
      let d;
      try { d = JSON.parse(str); } catch { continue; }
      const meta = extractClaudeMeta(d);
      for (const k of need) {
        // newest first: the first middle value found for a field is final
        if (meta[k] != null) { s[k] = meta[k]; fromHead.delete(k); changed = true; }
      }
    }
    if (changed) claudeTitle(s);
    return changed;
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
    }
  }

  sessions() {
    const out = [];
    for (const t of this.trackers.values()) {
      const s = t.session;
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
      out.push(s);
    }
    return out;
  }
}

module.exports = { Watcher, CLAUDE_DIR, CODEX_DIR, GEMINI_DIR };
