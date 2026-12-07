/**
 * Per-host registration in hooks/enable-autocapture.mjs, run as a CLI in a scratch
 * HOME so no real host configuration is read or written. Covers the case where a
 * registration was written from a checkout that has since moved: --status and
 * --off must still recognise it, and re-enabling must replace it, not duplicate it.
 */
import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../hooks/enable-autocapture.mjs', import.meta.url));
const STALE = 'node "/old/checkout/plugin-runtime/bootstrap.cjs" capture --host codex';
const OTHER = 'echo unrelated';

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'gsb-enable-'));
  const home = join(dir, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    TEAMKB_HOME: join(dir, 'teamkb'),
    CODEX_HOME: codexHome,
    GROK_HOME: join(home, '.grok'),
  };
  const hooksFile = join(codexHome, 'hooks.json');
  writeFileSync(
    hooksFile,
    JSON.stringify({
      hooks: {
        SessionEnd: [
          { matcher: '', hooks: [{ type: 'command', command: STALE, timeout: 3 }] },
          { hooks: [{ type: 'command', command: OTHER }] },
        ],
      },
    }),
  );
  const run = (args: string[], input = '') =>
    spawnSync(process.execPath, [SCRIPT, ...args], { env, input, encoding: 'utf8', timeout: 20_000 });
  const commands = (): string[] =>
    (JSON.parse(readFileSync(hooksFile, 'utf8')).hooks?.SessionEnd ?? []).flatMap((g: { hooks: { command: string }[] }) =>
      g.hooks.map((h) => h.command),
    );
  return { run, commands, env };
}

describe('enable-autocapture per-host ownership', () => {
  test('--status recognises a registration written from an older checkout path', () => {
    const { run } = scratch();
    const out = run(['--status']);
    expect(out.status).toBe(0);
    expect(out.stdout).toMatch(/codex\s+registered/);
  });

  test('--off --host codex removes the stale entry and keeps unrelated hooks', () => {
    const { run, commands } = scratch();
    expect(run(['--off', '--host', 'codex']).status).toBe(0);
    expect(commands()).toEqual([OTHER]);
  });

  test('re-enabling replaces the stale entry with the current path, once', () => {
    const { run, commands, env } = scratch();
    expect(run(['--host', 'codex'], 'I CONSENT\n').status).toBe(0);
    expect(run(['--host', 'codex'], 'I CONSENT\n').status).toBe(0);
    const ours = commands().filter((c) => c.endsWith('capture --host codex'));
    expect(ours).toHaveLength(1);
    expect(ours[0]).not.toBe(STALE);
    expect(ours[0]).toContain(fileURLToPath(new URL('../plugin-runtime/bootstrap.cjs', import.meta.url)));
    expect(commands()).toContain(OTHER);
    expect(existsSync(join(env.TEAMKB_HOME, 'autocapture.enabled'))).toBe(true);
  });
});
