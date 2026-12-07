#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Olusegun Oluwatosin Ayoade
'use strict';

/**
 * leopard-check: the Leopard protocol's checker (see PROTOCOL.md, rule 2).
 *
 * It reads what Orunmila recorded for one agent session (https://github.com/RevSheggs/orunmila), never files the
 * agent writes. For each commit the session made whose message carries a `Slice: <id>` trailer, it reports:
 *
 *   red    a failing run of the commit's `Test: <command>`, run alone, before the slice's first write outside the
 *          test folders ("n/a" if it wrote only there)
 *   green  a passing run of it, alone, after the slice's last write
 *   gates  each configured gate run alone after the last write, its latest run passing
 *
 * A commit's maker is the session whose recorded `git commit` (or `git commit-tree`) run ended first at or after
 * the commit's time, within ten minutes. Another session's Slice commits are listed, never judged on this session's
 * runs.
 *
 * A slice's window runs from the latest earlier Slice commit that shares a file with it (or the session's first
 * record) to its own commit. A file the disk watcher saw put back to its committed bytes starts its count again
 * there: undone work is not the slice's. Its writes are Orunmila's file_write rows for the files the commit changed,
 * from both witnesses (the agent's hooks and the disk watcher), because a write made by a shell command has only a
 * disk-watcher row. Runs come from the hooks' command_run rows. A sub-agent's runs and writes are left out unless
 * --include-sub-agents is given.
 *
 * "Alone" means the recorded exit is the command's own: one command, with only redirections and leading
 * `cd <this repo> &&` steps; no `;`, `|`, `||`, `&`, subshell, command substitution or heredoc. A leading `cd`
 * anywhere else ran on another tree, so that run does not count.
 *
 * Gates and test folders come from `.leopard.json` in the repository root:
 *   { "gates": ["npm test", "npm run lint"], "testPaths": ["test/", "tests/", "__tests__/"] }
 * and --gate-command "<command>" adds a gate (repeatable). With no gates configured, only red and green are judged,
 * and the output says so.
 *
 * Claude Code keeps a session's sub-agent transcripts beside it; the checker reads them too (unless
 * --no-transcripts), to find runs and edits the log does not hold. Every output ends with "Blind spots".
 *
 *   node leopard-check.js --session <id> [--log <events.jsonl>] [--repo <dir>] [--json] [--include-sub-agents]
 *        [--gate-command "<command>"]... [--claude-dir <dir> | --no-transcripts]
 *        [--gate | --pending --test "<command>"]
 *
 * Exit 0 as a reporter. With --gate, exit 1 unless every one of this session's Slice commits is fully shown, and
 * also when there is none (a gate over nothing is not a pass) or when a Slice commit in the span has no recorded
 * maker. With --pending, it judges the slice before its commit: the staged files, from the latest earlier Slice
 * commit sharing a staged file (or the session's first record) to now, against the given Test: command; exit 0
 * only when fully shown, 1 otherwise, nothing staged included. Exit 2 on a usage error or a session with no records.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DEFAULT_TEST_PATHS = ['test/', 'tests/', '__tests__/'];

const LIMITS =
  "Limits: a run's exit code is the one Orunmila's hook recorded, which on some agents is not the command's own code (a failure may read as 1 whatever the real code). " +
  'A command run in the background is recorded when it is launched, so it can read as passed. ' +
  "A run's working folder is not known beyond a leading cd.";

// --- shell words -------------------------------------------------------------

/** A heredoc's opener after `<<`: { delim, dash, end } or null. */
function heredocOpener(s, from) {
  let i = from;
  const dash = s[i] === '-';
  if (dash) i++;
  while (s[i] === ' ' || s[i] === '\t') i++;
  if (s[i] === "'" || s[i] === '"') {
    const j = s.indexOf(s[i], i + 1);
    return j < 0 || j === i + 1 ? null : { delim: s.slice(i + 1, j), dash, end: j };
  }
  let j = i;
  while (j < s.length && !/[\s;|&<>()]/.test(s[j])) j++;
  return j === i ? null : { delim: s.slice(i, j), dash, end: j - 1 };
}

