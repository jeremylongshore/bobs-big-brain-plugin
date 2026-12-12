// Rules of scripts/check-changed.sh, exercised through --files so no git state
// or test run is involved. Run: node --test scripts/check-changed.node-test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function decide(...files) {
  const run = spawnSync('bash', ['scripts/check-changed.sh', '--files', ...files], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.split('\n').map((l) => l.replace(/^check-changed: /, ''));
  return {
    verdict: lines.find((l) => l.startsWith('verdict:'))?.slice('verdict:'.length).trim(),
    reason: lines.find((l) => l.startsWith('reason:'))?.slice('reason:'.length).trim(),
    tests: lines.filter((l) => l.startsWith('tests:')).map((l) => l.slice('tests:'.length).trim()),
  };
}

test('documentation alone runs nothing', () => {
  const d = decide('README.md', 'CHANGELOG.md', '000-docs/001-note.md');
  assert.equal(d.verdict, 'none');
  assert.deepEqual(d.tests, []);
});

test('a source change runs the whole unit lane', () => {
  const d = decide('src/mode.ts');
  assert.equal(d.verdict, 'unit');
  assert.deepEqual(d.tests, [
    'pnpm exec vitest run',
    'node --test scripts/verify-anchors.test.mjs',
    'node --test scripts/recovery-cli.test.mjs smoke/check-lock.test.mjs',
  ]);
});

test('one non-documentation path beside documentation still runs the unit lane', () => {
  const d = decide('README.md', 'package.json');
  assert.equal(d.verdict, 'unit');
  assert.match(d.reason, /package\.json is not documentation/);
});

test('skill, manifest, bundle, workflow and nested markdown changes are not treated as documentation', () => {
  for (const f of [
    'skills/brain/SKILL.md',
    '.claude-plugin/plugin.json',
    'plugin-runtime/governed-brain.cjs',
    '.github/workflows/ci.yml',
    'onboarding/README.md',
    'scripts/check-changed.sh',
  ]) {
    assert.equal(decide(f).verdict, 'unit', f);
  }
});

test('the unit lane listed here is the one CI runs', () => {
  const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  for (const command of decide('src/mode.ts').tests.filter((c) => c.startsWith('node --test'))) {
    assert.ok(ci.includes(command), `ci.yml no longer runs: ${command}`);
  }
  assert.ok(ci.includes('npm run test:coverage'), 'ci.yml no longer runs the vitest suite');
});

test('an unknown argument is refused', () => {
  const run = spawnSync('bash', ['scripts/check-changed.sh', '--bogus'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(run.status, 2);
});

// Environment without any variable that binds git to a repository, so the
// fixture below is never confused with the repository this test runs from.
function unboundEnv(extra = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')),
  );
  return { ...env, ...extra };
}

test('a run started from a git hook does not hand the repository binding to the tests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-changed-hook-env-'));
  try {
    const git = (...args) => {
      const run = spawnSync(
        'git',
        ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args],
        { cwd: dir, encoding: 'utf8', env: unboundEnv() },
      );
      assert.equal(run.status, 0, run.stderr);
    };
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'smoke'));
    for (const f of [
      'scripts/verify-anchors.test.mjs',
      'scripts/recovery-cli.test.mjs',
      'smoke/check-lock.test.mjs',
    ]) {
      writeFileSync(join(dir, f), '');
    }
    cpSync(join(root, 'scripts/check-changed.sh'), join(dir, 'scripts/check-changed.sh'));
    writeFileSync(join(dir, '.gitignore'), 'bin/\nseen-env\n');
    // Stands in for pnpm: records the git variables each test command would inherit.
    writeFileSync(join(dir, 'bin/pnpm'), '#!/bin/sh\nenv | grep "^GIT_" >> "$SEEN_ENV"\nexit 0\n');
    chmodSync(join(dir, 'bin/pnpm'), 0o755);
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'fixture');
    writeFileSync(join(dir, 'changed.txt'), 'not documentation\n');
    const seen = join(dir, 'seen-env');
    writeFileSync(seen, '');

    const run = spawnSync('bash', ['scripts/check-changed.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: unboundEnv({
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        SEEN_ENV: seen,
        CHECK_CHANGED_BASE: 'HEAD',
        // What git exports to a hook in a linked worktree.
        GIT_DIR: join(dir, '.git'),
        GIT_WORK_TREE: dir,
        GIT_INDEX_FILE: join(dir, '.git/index'),
        GIT_PREFIX: '',
      }),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /verdict: unit/);
    assert.match(run.stdout, /check-changed: passed/);
    assert.equal(
      readFileSync(seen, 'utf8'),
      '',
      'test commands inherited git repository variables',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A scratch repository with real git state, for the cases --files cannot reach.
function scratchRepo(build) {
  const dir = mkdtempSync(join(tmpdir(), 'check-changed-listing-'));
  const git = (...args) => {
    const run = spawnSync(
      'git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd: dir, encoding: 'utf8', env: unboundEnv() },
    );
    assert.equal(run.status, 0, run.stderr);
  };
  try {
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, '000-docs'));
    cpSync(join(root, 'scripts/check-changed.sh'), join(dir, 'scripts/check-changed.sh'));
    writeFileSync(join(dir, 'tool.txt'), 'tracked\n');
    writeFileSync(join(dir, '000-docs/note.md'), 'tracked\n');
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'fixture');
    build(dir, git);
    const run = spawnSync('bash', ['scripts/check-changed.sh', '--print'], {
      cwd: dir,
      encoding: 'utf8',
      env: unboundEnv({ CHECK_CHANGED_BASE: 'HEAD' }),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a docs-only change in real git state runs nothing', () => {
  const out = scratchRepo((dir) => writeFileSync(join(dir, '000-docs/note.md'), 'edited\n'));
  assert.match(out, /verdict: none/);
});

