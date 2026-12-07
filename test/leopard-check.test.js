// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Olusegun Oluwatosin Ayoade
'use strict';

// Tests for leopard-check.js. Each builds a throwaway git repository and a made-up Orunmila event log,
// so they run the same on Linux, macOS and Windows and touch nothing outside the system's temp folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const lc = require('../leopard-check.js');

const B = 1767225600; // 2026-01-01T00:00:00Z, in seconds
const iso = (s) => new Date((B + s) * 1000).toISOString();
const SESSION = 'sess-1';

function git(repo, args, env = {}) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A repo with one baseline commit, made before the session starts. */
function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'leopard-test-'));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  commitAt(repo, -100, 'base', ['README.md']);
  return repo;
}

/** Commit `files` at session second `s`, with an optional trailer paragraph. */
function commitAt(repo, s, subject, files, trailers = null) {
  git(repo, ['add', '--', ...files]);
  const date = `${B + s} +0000`;
  const args = ['commit', '-q', '-m', subject];
  if (trailers) args.push('-m', trailers);
  git(repo, args, { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date });
}

const run = (s, command, failed, session = SESSION, extra = {}) => ({
  ts: iso(s), session_id: session, type: 'command_run', source: 'hook', command, failed, exit_code: failed ? 1 : null, ...extra,
});
const write = (s, repo, rel, source = 'hook', session = SESSION) => ({
  ts: iso(s), session_id: session, type: 'file_write', source, path: path.join(repo, ...rel.split('/')),
});

/** The usual good slice: red, write, green, gate, commit, commit run. */
function goodSlice(repo, { red = true, greenCommand = 'npm test > out.txt 2>&1', commitSession = SESSION } = {}) {
  const rows = [run(0, 'ls', false)];
  if (red) rows.push(run(10, 'npm test > out.txt 2>&1', true));
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'module.exports = 1;\n');
  rows.push(write(20, repo, 'src/a.js'));
  rows.push(run(30, greenCommand, false));
  rows.push(run(40, 'npm run lint > lint.txt', false));
  commitAt(repo, 50, 'feat: a', ['src/a.js'], 'Slice: s1\nTest: npm test');
  rows.push(run(51, 'git commit -F msg.txt', false, commitSession));
  if (commitSession !== SESSION) rows.push(run(52, 'ls', false));
  return rows;
}

const GATES = ['npm test', 'npm run lint'];

test('steps: redirections are dropped, a pipe is a second step', () => {
  assert.deepStrictEqual(lc.steps('npm test > out.txt 2>&1'), [{ op: '', argv: ['npm', 'test'] }]);
  const piped = lc.steps('npm test | tee log');
  assert.strictEqual(piped.length, 2);
  assert.strictEqual(piped[1].op, '|');
  assert.strictEqual(lc.steps('echo $(date)'), null);
});

test('aloneArgv: a leading cd into this repo is allowed; a pipe or another tree is not', () => {
  const root = path.resolve(path.join(os.tmpdir(), 'some-repo'));
  const roots = new Set([root]);
  assert.deepStrictEqual(lc.aloneArgv(`cd ${JSON.stringify(root)} && npm test`, roots), { alone: true, argv: ['npm', 'test'] });
  assert.strictEqual(lc.aloneArgv('npm test | tee log', roots).alone, false);
  const other = path.resolve(path.join(os.tmpdir(), 'other-repo'));
  assert.deepStrictEqual(lc.aloneArgv(`cd ${JSON.stringify(other)} && npm test`, roots), { alone: false, reason: 'another tree' });
});

test('a slice with red, green and every gate is shown', () => {
  const repo = makeRepo();
  const r = lc.check({ rows: goodSlice(repo), session: SESSION, repo, gates: GATES });
  assert.strictEqual(r.commits.length, 1);
  const c = r.commits[0];
  assert.strictEqual(c.slice, 's1');
  assert.strictEqual(c.red.status, 'yes');
  assert.strictEqual(c.green.status, 'yes');
  assert.deepStrictEqual(c.gates.map((g) => g.status), ['yes', 'yes']);
  assert.strictEqual(c.shown, true);
});

test('no failing run before the first write: not shown', () => {
  const repo = makeRepo();
  const c = lc.check({ rows: goodSlice(repo, { red: false }), session: SESSION, repo, gates: GATES }).commits[0];
  assert.strictEqual(c.red.status, 'no run');
  assert.strictEqual(c.shown, false);
});

