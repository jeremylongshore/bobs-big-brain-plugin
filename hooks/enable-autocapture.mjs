#!/usr/bin/env node
/**
 * enable-autocapture.mjs — the CONSENT-GATED opt-in for the auto-capture hook (jfv.7).
 *
 * Auto-capture is OFF by default and is NOT a plugin-declared hook, so installing the
 * plugin never turns it on. THIS script is the only supported way to enable it — and
 * it makes you read exactly what it does, and does NOT do, and consent, first. Nothing
 * is auto-installed behind your back.
 *
 *   node hooks/enable-autocapture.mjs            # show the disclosure, then prompt for consent
 *   node hooks/enable-autocapture.mjs --i-consent# non-interactive enable (same disclosure printed)
 *   node hooks/enable-autocapture.mjs --off      # pause: remove the hook + the opt-in marker
 *   node hooks/enable-autocapture.mjs --off --purge  # pause AND delete local autocapture logs
 *   node hooks/enable-autocapture.mjs --status   # is it on? where are the logs?
 *
 * Add `--host codex` or `--host grok` to register the hook for that agent host
 * instead of Claude Code (default `--host claude`). Each host gets its own
 * user-level hook entry calling `node plugin-runtime/bootstrap.cjs capture --host <name>`:
 *
 *   claude  ~/.claude/settings.json          Stop        (unchanged from earlier releases)
 *   codex   $CODEX_HOME/hooks.json            SessionEnd  (timeout 3 s, Codex's maximum)
 *   grok    $GROK_HOME/hooks/governed-brain-autocapture.json  Stop (Grok's SessionEnd
 *           payload carries no transcript or message)
 *
 * The hook is never declared inside a plugin manifest: installing the plugin must
 * not enable it, and Codex's public directory excludes plugins with lifecycle hooks.
 * `--off` without `--host` removes every host's entry and the shared marker;
 * `--off --host X` removes only that host's entry.
 *
 * It edits ONLY your own per-host hook file (a backup is written first) and a
 * marker at ~/.teamkb/autocapture.enabled. It never touches the brain.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, copyFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const HOME = homedir();
const TEAMKB_HOME = process.env['TEAMKB_HOME']?.trim() || join(HOME, '.teamkb');
const MARKER = join(TEAMKB_HOME, 'autocapture.enabled');
const LOG_DIR = join(TEAMKB_HOME, 'autocapture-logs');
const SETTINGS = join(HOME, '.claude', 'settings.json');
const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = join(HOOKS_DIR, 'session-end-capture.mjs');
const HOOK_COMMAND = `node ${HOOK_SCRIPT}`;
const BOOTSTRAP = join(HOOKS_DIR, '..', 'plugin-runtime', 'bootstrap.cjs');

const argv = process.argv.slice(2);
const args = new Set(argv);
const hostIndex = argv.indexOf('--host');
const HOST_ARG = hostIndex === -1 ? '' : (argv[hostIndex + 1] ?? '').trim().toLowerCase();

/**
 * Per-host registration. `file` is the user-level hook file; `event` the hook
 * event; `entry` the handler object. Codex and Grok share the Claude hooks.json
 * shape (`hooks.<Event>[] = { matcher?, hooks: [handler] }`).
 */