/** A heredoc's body through its closing line: { end, last } or null when it never closes. */
function skipHeredocBody(s, from, { delim, dash }) {
  for (let pos = from; pos <= s.length; ) {
    const nl = s.indexOf('\n', pos);
    const line = nl < 0 ? s.slice(pos) : s.slice(pos, nl);
    if ((dash ? line.replace(/^\t+/, '') : line) === delim) {
      const rest = nl < 0 ? '' : s.slice(nl + 1);
      return rest.trim() === '' ? { end: s.length - 1, last: true } : { end: nl, last: false };
    }
    if (nl < 0) return null;
    pos = nl + 1;
  }
  return null;
}

/**
 * Split a command line into steps: [{ op, argv }], where `op` is the operator before the step ('' for the first).
 * Redirections and their targets are dropped. Returns null for anything this reader does not model (subshells,
 * command substitution, heredocs, unbalanced quotes): such a run is never treated as alone. With `skipHeredocs`, a
 * heredoc's body is skipped as the command's input and the steps on both sides of it are read.
 */
function steps(command, { skipHeredocs = false } = {}) {
  const out = [];
  let argv = [];
  let word = null;
  let op = '';
  let dropNext = false;
  let heredoc = null;
  const endWord = () => {
    if (word === null) return;
    if (dropNext) dropNext = false;
    else argv.push(word);
    word = null;
  };
  const endStep = (nextOp) => {
    endWord();
    if (dropNext) return false;
    out.push({ op, argv });
    argv = [];
    op = nextOp;
    return true;
  };
  const s = String(command);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      if (i + 1 >= s.length) return null;
      word = (word || '') + s[++i];
      continue;
    }
    if (ch === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return null;
      word = (word || '') + s.slice(i + 1, j);
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let buf = '';
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '$' && s[j + 1] === '(') return null;
        if (s[j] === '`') return null;
        if (s[j] === '\\' && j + 1 < s.length) j++;
        buf += s[j++];
      }
      if (j >= s.length) return null;
      word = (word || '') + buf;
      i = j;
      continue;
    }
    if (ch === '`' || ch === '(' || ch === ')' || ch === '{' || ch === '}') return null;
    if (ch === '$' && s[i + 1] === '(') return null;
    if (ch === ' ' || ch === '\t') {
      endWord();
      continue;
    }
    if (ch === '\n' || ch === ';') {
      if (!endStep(';')) return null;
      if (ch === '\n' && heredoc) {
        const body = skipHeredocBody(s, i + 1, heredoc);
        if (!body) return null;
        heredoc = null;
        i = body.end;
        if (body.last) op = '';
      }
      continue;
    }
    if (ch === '|' || ch === '&') {
      if (ch === '&' && s[i + 1] === '>') {
        endWord();
        i += s[i + 2] === '>' ? 2 : 1;
        dropNext = true;
        continue;
      }
      const two = s.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        if (!endStep(two)) return null;
        i++;
      } else if (!endStep(ch)) return null;
      continue;
    }
    if (ch === '<' || ch === '>') {
      if (word !== null && /^[0-9]+$/.test(word)) word = null;
      else endWord();
      if (ch === '<' && s[i + 1] === '<') {
        if (!skipHeredocs) return null;
        if (s[i + 2] === '<') {
          i += 2;
          dropNext = true;
          continue;
        }
        const h = heredocOpener(s, i + 2);
        if (!h) return null;
        heredoc = { delim: h.delim, dash: h.dash };
        i = h.end;
        continue;
      }
      if (ch === '<' && s[i + 1] === '(') return null;
      if (ch === '>' && s[i + 1] === '(') return null;
      if (s[i + 1] === '>' || s[i + 1] === '|') i++;
      if (s[i + 1] === '&') {
        i++;
        while (i + 1 < s.length && /[0-9-]/.test(s[i + 1])) i++;
        continue;
      }
      dropNext = true;
      continue;
    }
    word = (word || '') + ch;
  }
  endWord();
  if (dropNext || heredoc) return null;
  if (argv.length || out.length === 0) out.push({ op, argv });
  else if (op) return null;
  return out.filter((st, k) => st.argv.length || k === 0);
}

