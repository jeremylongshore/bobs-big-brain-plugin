import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('..', import.meta.url));
const capture = require('../plugin-runtime/capture.cjs') as {
  normalizeHookPayload: (payload: unknown, host?: string) => {
    host: string;
    sessionId: string;
    transcriptPath: string;
    excerpt: string;
  };
  runCapture: (options: {
    argv?: string[];
    env?: Record<string, string | undefined>;
    raw?: string;
    spawnImpl?: (...args: unknown[]) => unknown;
  }) => Promise<string>;
};

/** One fixture per host, shaped after each host's documented session-end payload. */
const fixtures: Record<string, { host?: string; payload: Record<string, unknown> }> = {
  claude: {
    payload: {
      hook_event_name: 'Stop',
      session_id: 'S-1',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/w',
    },
  },
  codex: {
    host: 'codex',
    payload: { hook_event_name: 'SessionEnd', session_id: 'S-1', transcript_path: '/tmp/t.jsonl', cwd: '/w' },
  },
  grok: {
    payload: {
      hookEventName: 'stop',
      sessionId: 'S-1',
      cwd: '/w',
      workspaceRoot: '/w',
      lastAssistantMessage: 'We chose SOPS over pass because pass fails without a TTY.',
    },
  },
  cursor: {
    host: 'cursor',
    payload: { hook_event_name: 'sessionEnd', conversation_id: 'S-1', transcript_path: '/tmp/t.jsonl' },
  },
  copilot: {
    host: 'copilot',
    payload: { sessionId: 'S-1', timestamp: 1, cwd: '/w', transcriptPath: '/tmp/t.jsonl' },
  },
  hermes: {
    host: 'hermes',
    payload: { session_id: 'S-1', transcript_path: '/tmp/t.jsonl' },
  },
  cline: {
    payload: { clineVersion: '4', hookName: 'TaskComplete', taskId: 'S-1', transcriptPath: '/tmp/t.jsonl' },
  },
};

describe('normalizeHookPayload', () => {
  test.each(Object.entries(fixtures))('%s payload yields a session key and a source', (name, fixture) => {
    const session = capture.normalizeHookPayload(fixture.payload, fixture.host);
    expect(session.host).toBe(name);
    expect(session.sessionId).toMatch(/S-1/);
    expect(session.transcriptPath || session.excerpt).not.toBe('');
  });

  test('Claude keys stay byte-identical to the pre-1.3 hook', () => {
    expect(capture.normalizeHookPayload(fixtures.claude.payload).sessionId).toBe('S-1');
    const noId = capture.normalizeHookPayload({ hook_event_name: 'Stop', transcript_path: '/a/b c.jsonl' });
    // Same 31-multiplier hash the original hooks/session-end-capture.mjs used.
    let h = 0;
    for (const ch of '/a/b c.jsonl') h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0;
    expect(noId.sessionId).toBe(`transcript:${(h >>> 0).toString(16)}:_a_b_c.jsonl`);
  });

  test('other hosts are namespaced so hosts never share capture slots', () => {
    const a = capture.normalizeHookPayload(fixtures.codex.payload, 'codex').sessionId;
    const b = capture.normalizeHookPayload(fixtures.cursor.payload, 'cursor').sessionId;
    expect(a).toBe('codex:S-1');
    expect(b).toBe('cursor:S-1');
  });

  test('excerpt-only turns get distinct keys per message', () => {
    const one = capture.normalizeHookPayload({ sessionId: 'S', lastAssistantMessage: 'first' });
    const two = capture.normalizeHookPayload({ sessionId: 'S', lastAssistantMessage: 'second' });
    expect(one.sessionId).not.toBe(two.sessionId);
    expect(one.sessionId.startsWith('grok:S:turn:')).toBe(true);
  });

  test('a very long session id keeps its turn suffix', () => {
    const one = capture.normalizeHookPayload({ sessionId: 'x'.repeat(500), lastAssistantMessage: 'a' });
    const two = capture.normalizeHookPayload({ sessionId: 'x'.repeat(500), lastAssistantMessage: 'b' });
    expect(one.sessionId).toMatch(/:turn:[0-9a-f]{12}$/);
    expect(one.sessionId).not.toBe(two.sessionId);
  });

  test('an unknown --host value falls back to inference', () => {
    expect(capture.normalizeHookPayload(fixtures.claude.payload, 'nonsense').host).toBe('claude');
  });

  test('garbage payloads normalise to an empty session', () => {
    expect(capture.normalizeHookPayload(null).sessionId).toBe('');
    expect(capture.normalizeHookPayload({ sessionId: 42 }).sessionId).toBe('');
  });
});