const CODEX_HOME = process.env['CODEX_HOME']?.trim() || join(HOME, '.codex');
const GROK_HOME = process.env['GROK_HOME']?.trim() || join(HOME, '.grok');
/** Quote a path so the host's shell passes it literally ($, backticks and quotes included). */
const shellQuote = (path) =>
  process.platform === 'win32' ? `"${path}"` : `'${path.replace(/'/g, `'\\''`)}'`;
const captureCommand = (host) => `node ${shellQuote(BOOTSTRAP)} capture --host ${host}`;
/**
 * Ownership is recognised by the command's stable tail, not its absolute path, so
 * `--off` and `--status` still find a registration written from a checkout that has
 * since moved or been upgraded (and re-enabling replaces that stale entry).
 */
const ownsCapture = (host) => (cmd) =>
  typeof cmd === 'string' && new RegExp(`plugin-runtime[\\\\/]+bootstrap\\.cjs["']? capture --host ${host}$`).test(cmd);
const HOSTS = {
  claude: {
    file: SETTINGS,
    event: 'Stop',
    entry: { type: 'command', command: HOOK_COMMAND },
    owns: (cmd) =>
      cmd === HOOK_COMMAND ||
      ownsCapture('claude')(cmd) ||
      (typeof cmd === 'string' && /hooks[\\/]+session-end-capture\.mjs["']?$/.test(cmd)),
    ownsFile: false,
  },
  codex: {
    file: join(CODEX_HOME, 'hooks.json'),
    event: 'SessionEnd',
    entry: { type: 'command', command: captureCommand('codex'), timeout: 3 },
    owns: ownsCapture('codex'),
    ownsFile: false,
  },
  grok: {
    file: join(GROK_HOME, 'hooks', 'governed-brain-autocapture.json'),
    event: 'Stop',
    entry: { type: 'command', command: captureCommand('grok'), timeout: 5 },
    owns: ownsCapture('grok'),
    ownsFile: true,
  },
};
if (HOST_ARG && !(HOST_ARG in HOSTS)) {
  console.error(`Unknown --host "${HOST_ARG}". Supported: ${Object.keys(HOSTS).join(', ')}.`);
  console.error('Other hosts: see hooks/README.md for a hook snippet to add by hand.');
  process.exit(2);
}
const HOST = HOST_ARG || 'claude';

const DISCLOSURE = `
────────────────────────────────────────────────────────────────────────────
  Auto-capture for the governed team brain — what you are turning on
────────────────────────────────────────────────────────────────────────────
WHAT IT DOES
  When an agent session (Claude Code, Codex or Grok Build) ends on THIS machine,
  a background job reads that session's transcript (or, where the host provides
  no transcript, its final assistant message), distills AT MOST 5 durable, transferable learnings
  (decisions, patterns, gotchas, conventions), and PROPOSES them to the team
  brain's inbox. That's the same thing you'd do by hand with /brain-save — just
  automatic.

WHAT IT DOES **NOT** DO
  • It does NOT send your raw transcript to the team brain. The distiller is a
    headless Claude Code run, so — like any session — it sends what it reads to
    the model provider. Only the distilled proposals go to the brain.
  • It is told never to capture secrets, tokens, credentials, or PII, and the
    server's deterministic gate screens proposals as a backstop. Neither can
    guarantee detection of arbitrary sensitive content.
  • It writes NOTHING durable. Every proposal lands QUARANTINED and is governed
    by deterministic code + reviewed by an agent before anything is remembered.
    You are proposing; the brain disposes — with a hash-chained receipt.
  • It only runs in TEAM mode (TEAMKB_API_URL + your token set). No local brain.
  • It never blocks or slows your session — it runs detached in the background.

HOW TO SEE / PAUSE / PURGE
  • See what ran:   ${LOG_DIR}/  (per-session logs)
  • See proposals:  ask your admin (they review the inbox) — yours are tagged to your token
  • PAUSE anytime:  node hooks/enable-autocapture.mjs --off
  • PURGE logs:     node hooks/enable-autocapture.mjs --off --purge
  (Already-proposed items live in the team inbox; ask an admin to reject any you regret.)

WHY
  So the whole team's daily learnings flow into the ONE governed brain
  automatically — not just whoever remembers to /brain-save — while every write
  still passes deterministic governance + leaves a receipt. Cited recall,
  hash-chained receipts. You stay in control: it's opt-in, pausable, and
  transparent.
────────────────────────────────────────────────────────────────────────────
`;

/** Like readSettings, but a host-owned file that is not valid JSON yields null instead of exiting. */
function tryReadSettings(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readSettings(file = SETTINGS) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`Refusing to edit ${file} — it is not valid JSON. Fix it first.\n  ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

function writeSettings(obj, file = SETTINGS) {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) {
    copyFileSync(file, `${file}.autocapture-bak`);
  }
  writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
}

/** Is a registration of ours (current or from an older checkout path) present? */
function hookPresent(settings, host = HOSTS.claude, match = (cmd) => host.owns(cmd)) {
  const groups = settings?.hooks?.[host.event];
  if (!Array.isArray(groups)) return false;
  return groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => match(h?.command)));
}

function addHook(settings, host = HOSTS.claude) {
  if (typeof settings.hooks !== 'object' || settings.hooks === null) settings.hooks = {};
  // `??=` won't repair an event list that exists but isn't an array (corruption / a
  // different shape) — a later .push() would then throw. Coerce to an array first.
  if (!Array.isArray(settings.hooks[host.event])) settings.hooks[host.event] = [];
  const owned = settings.hooks[host.event].flatMap((g) =>
    Array.isArray(g?.hooks) ? g.hooks.filter((h) => host.owns(h?.command)) : [],
  );
  if (owned.length === 1 && owned[0].command === host.entry.command) return settings;
  // Any other registration of ours (older checkout path, duplicates) is replaced by exactly one.
  removeHook(settings, host);
  if (!Array.isArray(settings.hooks[host.event])) settings.hooks[host.event] = [];
  settings.hooks[host.event].push({ matcher: '', hooks: [{ ...host.entry }] });
  return settings;
}

function removeHook(settings, host = HOSTS.claude) {
  const groups = settings?.hooks?.[host.event];
  if (!Array.isArray(groups)) return settings;
  settings.hooks[host.event] = groups
    .map((g) =>
      Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !host.owns(h?.command)) } : g,
    )
    .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length > 0);
  if (settings.hooks[host.event].length === 0) delete settings.hooks[host.event];
  return settings;
}

/** Remove one host's registration; a file this script owns outright is deleted. */
/**
 * Returns true when the host is left without our hook. A file that is not valid JSON
 * is left untouched and reported (false), so one broken host file never stops the rest.
 */
function unregister(name) {
  const host = HOSTS[name];
  if (!existsSync(host.file)) return true;
  const settings = tryReadSettings(host.file);
  if (settings === null) {
    console.error(`Could not remove the ${name} hook: ${host.file} is not valid JSON. Fix or edit it by hand.`);
    return false;
  }
  if (!hookPresent(settings, host)) return true;
  const rest = removeHook(settings, host);
  // A file this script created is deleted only when nothing else is left in it.
  const empty = Object.keys(rest).every((k) => k === 'hooks') && Object.keys(rest.hooks ?? {}).length === 0;
  if (host.ownsFile && empty) rmSync(host.file, { force: true });
  else writeFileSync(host.file, JSON.stringify(rest, null, 2) + '\n');
  return true;
}

function purgeLogs() {
  if (!args.has('--purge') || !existsSync(LOG_DIR)) return;
  // Remove the whole logs dir in one call (handles any nested files/dirs safely).
  rmSync(LOG_DIR, { recursive: true, force: true });
  console.log(`Purged local autocapture logs in ${LOG_DIR}.`);
}

/** Is a distiller binary on PATH? Capture spawns it (default `claude`). */
function distillerAvailable() {
  const bin = process.env['TEAMKB_AUTOCAPTURE_DISTILLER']?.trim() || 'claude';
  if (bin.includes('/')) return existsSync(bin);
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : [''];
  return (process.env['PATH'] ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .some((dir) => dir && exts.some((ext) => existsSync(join(dir, bin + ext))));
}

function status() {
  const marker = existsSync(MARKER);
  const state = Object.fromEntries(
    Object.entries(HOSTS).map(([name, h]) => {
      const settings = tryReadSettings(h.file);
      return [name, settings === null ? 'unreadable' : hookPresent(settings, h) ? 'on' : 'off'];
    }),
  );
  const anyOn = Object.values(state).includes('on');
  console.log(`auto-capture: ${marker && anyOn ? 'ON' : 'OFF'}`);
  console.log(`  marker:   ${marker ? MARKER : '(none)'}`);
  for (const [name, h] of Object.entries(HOSTS)) {
    const line =
      state[name] === 'on'
        ? `registered in ${h.file} (${h.event})`
        : state[name] === 'unreadable'
          ? `unknown: ${h.file} is not valid JSON`
          : '(not registered)';
    console.log(`  ${name.padEnd(7)} ${line}`);
  }
  console.log(`  logs:     ${LOG_DIR}`);
}

async function confirm() {
  process.stdout.write(DISCLOSURE);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) =>
    rl.question('Type  I CONSENT  to enable auto-capture (anything else cancels): ', resolve),
  );
  rl.close();
  return String(answer).trim().toUpperCase() === 'I CONSENT';
}

// ── Dispatch ──────────────────────────────────────────────────────────────────
if (args.has('--status')) {
  status();
  process.exit(0);
}

if (args.has('--off')) {
  if (HOST_ARG) {
    const removed = unregister(HOST_ARG);
    purgeLogs();
    if (!removed) process.exit(1);
    console.log(`auto-capture hook removed for ${HOST_ARG}. Other hosts and the opt-in marker are unchanged.`);
    process.exit(0);
  }
  // The marker goes first: without it no host's hook captures anything, whatever happens below.
  if (existsSync(MARKER)) rmSync(MARKER, { force: true });
  const failed = Object.keys(HOSTS).filter((name) => !unregister(name));
  purgeLogs();
  if (failed.length > 0) {
    console.log(`auto-capture DISABLED (opt-in marker removed). Hook not removed for: ${failed.join(', ')} — see above.`);
    process.exit(1);
  }
  console.log('auto-capture DISABLED — every host hook + the opt-in marker are removed.');
  console.log('(Any already-proposed items are in the team inbox; ask an admin to reject any you regret.)');
  process.exit(0);
}

// Enable path — requires consent.
const consented = args.has('--i-consent') ? (process.stdout.write(DISCLOSURE), true) : await confirm();
if (!consented) {
  console.log('\nCancelled — auto-capture was NOT enabled. Nothing changed.');
  process.exit(0);
}
mkdirSync(TEAMKB_HOME, { recursive: true });
writeFileSync(MARKER, `enabled ${new Date().toISOString()}\n`, { mode: 0o600 });
chmodSync(MARKER, 0o600); // writeFileSync's mode only applies on CREATE; enforce 600 even if it pre-existed looser.
const host = HOSTS[HOST];
if (host.ownsFile) {
  // Our own file, but merge anyway: anything else someone put in it is kept.
  mkdirSync(dirname(host.file), { recursive: true });
  writeFileSync(host.file, JSON.stringify(addHook(readSettings(host.file), host), null, 2) + '\n');
} else {
  writeSettings(addHook(readSettings(host.file), host), host.file);
}
console.log(`\nauto-capture ENABLED for ${HOST}.`);
console.log(`  • ${host.event} hook registered in ${host.file}${host.ownsFile ? '' : ` (backup: ${host.file}.autocapture-bak)`}`);
if (HOST === 'grok' && hookPresent(tryReadSettings(SETTINGS) ?? {}, HOSTS.claude)) {
  console.log('  ! Grok Build also runs the Claude Code hook in ~/.claude/settings.json, so Grok turns now');
  console.log('    fire twice. Keep one: `--off --host grok` or `--off --host claude`.');
}
if (HOST === 'codex') {
  console.log('  • Codex skips hooks it has not trusted yet: review and trust it in Codex before relying on it.');
}
if (!distillerAvailable()) {
  console.log('  ! No distiller on PATH: capture launches `claude -p` (or $TEAMKB_AUTOCAPTURE_DISTILLER), so it');
  console.log('    will skip until Claude Code is installed or that variable names a compatible binary.');
}
console.log(`  • opt-in marker: ${MARKER}`);
console.log(`  • pause anytime: node ${HOOK_SCRIPT.replace(/session-end-capture\.mjs$/, 'enable-autocapture.mjs')} --off`);
console.log(`  Requires team mode (TEAMKB_API_URL + TEAMKB_API_TOKEN) to actually run — it no-ops otherwise.`);
process.exit(0);