/** The argv of the command whose exit the record holds, if the run was alone in `roots`; else { alone: false, reason }. */
function aloneArgv(command, roots) {
  const st = steps(command);
  if (!st || st.length === 0) return { alone: false, reason: 'not modelled' };
  const last = st[st.length - 1];
  for (let k = 0; k < st.length - 1; k++) {
    const a = st[k].argv;
    if (st[k + 1].op !== '&&') return { alone: false, reason: 'not alone' };
    if (a[0] !== 'cd' || a.length !== 2) return { alone: false, reason: 'not alone' };
    const target = a[1].startsWith('~/') ? path.join(os.homedir(), a[1].slice(2)) : a[1];
    if (!path.isAbsolute(target) || !roots.has(path.resolve(target))) return { alone: false, reason: 'another tree' };
  }
  return { alone: true, argv: last.argv };
}

function sameArgv(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

/** Whether a recorded command made a commit: one of its steps is `git commit` or `git commit-tree`. */
function isCommitRun(command) {
  const st = steps(command, { skipHeredocs: true });
  if (!st) return false;
  return st.some(({ argv }) => {
    let k = 0;
    while (k < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[k])) k++;
    if (argv[k] !== 'git' && !String(argv[k] || '').endsWith('/git')) return false;
    for (k++; k < argv.length && argv[k].startsWith('-'); k++) if (GIT_VALUE_OPTS.has(argv[k])) k++;
    return argv[k] === 'commit' || argv[k] === 'commit-tree';
  });
}

const COMMIT_RUN_MAX_MS = 10 * 60 * 1000;

/** Which session made a commit: the one whose recorded commit run ended first at or after it, within ten minutes. */
function commitOwner(c, commitRuns) {
  let best = null;
  for (const r of commitRuns) {
    const d = r.t - c.t;
    if (d >= 0 && d <= COMMIT_RUN_MAX_MS && (!best || d < best.d)) best = { d, session: r.session };
  }
  return best ? best.session : null;
}

// --- configuration ---------------------------------------------------------------

/** Gates and test folders: `.leopard.json` in the repository root, plus any --gate-command. */
function loadConfig(repo, extraGates = []) {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(path.join(repo, '.leopard.json'), 'utf8'));
  } catch {
    file = {};
  }
  const gates = (Array.isArray(file.gates) ? file.gates : []).concat(extraGates).filter((g) => typeof g === 'string' && g.trim());
  const testPaths = Array.isArray(file.testPaths) && file.testPaths.length ? file.testPaths : DEFAULT_TEST_PATHS;
  return { gates, testPaths };
}

/** A gate command as the argv shapes a run may take (`npm test` is also `npm run test`). */
function gateArgv(command) {
  const st = steps(command);
  if (!st || st.length !== 1) return null;
  const a = st[0].argv;
  const out = [a];
  if (sameArgv(a, ['npm', 'test'])) out.push(['npm', 'run', 'test']);
  if (sameArgv(a, ['npm', 'run', 'test'])) out.push(['npm', 'test']);
  return out;
}

// --- records -------------------------------------------------------------------

function readLog(file) {
  const rows = [];
  let bad = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      bad++;
    }
  }
  return { rows, bad };
}

const ms = (ts) => Date.parse(ts);

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Commits with a Slice: trailer whose committer time is inside [fromMs, toMs]. */
function sliceCommits(repo, fromMs, toMs) {
  const list = git(repo, ['log', '--all', '--format=%H %ct'])
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [sha, ct] = l.split(' ');
      return { sha, t: Number(ct) * 1000 };
    })
    .filter((c) => c.t >= Math.floor(fromMs / 1000) * 1000 && c.t <= toMs);
  const out = [];
  for (const c of list) {
    const slice = git(repo, ['show', '-s', '--format=%(trailers:key=Slice,valueonly)', c.sha]).trim();
    if (!slice) continue;
    const test = git(repo, ['show', '-s', '--format=%(trailers:key=Test,valueonly)', c.sha]).trim();
    const files = git(repo, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', c.sha]).split('\n').filter(Boolean);
    out.push({ ...c, slice: slice.split('\n')[0], test: test ? test.split('\n')[0] : null, files });
  }
  return out.sort((a, b) => a.t - b.t);
}