test('a green run through a pipe is not alone: not shown', () => {
  const repo = makeRepo();
  const c = lc.check({ rows: goodSlice(repo, { greenCommand: 'npm test | tee log' }), session: SESSION, repo, gates: ['npm run lint'] }).commits[0];
  assert.strictEqual(c.green.status, 'not alone');
  assert.strictEqual(c.shown, false);
});

test('a gate that never ran: not shown', () => {
  const repo = makeRepo();
  const c = lc.check({ rows: goodSlice(repo), session: SESSION, repo, gates: [...GATES, 'npm run coverage'] }).commits[0];
  assert.strictEqual(c.gates[2].status, 'not run');
  assert.strictEqual(c.shown, false);
});

test('no gates configured: red and green decide, and the blind spots say so', () => {
  const repo = makeRepo();
  const r = lc.check({ rows: goodSlice(repo), session: SESSION, repo, gates: [] });
  assert.strictEqual(r.commits[0].shown, true);
  assert.ok(r.blind_spots.some((b) => b.startsWith('No gates are configured')));
});

test("another session's Slice commit is listed, never judged", () => {
  const repo = makeRepo();
  const rows = goodSlice(repo, { commitSession: 'sess-2' });
  const r = lc.check({ rows, session: SESSION, repo, gates: GATES });
  assert.strictEqual(r.commits.length, 0);
  assert.strictEqual(r.others.length, 1);
  assert.strictEqual(r.others[0].session, 'sess-2');
});

test('a write only under test/ needs no red run', () => {
  const repo = makeRepo();
  const rows = [run(0, 'ls', false)];
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'test', 'a.test.js'), '// t\n');
  rows.push(write(20, repo, 'test/a.test.js'));
  rows.push(run(30, 'npm test', false));
  commitAt(repo, 50, 'test: a', ['test/a.test.js'], 'Slice: s2\nTest: npm test');
  rows.push(run(51, 'git commit -F msg.txt', false));
  const c = lc.check({ rows, session: SESSION, repo, gates: [] }).commits[0];
  assert.strictEqual(c.red.status, 'n/a');
  assert.strictEqual(c.shown, true);
});

test('--pending judges the staged slice before its commit', () => {
  const repo = makeRepo();
  const rows = [run(0, 'ls', false), run(10, 'npm test', true)];
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'b.js'), 'module.exports = 2;\n');
  rows.push(write(20, repo, 'src/b.js'), run(30, 'npm test', false));
  git(repo, ['add', '--', 'src/b.js']);
  const r = lc.check({ rows, session: SESSION, repo, gates: [], pending: { test: 'npm test' } });
  assert.deepStrictEqual(r.pending.files, ['src/b.js']);
  assert.strictEqual(r.pending.shown, true);
});

test('the command line: --gate exits 0 when every slice is shown, 1 when one is not, 2 on a usage error', () => {
  const ok = makeRepo();
  const log1 = path.join(ok, 'events.jsonl');
  fs.writeFileSync(log1, goodSlice(ok).map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(ok, '.leopard.json'), JSON.stringify({ gates: GATES }));
  const quiet = { write() {} };
  assert.strictEqual(lc.main(['--session', SESSION, '--log', log1, '--repo', ok, '--no-transcripts', '--gate'], quiet), 0);

  const bad = makeRepo();
  const log2 = path.join(bad, 'events.jsonl');
  fs.writeFileSync(log2, goodSlice(bad, { red: false }).map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.strictEqual(lc.main(['--session', SESSION, '--log', log2, '--repo', bad, '--no-transcripts', '--gate'], quiet), 1);

  assert.strictEqual(lc.main(['--log', log2], quiet, quiet), 2);
});

test('loadConfig reads gates and test paths from .leopard.json, and --gate-command adds to them', () => {
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, '.leopard.json'), JSON.stringify({ gates: ['npm run lint'], testPaths: ['spec/'] }));
  const c = lc.loadConfig(repo, ['npm run build']);
  assert.deepStrictEqual(c.gates, ['npm run lint', 'npm run build']);
  assert.deepStrictEqual(c.testPaths, ['spec/']);
  const d = lc.loadConfig(makeRepo(), []);
  assert.deepStrictEqual(d.gates, []);
  assert.deepStrictEqual(d.testPaths, ['test/', 'tests/', '__tests__/']);
});
