'use strict';

// AgentDeck (a macOS menubar app) writes the sessions it sees through agent
// hooks to live.json. When that feed is fresh it decides who is present and
// who spawned whom; the logs still supply the fine-grained activity.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { newSession, pendingBackground } = require('./parsers');

const FRESH_MS = 45000;          // AgentDeck rewrites the file at least every 15s
const SHARED_DONE_MS = 5 * 60000; // plugin app-server never ends its sessions
const CARRY_SLACK_MS = 2000;
const LOG_ACTIVE = new Set(['thinking', 'tool', 'typing', 'waiting']);
const FEED_AGENTS = new Set(['claude', 'codex']); // the agents AgentDeck has hooks for
// Waiting causes that a permission dialog settled elsewhere (or never shown)
// can leave behind; requests for your own input are not among them. The feed
// exports AgentDeck's human wording ("needs permission"), the hooks' raw
// values start with it ("permission_prompt", "PermissionRequest").
const PERMISSION_WAITING_RE = /permission/i;

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function parseFeed(text) {
  let feed;
  try { feed = JSON.parse(text); } catch { return { ok: false, reason: 'invalid' }; }
  if (!feed || feed.schemaVersion !== 1 || !Array.isArray(feed.sessions)) return { ok: false, reason: 'schema' };
  return { ok: true, feed };
}

// Freshness and the app's pid are re-checked on every call: a crashed
// AgentDeck leaves a perfectly valid file behind that never changes again.
function checkFeed(feed, now, isAlive = pidAlive) {
  const at = Date.parse(feed.generatedAt);
  // a timestamp from the future would otherwise stay "fresh" until the clock caught up
  if (!Number.isFinite(at) || Math.abs(now - at) > FRESH_MS) return { ok: false, reason: 'stale' };
  if (!Number.isInteger(feed.appPid) || feed.appPid <= 1 || !isAlive(feed.appPid)) return { ok: false, reason: 'app-dead' };
  return { ok: true, feed };
}

function loadFeed(file, now = Date.now(), isAlive = pidAlive) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, reason: 'missing' }; }
  const r = parseFeed(text);
  return r.ok ? checkFeed(r.feed, now, isAlive) : r;
}

// Re-parses only when the file changes; read({ force }) for actions that
// must see the latest rows (closing a session).
class FeedSource {
  constructor(file, { isAlive = pidAlive } = {}) {
    this.file = file;
    this.isAlive = isAlive;
    this.mtime = -1;
    this.parsed = { ok: false, reason: 'missing' };
  }

  read(now = Date.now(), { force = false } = {}) {
    let st = null;
    try { st = fs.statSync(this.file); } catch {}
    if (!st) { this.mtime = -1; return { ok: false, reason: 'missing' }; }
    if (force || st.mtimeMs !== this.mtime) {
      // mtime is remembered only after a successful read, so a transient
      // failure (file mid-rename) is retried on the next call
      try {
        this.parsed = parseFeed(fs.readFileSync(this.file, 'utf8'));
        this.mtime = st.mtimeMs;
      } catch { this.parsed = { ok: false, reason: 'missing' }; this.mtime = -1; }
    }
    return this.parsed.ok ? checkFeed(this.parsed.feed, now, this.isAlive) : this.parsed;
  }
}

function isPresent(row, now) {
  if (!row.running) return false;
  // A Codex daemon outlives its clients; an open terminal client is the proof.
  if (row.clientAttached) return true;
  const quiet = now - (Date.parse(row.updatedAt) || 0);
  return !(row.sharedProcess && row.state === 'done' && quiet > SHARED_DONE_MS);
}

const pluginCache = new Map(); // state.json path -> { mtime, pairs }

// The Codex plugin for Claude Code records each job with both the Claude
// session that asked and the Codex thread that ran it — an exact pairing,
// unlike the process ancestry AgentDeck has to guess from.
function pluginParents(root) {
  const dataRoot = root || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'data');
  const out = new Map();
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  const seen = new Set();
  for (const p of ls(dataRoot)) {
    if (!p.isDirectory() || !p.name.includes('codex')) continue;
    const stateDir = path.join(dataRoot, p.name, 'state');
    for (const w of ls(stateDir)) {
      if (!w.isDirectory()) continue;
      const file = path.join(stateDir, w.name, 'state.json');
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      seen.add(file);
      let c = pluginCache.get(file);
      if (!c || c.mtime !== st.mtimeMs) {
        const pairs = [];
        try {
          for (const j of JSON.parse(fs.readFileSync(file, 'utf8')).jobs || []) {
            if (j && typeof j.threadId === 'string' && typeof j.sessionId === 'string') pairs.push([j.threadId, j.sessionId]);
          }
        } catch {}
        c = { mtime: st.mtimeMs, pairs };
        pluginCache.set(file, c);
      }
      for (const [thread, session] of c.pairs) out.set(thread, session);
    }
  }
  for (const f of pluginCache.keys()) if (!seen.has(f)) pluginCache.delete(f);
  return out;
}