// --- sub-agent transcripts (Claude Code) -------------------------------------------

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/**
 * The runs and edit-tool writes in the session's sub-agent transcripts, as rows read beside the log's. Claude Code
 * keeps them at <claudeDir>/projects/<project>/<session>/subagents/*.jsonl; a folder is chosen by the session id
 * alone. Each tool call is joined to its result by tool_use_id; a call the log already holds (its call_id) is left
 * to the log's row. Structured fields only.
 */
function subAgentTranscripts({ claudeDir, session, rows }) {
  const out = { rows: [], read: { dir: path.join(claudeDir, 'projects'), files: 0, lines: 0, bad: 0, agents: [] }, missing: [], unanswered: 0 };
  const known = new Set(rows.filter((e) => e.session_id === session && e.call_id).map((e) => e.call_id));
  const files = [];
  let projects;
  try {
    projects = fs.readdirSync(out.read.dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    projects = [];
  }
  for (const p of projects) {
    const dir = path.join(out.read.dir, p, session, 'subagents');
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const n of names.sort()) files.push(path.join(dir, n));
  }
  const agents = new Set();
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    out.read.files++;
    const uses = new Map();
    const results = new Map();
    let agent = path.basename(file, '.jsonl').replace(/^agent-/, '');
    for (const raw of text.split('\n')) {
      if (!raw) continue;
      out.read.lines++;
      let line;
      try {
        line = JSON.parse(raw);
      } catch {
        out.read.bad++;
        continue;
      }
      if (typeof line.agentId === 'string' && line.agentId) agent = line.agentId;
      const content = line.message && Array.isArray(line.message.content) ? line.message.content : [];
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use' && typeof b.id === 'string') uses.set(b.id, { b, ts: line.timestamp, cwd: typeof line.cwd === 'string' ? line.cwd : null });
        if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') results.set(b.tool_use_id, { error: b.is_error === true, ts: line.timestamp });
      }
    }
    agents.add(agent);
    for (const [id, u] of uses) {
      const r = results.get(id);
      const input = u.b.input && typeof u.b.input === 'object' ? u.b.input : {};
      const isRun = u.b.name === 'Bash' && typeof input.command === 'string';
      const isEdit = EDIT_TOOLS.has(u.b.name) && typeof (input.file_path || input.notebook_path) === 'string';
      if (!isRun && !isEdit) continue;
      if (!r) {
        out.unanswered++;
        continue;
      }
      if (known.has(id)) continue;
      const base = { ts: r.ts || u.ts, session_id: session, sub_agent_id: agent, call_id: id, source: 'transcript', cwd: u.cwd };
      if (isRun) out.rows.push({ ...base, type: 'command_run', command: input.command, failed: r.error, exit_code: r.error ? 1 : null });
      else if (!r.error) out.rows.push({ ...base, type: 'file_write', path: input.file_path || input.notebook_path });
    }
  }
  out.read.agents = [...agents].sort();
  const named = new Set(rows.filter((e) => e.session_id === session && e.sub_agent_id).map((e) => e.sub_agent_id));
  out.missing = [...named].filter((a) => !agents.has(a)).sort();
  return out;
}

/** What this check cannot see, named every time, in plain sentences from the counts. */
function blindSpots({ transcripts, includeSubAgents, subRows, gates }) {
  const out = [];
  if (!gates.length) out.push('No gates are configured (.leopard.json or --gate-command): only the test\'s red and green runs were judged.');
  const t = transcripts;
  if (!t) out.push("Sub-agent transcripts were not read (--no-transcripts): a sub-agent's runs that Orunmila's log does not hold are not seen.");
  else if (!t.files) out.push(`There is no sub-agent transcript for this session under ${t.dir}: a sub-agent's runs that Orunmila's log does not hold (one working in another worktree) are not seen.`);
  else {
    out.push(`Read ${t.files} sub-agent transcript(s) under ${t.dir} (${t.agents.join(', ')}): ${t.runs} run(s) and ${t.writes} edit-tool write(s) the log does not hold were taken from them${t.bad ? `; ${t.bad} line(s) were not valid JSON and were skipped` : ''}.`);
    if (t.runs) out.push('A run taken from a transcript has no exit code: only whether the tool reported an error. A command run in the background reads as passed.');
    if (t.unanswered) out.push(`${t.unanswered} tool call(s) in the transcripts had no result: not counted as runs or writes.`);
    if (t.other_folder) out.push(`${t.other_folder} transcript run(s) ran in another folder than this repository, with no leading cd into it: not counted.`);
  }
  if (t && t.missing.length) out.push(`Sub-agents the log names with no transcript found: ${t.missing.join(', ')}; their runs not in the log are not seen.`);
  out.push('A file a command wrote (a redirect, sed, a script) in a folder no disk watcher watched has no row: a transcript names only an edit tool\'s writes, and the disk watcher watches only the folders it was given.');
  if (!includeSubAgents && subRows) out.push(`${subRows} sub-agent row(s) are not judged as this session's: --include-sub-agents judges them as its own.`);
  return out;
}

