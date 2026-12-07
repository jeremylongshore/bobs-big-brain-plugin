/**
 * Per-host registration in hooks/enable-autocapture.mjs, run as a CLI in a scratch
 * HOME so no real host configuration is read or written. Covers the case where a
 * registration was written from a checkout that has since moved: --status and
 * --off must still recognise it, and re-enabling must replace it, not duplicate it.
 */
import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../hooks/enable-autocapture.mjs', import.meta.url));
const STALE = 'node "/old/checkout/plugin-runtime/bootstrap.cjs" capture --host codex';
const OTHER = 'echo unrelated';

function scratch(codexHooks?: string) {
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
    codexHooks ??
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
  return { run, commands, env, home };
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

  test('a malformed host file does not stop --off: marker and other hooks still go, exit 1', () => {
    const { run, env, home } = scratch('{ not json');
    const claudeSettings = join(home, '.claude', 'settings.json');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(claudeSettings, '{}');
    expect(run(['--i-consent']).status).toBe(0); // claude hook + marker
    expect(existsSync(join(env.TEAMKB_HOME, 'autocapture.enabled'))).toBe(true);
    const status = run(['--status']);
    expect(status.status).toBe(0);
    expect(status.stdout).toMatch(/codex\s+unknown: .* not valid JSON/);
    const off = run(['--off']);
    expect(off.status).toBe(1);
    expect(off.stderr).toMatch(/codex hook: .* not valid JSON/);
    expect(existsSync(join(env.TEAMKB_HOME, 'autocapture.enabled'))).toBe(false);
    expect(readFileSync(claudeSettings, 'utf8')).not.toContain('session-end-capture');
    expect(readFileSync(join(env.CODEX_HOME, 'hooks.json'), 'utf8')).toBe('{ not json');
  });

  test('--off --host grok leaves a file in its slot that holds no hook of ours', () => {
    const { run, env } = scratch();
    const grokFile = join(env.GROK_HOME, 'hooks', 'governed-brain-autocapture.json');
    mkdirSync(join(env.GROK_HOME, 'hooks'), { recursive: true });
    writeFileSync(grokFile, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: OTHER }] }] } }));
    expect(run(['--off', '--host', 'grok']).status).toBe(0);
    expect(existsSync(grokFile)).toBe(true);
  });

  test('a hand-added bootstrap capture entry counts as the Claude hook', () => {
    const { run, home } = scratch();
    mkdirSync(join(home, '.claude'), { recursive: true });
    const manual = 'node "/somewhere/plugin-runtime/bootstrap.cjs" capture --host claude';
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: manual }] }] } }),
    );
    expect(run(['--status']).stdout).toMatch(/claude\s+registered/);
    expect(run(['--off', '--host', 'claude']).status).toBe(0);
    expect(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')).not.toContain(manual);
  });

  test.each([
    'node "C:\\x\\plugin-runtime\\bootstrap.cjs" capture --host codex',
    'node "C:\\\\x\\\\plugin-runtime\\\\bootstrap.cjs" capture --host codex',
  ])('a Windows-path registration is recognised and removed: %s', (command) => {
    const { run, commands } = scratch(
      JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command }] }] } }),
    );
    expect(run(['--status']).stdout).toMatch(/codex\s+registered/);
    expect(run(['--off', '--host', 'codex']).status).toBe(0);
    expect(commands()).toEqual([]);
  });

  test('Grok enable and disable keep other hooks in the same file', () => {
    const { run, env } = scratch();
    const grokFile = join(env.GROK_HOME, 'hooks', 'governed-brain-autocapture.json');
    mkdirSync(join(env.GROK_HOME, 'hooks'), { recursive: true });
    writeFileSync(grokFile, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: OTHER }] }] } }));
    expect(run(['--host', 'grok', '--i-consent']).status).toBe(0);
    expect(readFileSync(grokFile, 'utf8')).toContain(OTHER);
    expect(readFileSync(grokFile, 'utf8')).toContain('capture --host grok');
    expect(run(['--off', '--host', 'grok']).status).toBe(0);
    expect(existsSync(grokFile)).toBe(true);
    expect(readFileSync(grokFile, 'utf8')).toContain(OTHER);
    expect(readFileSync(grokFile, 'utf8')).not.toContain('capture --host grok');
  });

  test.skipIf(process.platform === 'win32')(
    'the registered command passes a checkout path with shell metacharacters literally',
    () => {
      const { env } = scratch();
      const odd = join(mkdtempSync(join(tmpdir(), 'gsb-quote-')), "we$(touch PWNED)`x`'d");
      mkdirSync(join(odd, 'hooks'), { recursive: true });
      copyFileSync(SCRIPT, join(odd, 'hooks', 'enable-autocapture.mjs'));
      const out = spawnSync(process.execPath, [join(odd, 'hooks', 'enable-autocapture.mjs'), '--host', 'codex', '--i-consent'], {
        env,
        encoding: 'utf8',
        cwd: odd,
      });
      expect(out.status).toBe(0);
      const command: string = JSON.parse(readFileSync(join(env.CODEX_HOME, 'hooks.json'), 'utf8')).hooks.SessionEnd
        .flatMap((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command))
        .find((c: string) => c.endsWith('capture --host codex'));
      // Swap `node` for printf: the shell must hand the path through byte for byte.
      const echoed = spawnSync('sh', ['-c', command.replace(/^node /, "printf '%s\\n' ")], { cwd: odd, encoding: 'utf8' });
      expect(echoed.stdout.split('\n')[0]).toBe(join(odd, 'plugin-runtime', 'bootstrap.cjs'));
      expect(existsSync(join(odd, 'PWNED'))).toBe(false);
    },
  );

  test('re-enabling with both a current and a stale entry leaves exactly one', () => {
    const { run, commands } = scratch();
    expect(run(['--host', 'codex', '--i-consent']).status).toBe(0); // replaces the stale one
    const current = commands().find((c) => c.endsWith('capture --host codex'))!;
    const both = { hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: current }, { type: 'command', command: STALE }] }] } };
    const { run: run2, commands: commands2 } = scratch(JSON.stringify(both));
    expect(run2(['--host', 'codex', '--i-consent']).status).toBe(0);
    expect(commands2().filter((c) => c.endsWith('capture --host codex'))).toEqual([current]);
  });

  test('enabling Grok succeeds when ~/.claude/settings.json is not valid JSON', () => {
    const { run, home } = scratch();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{ broken');
    expect(run(['--host', 'grok', '--i-consent']).status).toBe(0);
  });
});
