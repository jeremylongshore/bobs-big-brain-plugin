import { afterAll, beforeAll, expect, test } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

// Packs THIS repository exactly as `npm publish` would, then checks the result
// the way a stranger meets it: every runtime file an entry point loads must be
// in the tarball, and the documented `bootstrap.cjs govern` refusals must work
// from the unpacked package. Version 1.3.0 shipped without plugin-runtime/govern.cjs
// (bootstrap.cjs requires it), so `govern` crashed with MODULE_NOT_FOUND from
// every npm install; the synthetic fixture in package-inventory.test.ts could
// not see that, because it lists the expected files by hand.

const execute = promisify(execFile);
const source = fileURLToPath(new URL('..', import.meta.url));
let scratch = '';
let packed: string[] = [];
let unpacked = '';

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'gsb-published-runtime-'));
  for (const dir of ['home', 'cache', 'tmp', 'output', 'unpacked']) mkdirSync(join(scratch, dir));
  writeFileSync(join(scratch, 'user.npmrc'), '');
  writeFileSync(join(scratch, 'global.npmrc'), '');
  const { stdout } = await execute(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', join(scratch, 'output')],
    {
      cwd: source,
      env: {
        ...process.env,
        HOME: join(scratch, 'home'),
        TMPDIR: join(scratch, 'tmp'),
        npm_config_cache: join(scratch, 'cache'),
        npm_config_userconfig: join(scratch, 'user.npmrc'),
        npm_config_globalconfig: join(scratch, 'global.npmrc'),
        npm_config_update_notifier: 'false',
      },
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const parsed = JSON.parse(stdout);
  const pack: { filename: string; files: { path: string }[] } = (
    Array.isArray(parsed) ? parsed : Object.values(parsed)
  )[0];
  packed = pack.files.map((file) => file.path);
  unpacked = join(scratch, 'unpacked');
  const untar = spawnSync('tar', ['-xzf', join(scratch, 'output', pack.filename), '-C', unpacked]);
  expect(untar.status, String(untar.stderr)).toBe(0);
}, 150_000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

// Strip comments so JSDoc type imports (`@param {import('../src/x.js').T}`) are
// not mistaken for runtime loads. Line comments only count after whitespace or
// at line start, so a URL inside a string survives.
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

/** Package-relative paths a packed entry file loads at run time. */
function loadedBy(path: string): string[] {
  const text = code(readFileSync(join(source, path), 'utf8'));
  const dir = posix.dirname(path);
  const found = new Set<string>();
  const relative = /(?:require\(|import\(|\bfrom\s+)\s*['"](\.{1,2}\/[^'"]+)['"]/g;
  for (const m of text.matchAll(relative)) found.add(posix.normalize(posix.join(dir, m[1]!)));
  // Code files reached through a path join rather than a literal specifier
  // (runtime-created names such as the native install lock are not code).
  const runtimeJoin = /join\(\s*(?:__dirname|RUNTIME_DIR)\s*,\s*['"]([^'"/]+\.(?:c?js|mjs))['"]\s*\)/g;
  for (const m of text.matchAll(runtimeJoin)) found.add(posix.join(dir, m[1]!));
  const rootJoin = /join\(\s*PLUGIN_ROOT\s*,\s*['"]plugin-runtime['"]\s*,\s*['"]([^'"/]+\.(?:c?js|mjs))['"]\s*\)/g;
  for (const m of text.matchAll(rootJoin)) found.add(posix.join('plugin-runtime', m[1]!));
  return [...found];
}

test('every file a packed entry point loads is in the npm tarball', () => {
  const manifest: { bin: Record<string, string> } = JSON.parse(
    readFileSync(join(source, 'package.json'), 'utf8'),
  );
  const entries = packed.filter(
    (path) =>
      /^plugin-runtime\/[^/]+\.cjs$/.test(path) ||
      /^bin\/[^/]+\.mjs$/.test(path) ||
      Object.values(manifest.bin).includes(path),
  );
  // Guard the guard: the entry points the README documents are scanned.
  for (const path of ['plugin-runtime/bootstrap.cjs', 'bin/init.mjs', 'bin/review.mjs', 'bin/recovery.mjs']) {
    expect(entries).toContain(path);
  }
  const missing: string[] = [];
  for (const entry of entries) {
    for (const dependency of loadedBy(entry)) {
      if (!packed.includes(dependency)) missing.push(`${entry} -> ${dependency}`);
    }
  }
  expect(missing).toEqual([]);
  expect(loadedBy('plugin-runtime/bootstrap.cjs')).toEqual(
    expect.arrayContaining(['plugin-runtime/govern.cjs', 'plugin-runtime/governed-brain.cjs']),
  );
  expect(packed).toContain('plugin-runtime/govern.cjs');
});

function governFromTarball(env: Record<string, string | undefined>) {
  const home = join(scratch, 'govern-home');
  mkdirSync(home, { recursive: true });
  const base: Record<string, string> = {
    PATH: dirname(process.execPath),
    HOME: home,
    TEAMKB_BASE_PATH: join(home, 'brain'),
  };
  const merged = { ...base, ...env };
  for (const [key, value] of Object.entries(merged)) if (value === undefined) delete merged[key];
  return spawnSync(
    process.execPath,
    [join(unpacked, 'package', 'plugin-runtime', 'bootstrap.cjs'), 'govern'],
    { env: merged as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 20_000 },
  );
}

test('the packed `bootstrap.cjs govern` refuses without a tenant with exit 2, as documented', () => {
  const result = governFromTarball({});
  expect(result.stderr).not.toMatch(/Cannot find module/);
  expect(result.stderr).toMatch(/REFUSING — TEAMKB_TENANT_ID is not set/);
  expect(result.status).toBe(2);
});

test('the packed `bootstrap.cjs govern` refuses team mode with exit 2', () => {
  const result = governFromTarball({
    TEAMKB_TENANT_ID: 'acme',
    TEAMKB_API_URL: 'https://team.invalid',
  });
  expect(result.stderr).not.toMatch(/Cannot find module/);
  expect(result.stderr).toMatch(/REFUSING — team mode is configured/);
  expect(result.status).toBe(2);
});