describe('runCapture guards and launch', () => {
  let home: string;
  let env: Record<string, string>;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'bbb-capture-'));
    env = { HOME: home, TEAMKB_HOME: home, TEAMKB_API_URL: 'http://brain.test', TEAMKB_API_TOKEN: 't' };
    writeFileSync(join(home, 'autocapture.enabled'), '');
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test('no marker → skipped, nothing spawned', async () => {
    rmSync(join(home, 'autocapture.enabled'));
    let spawned = false;
    const reason = await capture.runCapture({ env, raw: '{}', spawnImpl: () => (spawned = true) });
    expect(reason).toMatch(/not enabled/);
    expect(spawned).toBe(false);
  });

  test('local mode → skipped (autocapture is a team feature)', async () => {
    delete (env as Record<string, string | undefined>).TEAMKB_API_URL;
    expect(await capture.runCapture({ env, raw: '{}' })).toMatch(/team mode not configured/);
  });

  test('recursive child → skipped', async () => {
    expect(await capture.runCapture({ env: { ...env, TEAMKB_AUTOCAPTURE_CHILD: '1' }, raw: '{}' })).toBe(
      'recursive child',
    );
  });

  test('applicant-custody project sessions are never distilled', async () => {
    const cases = [
      { cwd: '/srv/x/catalyst-onboarding-v2' },
      { transcript_path: '/h/.claude/projects/-h-000-projects-catalyst-onboarding-v2/s.jsonl' },
      { workspaceRoots: ['/w/other', '/w/catalyst-onboarding-v2/.claude/worktrees/agent-1'] },
      { cwd: '/w/solution-catalyst-discord' },
    ];
    for (const extra of cases) {
      let spawned = false;
      const reason = await capture.runCapture({
        env,
        cwd: '/w/neutral',
        raw: JSON.stringify({ ...fixtures.grok.payload, ...extra }),
        spawnImpl: () => {
          spawned = true;
          return { unref() {}, on() {} };
        },
      });
      expect(reason).toMatch(/custody-excluded project/);
      expect(spawned).toBe(false);
    }
  });

  test('the process directory alone excludes a custody project', async () => {
    const reason = await capture.runCapture({ env, cwd: '/w/catalyst-onboarding', raw: JSON.stringify(fixtures.grok.payload) });
    expect(reason).toMatch(/custody-excluded project \(catalyst-onboarding\)/);
  });

  test('TEAMKB_CAPTURE_EXCLUDE adds markers but cannot remove the defaults', () => {
    const e = { ...env, TEAMKB_CAPTURE_EXCLUDE: 'client-x, ' };
    expect(capture.custodyExclusion({ cwd: '/w/client-x' }, e, '/w')).toBe('client-x');
    expect(capture.custodyExclusion({ cwd: '/w/catalyst-onboarding-v2' }, e, '/w')).toBe('catalyst-onboarding');
    expect(capture.custodyExclusion({ cwd: '/w/intent-os' }, e, '/w')).toBe('');
  });

  test('non-JSON payload → skipped', async () => {
    expect(await capture.runCapture({ env, raw: 'not json' })).toMatch(/not JSON/);
  });

  test('excerpt payload → owner-only excerpt file and a detached distiller', async () => {
    const calls: unknown[][] = [];
    const reason = await capture.runCapture({
      env,
      raw: JSON.stringify(fixtures.grok.payload),
      spawnImpl: (...args: unknown[]) => {
        calls.push(args);
        return { unref() {}, on() {} };
      },
    });
    expect(reason).toBe('');
    expect(calls).toHaveLength(1);
    const [bin, args, opts] = calls[0] as [string, string[], { detached: boolean; env: Record<string, string> }];
    expect(bin).toBe('claude');
    expect(opts.detached).toBe(true);
    expect(opts.env.TEAMKB_AUTOCAPTURE_CHILD).toBe('1');
    const prompt = args[1];
    const excerptPath = /at: (\S+\.excerpt\.txt)/.exec(prompt)?.[1] ?? '';
    expect(readFileSync(excerptPath, 'utf8')).toBe(fixtures.grok.payload.lastAssistantMessage);
    expect(statSync(excerptPath).mode & 0o777).toBe(0o600);
    expect(prompt).toContain('grok:S-1:turn:');
    // The token never appears in argv; tools are restricted by flags, not by the prompt.
    expect(args.join(' ')).not.toContain('"t"');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual(['--tools', 'Read']);
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,mcp__governed-brain__brain_capture');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
    expect(config.mcpServers['governed-brain'].env.TEAMKB_API_TOKEN).toBe('${TEAMKB_API_TOKEN}');
    expect(opts.env.TEAMKB_API_TOKEN).toBe('t');
  });

  test('payload with neither transcript nor excerpt → skipped', async () => {
    const reason = await capture.runCapture({ env, raw: JSON.stringify({ sessionId: 'S' }) });
    expect(reason).toMatch(/no readable transcript/);
  });
});