// --- the check ------------------------------------------------------------------

function runVerdict(r) {
  return { ts: r.ts, failed: r.failed === true, exit_code: r.exit_code === undefined ? null : r.exit_code, command: r.command };
}

/**
 * Latest run in `runs` whose argv is one of `want`. status: yes | failed | not alone | not run. For a red check
 * (red=true) any failing alone run counts, and a window with only passing runs is "no failing run".
 */
function judge(runs, want, roots, { red = false } = {}) {
  let sawNotAlone = null;
  const alone = [];
  for (const r of runs) {
    const a = aloneArgv(r.command, roots);
    if (a.alone) {
      if (want.some((w) => sameArgv(w, a.argv))) alone.push(r);
      continue;
    }
    const st = steps(r.command) || [];
    if (a.reason !== 'another tree' && st.some((x) => want.some((w) => sameArgv(w, x.argv)))) sawNotAlone = r;
  }
  if (red) {
    const failing = alone.filter((r) => r.failed === true);
    if (failing.length) return { status: 'yes', run: runVerdict(failing[failing.length - 1]) };
    if (alone.length) return { status: 'no failing run', run: runVerdict(alone[alone.length - 1]) };
    if (sawNotAlone) return { status: 'not alone', run: runVerdict(sawNotAlone) };
    return { status: 'no run' };
  }
  if (alone.length) {
    const last = alone[alone.length - 1];
    if (sawNotAlone && ms(sawNotAlone.ts) > ms(last.ts)) return { status: 'not alone', run: runVerdict(sawNotAlone) };
    return { status: last.failed === true ? 'failed' : 'yes', run: runVerdict(last) };
  }
  if (sawNotAlone) return { status: 'not alone', run: runVerdict(sawNotAlone) };
  return null;
}

