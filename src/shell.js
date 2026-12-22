'use strict';

const crypto = require('crypto');

// Finds the `muse exec` calls in a Bash command and what each one was given.
// This is a reader for the commands agents write, not a shell: it knows
// quotes, comments, heredocs, simple NAME=value variables and
// "$(cat <<'EOF' …)" prompts and functions that run the command they are
// given ("$@"). Anything else (the output of a command, a prompt handed to a
// function) stays as written, which matches no prompt: a session left without
// a parent is fine, one given the wrong parent is not.

const MUSE_BIN_RE = /(?:^|\/)muse(?:-bin[\w.-]*)?$/;
// What may stand before a command in its segment: assignments, keywords,
// wrappers with their options and durations.
const BEFORE_RE = /^(?:[A-Za-z_]\w*=[\s\S]*|(?:\S*\/)?(?:nohup|env|time|caffeinate|g?timeout|nice)|command|exec|do|then|else|if|while|!|\{|-.*|\d+[smh]?)$/;
const HEREDOC_SUB_RE = /\$\(\s*cat\s*<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s;&|<>()'"]+))[ \t]*\n/y;
const HEREDOC_RE = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s;&|<>()'"]+))/y;
const VAR_RE = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/y;
const ASSIGN_RE = /^([A-Za-z_]\w*)=([\s\S]*)$/;
// The options of `muse exec` that take the next word as their value.
const VALUE_OPTION_RE = /^(?:-c|--(?:prompt-file|provider|preset|permission-profile|model|contributor-mode|config|reasoning-effort|effort|base-url|image|workspace|worktree-base|worktree-existing|context-compaction-[\w-]+|output-schema|max-model-steps|max-tool-output-bytes|session-id|approval-mode|approval-judge|sandbox-network))$/;
const PROMPT_PLAIN_MAX = 200;

// A prompt as it is kept and compared: a long one as its hash.
function promptKey(x) {
  const t = String(x).trim();
  return t.length <= PROMPT_PLAIN_MAX ? t : `sha1:${crypto.createHash('sha1').update(t).digest('hex')}`;
}

// The command's words, one list per simple command.
function segments(cmd) {
  const out = [];
  const vars = new Map();
  let words = [];
  let word = null; // null: between words ('' is an empty quoted word)
  let quoted = false; // the current word has a quoted part
  let target = false; // the next word names a redirection's file
  const heredocs = [];
  const endWord = () => {
    if (word !== null && !target) words.push(word);
    if (word !== null) target = false;
    word = null;
    quoted = false;
  };
  const endSegment = () => {
    endWord();
    target = false;
    // assignments in front of a command are that command's own
    const set = words.map((w) => w.match(ASSIGN_RE));
    if (set.every(Boolean)) for (const m of set) vars.set(m[1], m[2]);
    if (words.length) out.push(words);
    words = [];
  };
  const at = (re, i) => { re.lastIndex = i; return re.exec(cmd); };
  // where the heredoc body starting at i ends, and where its last line does
  const heredocEnd = (i, doc) => {
    const tag = doc[2] || doc[3] || doc[4];
    while (i < cmd.length) {
      const nl = cmd.indexOf('\n', i);
      const end = nl === -1 ? cmd.length : nl;
      const line = cmd.slice(i, end);
      if ((doc[1] ? line.replace(/^\t+/, '') : line) === tag) return [i, end];
      i = end + 1;
    }
    return [cmd.length, cmd.length];
  };
  // what `$` starts at i: [text, length], or null
  const dollar = (i) => {
    const doc = at(HEREDOC_SUB_RE, i);
    if (doc) {
      const from = i + doc[0].length;
      const [end, next] = heredocEnd(from, doc);
      const close = at(/\s*\)/y, next);
      const body = cmd.slice(from, end);
      if (close) return [doc[1] ? body.replace(/^\t+/gm, '') : body, next + close[0].length - i];
    }
    const v = at(VAR_RE, i);
    return v && vars.has(v[1] || v[2]) ? [vars.get(v[1] || v[2]), v[0].length] : null;
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\\') {
      if (cmd[i + 1] !== '\n') word = (word || '') + (cmd[i + 1] || '');
      i++;
    } else if (ch === "'") {
      const end = cmd.indexOf("'", i + 1);
      quoted = true;
      word = (word || '') + cmd.slice(i + 1, end === -1 ? undefined : end);
      if (end === -1) break;
      i = end;
    } else if (ch === '"') {
      word ||= '';
      quoted = true;
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        const sub = cmd[i] === '$' ? dollar(i) : null;
        if (sub) { word += sub[0]; i += sub[1] - 1; }
        else if (cmd[i] === '\\' && '"\\$`\n'.includes(cmd[i + 1] || ' ')) { i++; if (cmd[i] !== '\n') word += cmd[i]; }
        else word += cmd[i];
      }
    } else if (ch === '$') {
      const sub = dollar(i);
      word = (word || '') + (sub ? sub[0] : ch);
      if (sub) i += sub[1] - 1;
    } else if (ch === '#' && word === null) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
    } else if (ch === '\n') {
      endSegment();
      // the bodies of the heredocs this line opened are data, not commands
      while (heredocs.length) {
        // on to the newline that ends the closing line
        i = heredocEnd(i + 1, heredocs.shift())[1];
      }
    } else if (ch === '<' || ch === '>') {
      if (!quoted && /^\d+$/.test(word || '')) word = null; // 2> names a stream
      endWord();
      const doc = ch === '<' && cmd[i + 2] !== '<' ? at(HEREDOC_RE, i) : null;
      if (doc) { heredocs.push(doc); i += doc[0].length - 1; continue; }
      while ('<>&|'.includes(cmd[i + 1] || ' ')) i++;
      target = true;
    } else if (ch === '&' && cmd[i + 1] === '>') {
      endWord();
    } else if (';&|()'.includes(ch)) {
      endSegment();
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word = (word || '') + ch;
    }
  }
  endSegment();
  return out;
}

