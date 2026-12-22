'use strict';

// T3 Code keeps every thread it manages in a state db
// (<T3CODE_HOME || ~/.t3>/userdata/statev2.sqlite, SQLite in WAL mode). Two
// projection tables name each thread's title, its parent thread, and the
// provider session behind it (the native id: a Claude/Codex/Muse/Qwen session id).
// The caller's transcripts log the thread id of every thread they launched
// through the t3 MCP; the watcher pairs the two to give sessions T3 titles,
// parent links and an end-of-turn signal.
//
// The db is opened read-only, and only re-queried when the db (or its wal)
// moved and the throttle interval elapsed — T3 writes it on every turn.

const fs = require('fs');
const os = require('os');
const path = require('path');

// What runs a thread -> the agent name the board uses. The provider column
// holds the instance you configured (a second Claude account has its own
// name, e.g. "claude-com"); the payload's driver names the kind behind it.
// Qwen ran through a generic driver, so its instance name still counts.
// Anything else (e.g. "qwentrunc") is ignored.
const PROVIDERS = { claudeAgent: 'claude', codex: 'codex', qwen: 'qwen', muse: 'muse' };
// the longest wait between retries while queries keep failing
const RETRY_MAX_MS = 60_000;

// One malformed payload must not fail the whole query (json_extract throws on
// it), so every extraction is guarded by json_valid.
const QUERY = `
  SELECT pt.thread_id AS threadId,
         pt.provider AS provider,
         pt.status AS status,
         pt.updated_at AS updatedAt,
         CASE WHEN json_valid(pt.payload_json)
              THEN json_extract(pt.payload_json, '$.driver') END AS driver,
         CASE WHEN json_valid(pt.payload_json)
              THEN json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') END AS nativeId,
         t.title AS title,
         CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.deletedAt') END AS deletedAt,
         CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END AS parentThreadId
  FROM orchestration_v2_projection_provider_threads pt
  JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id`;

function statSafe(f) {
  try { return fs.statSync(f); } catch { return null; }
}

// A stamp over db and wal: either moving — or either appearing or going away —
// means there may be new data to read.
function dbStamp(file) {
  const st = statSafe(file);
  const wal = statSafe(file + '-wal');
  if (!st && !wal) return null;
  const part = (x) => (x ? `${x.mtimeMs}:${x.ino}:${x.size}` : '0:0:0');
  return `${part(st)}|${part(wal)}`;
}

const parsedTime = (x) => {
  const t = Date.parse(x);
  return Number.isFinite(t) ? t : -Infinity;
};

class T3Store {
  // `home` defaults to $T3CODE_HOME or ~/.t3; `intervalMs` throttles queries
  // (the mtime check alone would re-query on every write burst).
  constructor({ home = null, intervalMs = 2000 } = {}) {
    this.file = path.join(home || process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'), 'userdata', 'statev2.sqlite');
    this.intervalMs = intervalMs;
    this.byNative = new Map(); // native session id -> { threadId, provider, status, updatedAt, title, parentThreadId }
    this.byThread = new Map(); // T3 thread id -> native session id
    this.stamp = null;
    this.lastAt = 0;
    this.unavailable = false; // node:sqlite missing or broken: stop trying
    this.failures = 0; // consecutive failed queries
    this.retryAt = 0; // no query before this time while failing
    this.warned = new Set(); // error messages already reported
  }

  // Refreshes the maps when the db moved and the interval elapsed; returns
  // true when the data changed. A failed query keeps the previous maps, is
  // reported once per distinct error, and is retried with a backoff that
  // doubles from the interval up to RETRY_MAX_MS; a db that went away
  // empties them.
  read(now = Date.now()) {
    if (this.unavailable) return false;
    const stamp = dbStamp(this.file);
    if (stamp === this.stamp) return false;
    if (now - this.lastAt < this.intervalMs || now < this.retryAt) return false;
    this.lastAt = now;
    if (stamp === null) {
      this.byNative.clear();
      this.byThread.clear();
      this.stamp = stamp;
      return true;
    }
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch { this.unavailable = true; return false; }
    let db;
    try {
      // a writer checkpointing the wal can hold a lock for a moment; the
      // pragma works on every node:sqlite release (the open option does not)
      db = new DatabaseSync(this.file, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000');
      const rows = db.prepare(QUERY).all();
      // Newest row first, so the first sighting of a native id (or thread id)
      // is the current one: one native session can sit behind several
      // provider rows (it changed provider), and one thread can name several
      // provider sessions over its life.
      const sorted = rows.slice().sort((a, b) => parsedTime(b.updatedAt) - parsedTime(a.updatedAt));
      const byNative = new Map();
      const byThread = new Map();
      for (const r of sorted) {
        const nativeId = typeof r.nativeId === 'string' ? r.nativeId : null;
        const agent = PROVIDERS[r.driver] || PROVIDERS[r.provider];
        if (!nativeId || !agent) continue;
        if (!byThread.has(r.threadId)) byThread.set(r.threadId, nativeId);
        if (byNative.has(nativeId)) continue;
        byNative.set(nativeId, {
          threadId: r.threadId,
          provider: agent,
          status: typeof r.status === 'string' ? r.status : null,
          updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
          // T3 writes "Deleted thread" over the title of a thread you delete
          title: typeof r.title === 'string' && !r.deletedAt ? r.title : null,
          parentThreadId: typeof r.parentThreadId === 'string' ? r.parentThreadId : null,
        });
      }
      this.byNative = byNative;
      this.byThread = byThread;
      this.stamp = stamp;
      this.failures = 0;
      this.retryAt = 0;
      return true;
    } catch (err) {
      // half-read, locked or reshaped db: keep the old maps, retry later
      this.failures++;
      this.retryAt = now + Math.min(RETRY_MAX_MS, this.intervalMs * 2 ** (this.failures - 1));
      const msg = String(err && err.message || err);
      if (!this.warned.has(msg)) {
        this.warned.add(msg);
        console.warn(`[t3] reading ${this.file} failed: ${msg}`);
      }
      return false;
    } finally {
      try { if (db) db.close(); } catch {}
    }
  }
}

module.exports = { T3Store, PROVIDERS };