test('a file moved into an ignored directory still counts as changed where it left', () => {
  const out = scratchRepo((dir, git) => git('mv', 'tool.txt', '000-docs/tool.txt'));
  assert.match(out, /verdict: unit/);
});

test('a git diff that fails is not read as no change', () => {
  const out = scratchRepo((dir, git) => {
    writeFileSync(join(dir, '000-docs/note.md'), 'edited\n');
    // A missing order file makes `git diff` exit 128.
    git('config', 'diff.orderFile', join(dir, 'no-such-order-file'));
  });
  assert.match(out, /verdict: unit/);
  assert.match(out, /git could not list the changed files/);
});

test('help works from a subdirectory', () => {
  const run = spawnSync('bash', ['check-changed.sh', '--help'], {
    cwd: join(root, 'scripts'),
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Usage:/);
});

// The pre-push hook itself: which pushes start the check.
function hookRuns(stdinLine) {
  const dir = mkdtempSync(join(tmpdir(), 'check-changed-hook-'));
  try {
    const hookDir = dirname(join(dir, '.githooks/pre-push'));
    mkdirSync(hookDir, { recursive: true });
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    cpSync(join(root, '.githooks/pre-push'), join(dir, '.githooks/pre-push'));
    // Stand-ins for everything the hook calls; only the check leaves a mark.
    writeFileSync(join(dir, 'scripts/check-changed.sh'), 'echo ran > check-ran\n');
    for (const helper of [join(hookDir, 'beads-hook'), join(dir, 'scripts/audit-harness')]) {
      writeFileSync(helper, '#!/usr/bin/env sh\ncat >/dev/null 2>&1 || true\n', { mode: 0o755 });
    }
    const run = spawnSync('sh', ['.githooks/pre-push', 'origin', 'https://example.invalid/repo.git'], {
      cwd: dir,
      input: stdinLine,
      encoding: 'utf8',
      env: unboundEnv(),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return existsSync(join(dir, 'check-ran'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sha = 'a'.repeat(40);
const zero = '0'.repeat(40);

test('the hook runs the check for a branch push, including `git push origin HEAD`', () => {
  assert.equal(hookRuns(`refs/heads/topic ${sha} refs/heads/topic ${zero}\n`), true);
  assert.equal(hookRuns(`HEAD ${sha} refs/heads/topic ${zero}\n`), true);
});

test('the hook skips main, tags, deletions and the beads data ref', () => {
  assert.equal(hookRuns(`refs/heads/main ${sha} refs/heads/main ${sha}\n`), false);
  assert.equal(hookRuns(`refs/tags/v1 ${sha} refs/tags/v1 ${zero}\n`), false);
  assert.equal(hookRuns(`(delete) ${zero} refs/heads/topic ${sha}\n`), false);
  assert.equal(hookRuns(`refs/dolt/data ${sha} refs/dolt/data ${sha}\n`), false);
});
