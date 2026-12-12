// Rules of scripts/check-changed.sh, exercised through --files so no git state
// or test run is involved. Run: node --test scripts/check-changed.node-test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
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