describe('bootstrap.cjs capture (CLI)', () => {
  test('returns without waiting for a distiller that runs for ten seconds', () => {
    const home = mkdtempSync(join(tmpdir(), 'bbb-capture-cli-'));
    try {
      writeFileSync(join(home, 'autocapture.enabled'), '');
      const slow = join(home, 'slow-distiller');
      writeFileSync(slow, '#!/bin/sh\nsleep 10\n');
      chmodSync(slow, 0o755);
      const started = Date.now();
      const result = spawnSync(process.execPath, [join(root, 'plugin-runtime/bootstrap.cjs'), 'capture', '--host', 'codex'], {
        input: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'S', last_assistant_message: 'x' }),
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TEAMKB_HOME: home,
          TEAMKB_API_URL: 'http://brain.test',
          TEAMKB_API_TOKEN: 't',
          TEAMKB_AUTOCAPTURE_DISTILLER: slow,
          TEAMKB_AUTOCAPTURE_DEBUG: '1',
        },
        encoding: 'utf8',
      });
      const elapsed = Date.now() - started;
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      // With closed stdin this measured ~100 ms locally. The bound only proves the
      // entry never waits for the detached distiller and survives a loaded CI
      // runner; Codex's SessionEnd budget needs a live host smoke.
      expect(elapsed).toBeLessThan(5000);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('exits 0 with a debug reason when not enabled', () => {
    const home = mkdtempSync(join(tmpdir(), 'bbb-capture-cli-'));
    try {
      const result = spawnSync(process.execPath, [join(root, 'plugin-runtime/bootstrap.cjs'), 'capture'], {
        input: '{}',
        env: { PATH: process.env.PATH, HOME: home, TEAMKB_HOME: home, TEAMKB_AUTOCAPTURE_DEBUG: '1' },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toMatch(/not enabled/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('--check reports whether capture would run, without reading stdin or writing', () => {
    const home = mkdtempSync(join(tmpdir(), 'bbb-capture-check-'));
    const check = (extra: Record<string, string>) =>
      spawnSync(process.execPath, [join(root, 'plugin-runtime/bootstrap.cjs'), 'capture', '--host', 'hermes', '--check'], {
        env: { PATH: process.env.PATH, HOME: home, TEAMKB_HOME: home, ...extra },
        encoding: 'utf8',
        timeout: 10_000,
      }).status;
    try {
      const team = { TEAMKB_API_URL: 'http://brain.test', TEAMKB_API_TOKEN: 't' };
      expect(check({})).toBe(1); // no consent marker
      expect(check(team)).toBe(1); // team mode but no consent
      writeFileSync(join(home, 'autocapture.enabled'), '');
      expect(check({})).toBe(1); // consent but local mode
      expect(check(team)).toBe(0); // consent + team mode
      expect(check({ ...team, TEAMKB_AUTOCAPTURE_CHILD: '1' })).toBe(1); // recursive child
      expect(existsSync(join(home, 'autocapture-logs'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