function mergedStatus(row, log) {
  switch (row.state) {
    case 'waiting':
      // Codex fires PermissionRequest for approvals its auto reviewer
      // settles too (approvals_reviewer = auto_review, read from the log's
      // turn_context), and no hook follows until Stop. In such a session
      // log activity clearly after the request means the reviewer decided;
      // other sessions (and Claude, where a parallel tool's result can land
      // while a dialog is open) keep the hook's waiting.
      // (an unreadable hook time decides nothing: the wait stays)
      if (row.provider === 'codex' && log && log.autoReview === true && LOG_ACTIVE.has(log.status) && log.status !== 'waiting'
        && Number.isFinite(Date.parse(row.updatedAt))
        && (log.lastEventAt || 0) > Date.parse(row.updatedAt) + CARRY_SLACK_MS) {
        return log.status;
      }
      // Claude: a PermissionRequest hook stays "waiting" in the feed even
      // when the prompt was auto-rejected and the session kept working. A
      // permission-class request yields once an assistant message the hook
      // never saw has started replying (its first line after the request);
      // later lines of the same message do not count, and requests for your
      // own input keep the waiting.
      const reason = typeof row.waitingReason === 'string' ? row.waitingReason : '';
      const notification = typeof row.notificationType === 'string' ? row.notificationType : '';
      // the reason, when there is one, says what the wait is; a carried
      // event or notification type only speaks when it is missing
      const permission = reason ? PERMISSION_WAITING_RE.test(reason)
        : PERMISSION_WAITING_RE.test(notification) || row.event === 'PermissionRequest';
      const waitingSince = Date.parse(row.updatedAt);
      if (row.provider === 'claude' && permission && Number.isFinite(waitingSince) && log
        && LOG_ACTIVE.has(log.status) && log.status !== 'waiting'
        && log.lastAssistantFirstAt > waitingSince) {
        return log.status;
      }
      return 'waiting';
    case 'error': return 'error';
    case 'done': return 'done';
    case 'ready': return log && log.status === 'done' ? 'done' : 'idle';
    case 'working':
      // A log line older than the hook means the log is behind (e.g. a
      // permission prompt already answered), so it can't override "working".
      if (log && LOG_ACTIVE.has(log.status) && (log.lastEventAt || 0) >= (Date.parse(row.updatedAt) || 0) - CARRY_SLACK_MS) {
        return log.status;
      }
      return 'thinking';
    default: return log ? log.status : 'idle';
  }
}

// Returns copies (the watcher's session objects stay untouched), each with
// alive / deckState / pid / waitingReason / spawnedBy for feed rows.
function mergeSessions(logSessions, feed, parents = new Map(), now = Date.now()) {
  const logs = new Map(logSessions.map((s) => [`${s.agent}:${s.id}`, s]));
  const out = new Map();
  for (const row of feed.sessions || []) {
    if (!row || !FEED_AGENTS.has(row.provider) || typeof row.sessionId !== 'string' || !row.sessionId) continue;
    const key = `${row.provider}:${row.sessionId}`;
    const log = logs.get(key);
    let s;
    if (log) {
      s = { ...log };
      if (!s.title && row.name) s.title = row.name;
      if (!s.cwd && row.projectPath) s.cwd = row.projectPath;
      if (!s.model && row.model) s.model = row.model;
    } else {
      s = newSession(row.provider, row.sessionId, null);
      s.cwd = row.projectPath || null;
      s.title = row.name || null;
      s.model = row.model || null;
      s.lastEventAt = Date.parse(row.updatedAt) || null;
    }
    s.status = mergedStatus(row, log); // view() shows activity only for tool/waiting
    s.alive = isPresent(row, now);
    s.deckState = row.state;
    s.pid = row.agentPid ?? null;
    s.waitingReason = row.waitingReason || null;
    // a parent the logs found (a T3 launch, possibly from another agent)
    // keeps its agent; the plugin's own parent below overrides it
    s.spawnedBy = log && log.parentId ? log.spawnedBy || null : null;
    if (row.provider === 'codex') {
      const parent = parents.get(row.sessionId) || (typeof row.parentSessionId === 'string' ? row.parentSessionId : null);
      if (parent) { s.parentId = parent; s.subagent = true; s.spawnedBy = 'claude'; }
    }
    out.set(key, s);
  }
  const busyChildren = [];
  for (const [key, log] of logs) {
    if (out.has(key)) continue;
    // Agents without AgentDeck hooks (Gemini, Muse, Qwen) keep the log-based presence.
    if (!FEED_AGENTS.has(log.agent)) { out.set(key, { ...log }); continue; }
    const s = { ...log, alive: false };
    out.set(key, s);
    if (log.subagent && log.parentId && (LOG_ACTIVE.has(log.status) || pendingBackground(log, now) > 0)) busyChildren.push(s);
  }
  // Subagents without a hook session of their own (Claude's, or a session a
  // hookless agent launched) count while their parent is present and they are
  // visibly busy or waiting on a background task. Presence stays undecided
  // (not true) so the clock-based decay still retires one that crashed
  // mid-tool and will never log again. Resolved once every row is in, so the
  // order of the logs does not matter; a parent whose presence is undecided
  // (a log-only agent, or a busy subagent itself) counts, one known gone does
  // not. Repeated until nothing changes, so a chain of any depth settles
  // (each pass only turns "gone" into "undecided", so it ends).
  for (let changed = true; changed;) {
    changed = false;
    for (const s of busyChildren) {
      if (s.alive !== false) continue;
      // the parent may be another agent (a T3 launch): try its agent first
      const parent = (s.spawnedBy && out.get(`${s.spawnedBy}:${s.parentId}`)) || out.get(`${s.agent}:${s.parentId}`);
      if (parent && parent !== s && parent.alive !== false) { delete s.alive; changed = true; }
    }
  }
  return [...out.values()];
}

module.exports = { FRESH_MS, loadFeed, parseFeed, checkFeed, FeedSource, pluginParents, mergeSessions, isPresent };
