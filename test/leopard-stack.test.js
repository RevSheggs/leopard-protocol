// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Olusegun Oluwatosin Ayoade
'use strict';

// Tests for leopard-stack.js. Each builds a throwaway git repository in the system's temp folder.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'leopard-stack.js');
const TRAILERS = 'Slice: s1\nTest: node test/a.test.js';

const git = (repo, ...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function put(repo, files) {
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), body);
  }
}

function commit(repo, files, subject, trailers) {
  put(repo, files);
  git(repo, 'add', '--', ...Object.keys(files));
  git(repo, 'commit', '-q', '-m', subject, ...(trailers ? ['-m', trailers] : []));
}

/** A repo whose a.js says 1, tagged `base`. Its one gate, gate.js, passes. */
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leopard-stack-test-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  commit(repo, { 'a.js': 'module.exports = 1;\n', 'gate.js': '', '.leopard.json': '{"gates":["node gate.js"]}\n' }, 'base');
  git(repo, 'tag', 'base');
  return { repo, tree: path.join(dir, 'tree') };
}

function stack({ repo, tree }, ...more) {
  const r = spawnSync(process.execPath, [SCRIPT, '--base', 'base', '--tree', tree, '--json', ...more], { cwd: repo, encoding: 'utf8' });
  return { code: r.status, err: r.stderr, out: r.stdout ? JSON.parse(r.stdout) : null };
}

const wants = (n) => `if (require('../a.js') !== ${n}) process.exit(1);\n`;

test('a slice whose test fails before it and passes on it is shown', () => {
  const t = makeRepo();
  commit(t.repo, { 'a.js': 'module.exports = 2;\n', 'test/a.test.js': wants(2) }, 'feat: 2', TRAILERS);
  const r = stack(t);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(r.out.commits[0].red, 'failed first');
  assert.strictEqual(r.out.commits[0].green, 'passed');
  assert.deepStrictEqual(r.out.commits[0].gates, { 'node gate.js': 'passed' });
});

test('a test that passes without the change is not shown, and later commits still run', () => {
  const t = makeRepo();
  commit(t.repo, { 'a.js': 'module.exports = 2;\n', 'test/a.test.js': '' }, 'feat: weak test', TRAILERS);
  commit(t.repo, { 'a.js': 'module.exports = 3;\n', 'test/a.test.js': wants(3) }, 'feat: 3', TRAILERS);
  const r = stack(t);
  assert.strictEqual(r.code, 1);
  assert.deepStrictEqual(r.out.commits.map((c) => [c.red, c.shown]), [['passed without the change', false], ['failed first', true]]);
});

test('a failing gate, or a red commit, is not shown', () => {
  const t = makeRepo();
  commit(t.repo, { 'a.js': 'module.exports = 2;\n', 'gate.js': 'process.exit(1);\n', 'test/a.test.js': wants(9) }, 'feat: broken', TRAILERS);
  const c = stack(t).out.commits[0];
  assert.strictEqual(c.green, 'failed (1)');
  assert.strictEqual(c.gates['node gate.js'], 'failed (1)');
  assert.strictEqual(c.shown, false);
});

test('a commit with no trailer git can read is refused', () => {
  const t = makeRepo();
  commit(t.repo, { 'a.js': 'module.exports = 2;\n' }, 'feat: no trailers');
  const r = stack(t);
  assert.strictEqual(r.code, 1);
  assert.match(r.out.commits[0].why, /no Slice: trailer/);
});

test('a Test: line that is more than one command is refused', () => {
  const t = makeRepo();
  commit(t.repo, { 'a.js': 'module.exports = 2;\n', 'test/a.test.js': wants(2) }, 'feat: 2', 'Slice: s1\nTest: node test/a.test.js | tee log');
  const c = stack(t).out.commits[0];
  assert.match(c.why, /not one command/);
  assert.strictEqual(c.shown, false);
});

test('usage errors exit 2: no commits, the repository itself or a plain folder as the tree, an unknown revision', () => {
  const t = makeRepo();
  assert.strictEqual(stack(t).code, 2);
  commit(t.repo, { 'a.js': 'module.exports = 2;\n', 'test/a.test.js': wants(2) }, 'feat: 2', TRAILERS);
  assert.strictEqual(stack({ repo: t.repo, tree: t.repo }).code, 2);
  assert.strictEqual(stack(t, '--tip', 'no-such-rev').code, 2);
  assert.strictEqual(stack({ repo: t.repo, tree: fs.mkdtempSync(path.join(os.tmpdir(), 'leopard-plain-')) }).code, 2);
});