function check({ rows: logRows, session, repo, gates = [], testPaths = DEFAULT_TEST_PATHS, pending = null, includeSubAgents = false, transcripts = null }) {
  const top = git(repo, ['rev-parse', '--show-toplevel']).trim();
  const roots = new Set([path.resolve(repo), path.resolve(top), path.resolve(fs.realpathSync(top))]);
  // A path inside the repository, as git writes it ('/' between folders on every system); null outside it.
  const rel = (p) => {
    if (!p) return null;
    const ap = path.resolve(p);
    for (const r of roots) if (ap.startsWith(r + path.sep)) return ap.slice(r.length + 1).split(path.sep).join('/');
    return null;
  };
  const gateList = gates.map((g) => ({ gate: g, argv: gateArgv(g) }));

  const inRoots = (p) => [...roots].some((r) => path.resolve(p) === r || path.resolve(p).startsWith(r + path.sep));
  let otherFolder = 0;
  const fromTranscripts = (transcripts ? transcripts.rows : []).filter((e) => {
    if (e.type !== 'command_run' || !e.cwd || inRoots(e.cwd)) return true;
    const st = steps(e.command);
    const cd = st && st.length > 1 && st[0].argv[0] === 'cd' && st[0].argv.length === 2 && path.isAbsolute(st[0].argv[1]) && inRoots(st[0].argv[1]);
    if (!cd) otherFolder++;
    return cd;
  });
  const rows = logRows.concat(fromTranscripts);
  const own = rows.filter((e) => e.session_id === session);
  const author = includeSubAgents ? own : own.filter((e) => !e.sub_agent_id);
  const subRows = own.filter((e) => e.sub_agent_id);
  const times = own.map((e) => ms(e.ts)).filter((t) => !Number.isNaN(t));
  const span = { from: Math.min(...times), to: Math.max(...times) };
  const runs = author.filter((e) => e.type === 'command_run').sort((a, b) => ms(a.ts) - ms(b.ts));
  const writes = [
    ...author.filter((e) => e.type === 'file_write' && (e.source === 'hook' || e.source === 'transcript')),
    ...rows.filter((e) => e.type === 'file_write' && e.source === 'fs-sentinel'),
  ]
    .map((e) => ({ ts: e.ts, t: ms(e.ts), source: e.source, rel: rel(e.path), hash: e.source === 'fs-sentinel' && 'hash_after' in e ? e.hash_after : undefined }))
    .filter((w) => w.rel !== null && w.t >= span.from)
    .sort((a, b) => a.t - b.t);
  const isTestPath = (p) => testPaths.some((t) => p.startsWith(t));

  // The bytes a file had when the slice began, at `rev`: a disk-watcher row whose content is those bytes again puts
  // the file back, so the writes to it up to that row were undone and are not the slice's.
  const committed = new Map();
  const committedHash = (rev, f) => {
    const k = `${rev}:${f}`;
    if (!committed.has(k)) {
      let h;
      try {
        h = crypto.createHash('sha256').update(execFileSync('git', ['-C', repo, 'show', k], { stdio: ['ignore', 'pipe', 'ignore'] })).digest('hex');
      } catch {
        h = null;
      }
      committed.set(k, h);
    }
    return committed.get(k);
  };

  /** One slice's verdict over the window (from, end]: its files' writes, its Test: runs, the gates. */
  const judgeSlice = (c, from, end, rev) => {
    const inWindow = (t) => t > from && t <= end;
    const files = new Set(c.files);
    const putBack = new Map();
    for (const w of writes) {
      if (files.has(w.rel) && inWindow(w.t) && w.source === 'fs-sentinel' && w.hash !== undefined && w.hash === committedHash(rev, w.rel)) putBack.set(w.rel, w.t);
    }
    const mine = writes.filter((w) => files.has(w.rel) && inWindow(w.t) && !(putBack.has(w.rel) && w.t <= putBack.get(w.rel)));
    const nonTest = mine.filter((w) => !isTestPath(w.rel));
    const first = nonTest[0] || null;
    const last = mine.length ? mine[mine.length - 1] : null;
    const entry = {
      ...(c.sha ? { sha: c.sha, slice: c.slice } : {}),
      test: c.test,
      files: c.files,
      writes: {
        count: mine.length,
        first: first && { ts: first.ts, source: first.source, path: first.rel },
        last: last && { ts: last.ts, source: last.source, path: last.rel },
      },
    };
    const after = last ? last.t : from;
    const runsIn = (lo, hi) => runs.filter((r) => ms(r.ts) > lo && ms(r.ts) <= hi);
    if (!c.test) {
      entry.red = { status: 'no Test: line' };
      entry.green = { status: 'no Test: line' };
    } else {
      const testSteps = steps(c.test);
      const want = testSteps && testSteps.length === 1 ? gateArgv(c.test) : null;
      if (!want) {
        entry.red = { status: 'Test: line not one command' };
        entry.green = { status: 'Test: line not one command' };
      } else {
        if (!mine.length) entry.red = { status: 'not shown: no write recorded' };
        else if (!first) entry.red = { status: 'n/a' };
        else entry.red = judge(runsIn(from, first.t - 1), want, roots, { red: true });
        entry.green = (mine.length && judge(runsIn(after, end), want, roots)) || { status: mine.length ? 'no run' : 'not shown: no write recorded' };
        if (entry.green.status === 'failed') entry.green.status = 'last run failed';
      }
    }
    entry.gates = gateList.map((g) => ({ gate: g.gate, ...(g.argv ? judge(runsIn(after, end), g.argv, roots) || { status: 'not run' } : { status: 'gate not one command' }) }));
    entry.shown = (entry.red.status === 'yes' || entry.red.status === 'n/a') && entry.green.status === 'yes' && entry.gates.every((g) => g.status === 'yes');
    return entry;
  };

  /** Where a slice's window starts: just after the latest earlier Slice commit sharing a file with it, else the first record. */
  const windowStart = (earlier, files) => {
    const sharing = earlier.filter((p) => p.files.some((f) => files.includes(f)));
    return sharing.length ? sharing[sharing.length - 1].t + 999 : span.from;
  };

  const head = {
    session,
    records: own.length,
    span: { from: new Date(span.from).toISOString(), to: new Date(span.to).toISOString() },
    limits: LIMITS,
    gates,
    ...(includeSubAgents ? { sub_agents: { included: true, rows: subRows.length, agents: new Set(subRows.map((e) => e.sub_agent_id)).size } } : {}),
  };
  const tr = transcripts
    ? { dir: transcripts.read.dir, files: transcripts.read.files, lines: transcripts.read.lines, bad: transcripts.read.bad, agents: transcripts.read.agents, missing: transcripts.missing, runs: fromTranscripts.filter((e) => e.type === 'command_run').length, writes: fromTranscripts.filter((e) => e.type === 'file_write').length, unanswered: transcripts.unanswered, other_folder: otherFolder }
    : null;
  head.transcripts = tr;
  head.blind_spots = blindSpots({ transcripts: tr, includeSubAgents, subRows: subRows.length, gates });

  if (pending) {
    const done = sliceCommits(repo, span.from, Date.now());
    const staged = git(repo, ['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();
    if (!staged.length) return { ...head, pending: { test: pending.test, files: [], status: 'nothing staged', shown: false } };
    return { ...head, pending: judgeSlice({ test: pending.test, files: staged }, windowStart(done, staged), Infinity, 'HEAD') };
  }

  // Every Slice commit in the span is a possible window boundary, but only this session's are judged: another
  // session's slice was not made with this session's runs, and judging it on them could pass it on work it never had.
  const commits = sliceCommits(repo, span.from, span.to);
  const commitRuns = rows
    .filter((e) => e.type === 'command_run' && e.session_id && isCommitRun(e.command))
    .map((e) => ({ t: ms(e.ts), session: e.session_id }))
    .filter((r) => !Number.isNaN(r.t));
  const report = [];
  const others = [];
  commits.forEach((c, k) => {
    const owner = commitOwner(c, commitRuns);
    if (owner !== session) {
      others.push({ sha: c.sha, slice: c.slice, session: owner });
      return;
    }
    const end = c.t + 999;
    report.push(judgeSlice(c, windowStart(commits.slice(0, k), c.files), end, `${c.sha}^`));
  });
  return { ...head, commits: report, others };
}

// --- CLI -----------------------------------------------------------------------

function parseArgs(argv) {
  const o = { json: false, gate: false, pending: false, includeSubAgents: false, transcripts: true, gateCommands: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--gate') o.gate = true;
    else if (a === '--pending') o.pending = true;
    else if (a === '--include-sub-agents') o.includeSubAgents = true;
    else if (a === '--no-transcripts') o.transcripts = false;
    else if (a === '--gate-command') {
      if (i + 1 >= argv.length) return { error: `${a} needs a value` };
      o.gateCommands.push(argv[++i]);
    } else if (a === '--session' || a === '--log' || a === '--repo' || a === '--test' || a === '--claude-dir') {
      if (i + 1 >= argv.length) return { error: `${a} needs a value` };
      o[a === '--claude-dir' ? 'claudeDir' : a.slice(2)] = argv[++i];
    } else return { error: `unknown argument: ${a}` };
  }
  if (!o.session) return { error: '--session <id> is required' };
  if (o.pending && !o.test) return { error: '--pending needs --test "<command>"' };
  if (o.test && !o.pending) return { error: '--test is only for --pending' };
  return o;
}

function subAgentsLine(r) {
  return r.sub_agents ? [`Sub-agent rows: included (--include-sub-agents): ${r.sub_agents.rows} row(s) from ${r.sub_agents.agents} sub-agent(s) count as the session's own runs and writes.`] : [];
}

const fmt = (v) => (v.run ? `${v.status} (${v.run.ts}, ${v.run.failed ? 'failed' : 'passed'}, exit ${v.run.exit_code})` : v.status);

function blindText(r) {
  return ['Blind spots (what this check cannot see):', ...(r.blind_spots || []).map((b) => `  - ${b}`)];
}

function text(r) {
  const out = [`leopard-check: session ${r.session} (${r.records} records, ${r.span.from} .. ${r.span.to})`, r.limits, ...subAgentsLine(r), ''];
  if (!r.commits.length) out.push("No commit with a Slice: line in this session's span.");
  for (const c of r.commits) {
    out.push(`${c.sha.slice(0, 7)}  Slice: ${c.slice}  Test: ${c.test === null ? '(none)' : c.test}`);
    const w = c.writes;
    out.push(`  writes: ${w.count} rows over ${c.files.length} committed file(s)` + (w.last ? `; last ${w.last.ts} (${w.last.source}) ${w.last.path}` : ''));
    out.push(`  red before first write outside the test folders: ${fmt(c.red)}`);
    out.push(`  green after last write: ${fmt(c.green)}`);
    for (const g of c.gates) out.push(`  gate ${g.gate}: ${fmt(g)}`);
    out.push(`  verdict: ${c.shown ? 'shown' : 'not shown'}`);
    out.push('');
  }
  const shown = r.commits.filter((c) => c.shown).length;
  out.push(`${r.commits.length} Slice commit(s), ${shown} fully shown.`);
  if (r.others.length) {
    out.push('', "Other Slice commits in this span, not judged here (another session's, by its recorded commit run):");
    for (const o of r.others) out.push(`  ${o.sha.slice(0, 7)}  Slice: ${o.slice}  ${o.session ? `session ${o.session}` : 'no recorded commit run made it (--gate cannot pass over it)'}`);
  }
  out.push('', ...blindText(r));
  return out.join('\n') + '\n';
}

function pendingText(r) {
  const p = r.pending;
  const out = [`leopard-check --pending: session ${r.session} (${r.records} records)`, r.limits, ...subAgentsLine(r), '', `Test: ${p.test}`];
  if (p.status) out.push(`  ${p.status}`);
  else {
    out.push(`  staged: ${p.files.join(', ')}`);
    out.push(`  writes: ${p.writes.count} rows` + (p.writes.last ? `; last ${p.writes.last.ts} (${p.writes.last.source}) ${p.writes.last.path}` : ''));
    out.push(`  red before first write outside the test folders: ${fmt(p.red)}`);
    out.push(`  green after last write: ${fmt(p.green)}`);
    for (const g of p.gates) out.push(`  gate ${g.gate}: ${fmt(g)}`);
  }
  out.push(`  verdict: ${p.shown ? 'shown: commit' : 'not shown: do not commit'}`);
  out.push('', ...blindText(r));
  return out.join('\n') + '\n';
}

function main(argv, stdout = process.stdout, stderr = process.stderr) {
  const o = parseArgs(argv);
  if (o.error) {
    stderr.write(`leopard-check: ${o.error}\n`);
    return 2;
  }
  const home = process.env.ORUNMILA_HOME || path.join(os.homedir(), '.orunmila');
  const logFile = o.log || path.join(home, 'events.jsonl');
  const repo = path.resolve(o.repo || process.cwd());
  let log;
  try {
    log = readLog(logFile);
  } catch (err) {
    stderr.write(`leopard-check: cannot read ${logFile}: ${err.message}\n`);
    return 2;
  }
  if (!log.rows.some((e) => e.session_id === o.session)) {
    stderr.write(`leopard-check: no records for session ${o.session} in ${logFile}\n`);
    return 2;
  }
  const config = loadConfig(repo, o.gateCommands);
  const claudeDir = path.resolve(o.claudeDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
  const transcripts = o.transcripts ? subAgentTranscripts({ claudeDir, session: o.session, rows: log.rows }) : null;
  const r = check({ rows: log.rows, session: o.session, repo, gates: config.gates, testPaths: config.testPaths, pending: o.pending ? { test: o.test } : null, includeSubAgents: o.includeSubAgents, transcripts });
  r.unparsed_lines = log.bad;
  stdout.write(o.json ? JSON.stringify(r, null, 2) + '\n' : r.pending ? pendingText(r) : text(r));
  if (r.pending) return r.pending.shown ? 0 : 1;
  if (!o.gate) return 0;
  return r.commits.length && r.commits.every((c) => c.shown) && r.others.every((x) => x.session !== null) ? 0 : 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { steps, aloneArgv, isCommitRun, loadConfig, check, subAgentTranscripts, blindSpots, main };