// A simple command without what stands before its name.
function bare(words) {
  let i = 0;
  while (i < words.length && !MUSE_BIN_RE.test(words[i]) && BEFORE_RE.test(words[i])) i++;
  return words.slice(i);
}

// The arguments after `exec`, when these words are a `muse … exec …` call.
function execArgs(words) {
  if (!words.length || !MUSE_BIN_RE.test(words[0])) return null;
  const e = words.indexOf('exec', 1);
  return e === -1 ? null : words.slice(e + 1);
}

// Follows the functions a command defines, one segment after the other.
// Returns a reader of segments that gives each one as the command it runs:
// `t name muse exec …` is `muse exec …` after t(){ …; shift; "$@"; }.
function throughFunctions() {
  const runs = new Map(); // function -> how many arguments it drops first
  let last = [];
  let fn = null; // the function whose body this is
  return (words) => {
    const before = last;
    last = words;
    const cmd = bare(words);
    if (!fn && (words[0] === 'function' || (words[0] === '{' && before.length === 1))) {
      fn = { name: words[0] === 'function' ? words[1] : before[0], depth: 0, drop: 0, plain: true };
      runs.delete(fn.name);
    }
    if (fn) {
      const body = words[0] === 'function' ? bare(words.slice(2)) : cmd;
      // a shift that may not run (`[ … ] && shift`) leaves the count unknown
      if (body[0] === 'shift') fn.drop += fn.plain && /^(?:shift|\{)$/.test(words[0]) ? Number(body[1] || 1) : NaN;
      if (body[0] === '$@' && fn.drop >= 0) runs.set(fn.name, fn.drop);
      if (body.length && !/^(?:shift|local|declare|typeset|readonly|export)$/.test(body[0])) fn.plain = false;
      if (words[0] === '{' || (words[0] === 'function' && words[2] === '{')) fn.depth++;
      if (words[0] === '}' && --fn.depth <= 0) fn = null;
      return cmd;
    }
    return runs.has(cmd[0]) ? bare(cmd.slice(1 + runs.get(cmd[0]))) : cmd;
  };
}

// [{ id, prompt, workspace }], one per `muse exec` in the command: the
// session id it names or, without one, its prompt; and its --workspace.
function museExecCalls(cmd) {
  if (!cmd.includes('muse') || !cmd.includes('exec')) return [];
  const calls = [];
  const commandOf = throughFunctions();
  for (const words of segments(cmd)) {
    const args = execArgs(commandOf(words));
    if (!args) continue;
    let id = null;
    let workspace = null;
    let prompt = null; // exec takes one
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') { if (args[i + 1]) prompt = promptKey(args[i + 1]); break; }
      if (a === '--session-id') id = args[i + 1] || null;
      if (a.startsWith('--session-id=')) id = a.slice(13);
      if (a === '--workspace') workspace = args[i + 1] || null;
      if (a.startsWith('--workspace=')) workspace = a.slice(12);
      if (VALUE_OPTION_RE.test(a) || (/^(?:-w|--worktree)$/.test(a) && /^(?:off|create|existing)$/.test(args[i + 1] || ''))) i++;
      else if (!a.startsWith('-')) prompt = promptKey(a);
    }
    // a path the reader could not expand, or a relative one, says nothing
    if (workspace && !/^\/[^$`]*$/.test(workspace)) workspace = null;
    if (id) calls.push({ id: id.toLowerCase(), prompt: null, workspace });
    else if (prompt) calls.push({ id: null, prompt, workspace });
  }
  return calls;
}

module.exports = { museExecCalls, promptKey };
