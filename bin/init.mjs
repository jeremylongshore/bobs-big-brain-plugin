#!/usr/bin/env node
/**
 * governed-second-brain init — build a local governed brain from a folder, then
 * tell you how to wire it into Claude Code / Cowork.
 *
 * Usage:
 *   governed-second-brain init <folder> [--index-only] [--yes] [--clean]
 *                                       [--base <dir>] [--tenant <id>]
 *                                       [--scope user|project|local] [--no-register]
 *
 *   --index-only   Build with ZERO LLM egress: capture your files → govern
 *                  (deterministic dedupe/policy/promote) → qmd index. No generative-model calls; provisioning and optional local
 *                  retrieval services have separate requirements. Full mode
 *                  already drives ICO with ICO_PROVIDER=deepseek and requires
 *                  DEEPSEEK_API_KEY; file content is sent to that provider.
 *   --yes          Skip the consent prompt. Required whenever stdin is not a
 *                  terminal (both modes); without it init exits non-zero.
 *   --clean        Retain the old brain in a sibling backup, then rebuild fresh.
 *   --base <dir>   Brain location (default ~/.teamkb). Must be under $HOME.
 *   --tenant <id>  Tenant/namespace (default: TEAMKB_TENANT_ID, then the tenant
 *                  recorded in the brain's local.json, else "local"). A
 *                  non-default tenant is recorded there.
 *
 * This is a self-contained driver: it builds the brain by driving the plugin's
 * own bundled MCP server (the exact runtime you'll run day-to-day), so what the
 * installer exercises is what you ship.
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { homedir } from 'node:os';
import { join, resolve, relative, dirname, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, statSync, readdirSync, mkdirSync, copyFileSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { validateBrainTarget, revalidateBrainTarget } from './installer-paths.mjs';
import { prepareCleanBrain } from './installer-cleanup.mjs';
import { installerChildEnv, effectiveInstallerEnv, assertLocalInstallerMode, resolveInstallerTenant, recordLocalTenant, selectedQmdEnvironment, qmdAvailabilityOutcome, shellQuote, mcpRegistrationArgs } from './installer-runtime.mjs';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = join(PLUGIN_ROOT, 'plugin-runtime', 'governed-brain.cjs');
const require = createRequire(import.meta.url);
const BOOTSTRAP = join(PLUGIN_ROOT, 'plugin-runtime', 'bootstrap.cjs');
const bootstrap = require(BOOTSTRAP);
const QMD_HELPER = join(PLUGIN_ROOT, 'plugin-runtime', 'qmd-command.cjs');
const TEXT_EXT = new Set(['.md', '.markdown', '.txt', '.mdx']);

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
};
const log = (...a) => console.log(...a);
const die = (msg) => { console.error(C.red(`✗ ${msg}`)); process.exit(1); };

function parseArgs(argv) {
  const a = { _: [], help: false, indexOnly: false, yes: false, clean: false, register: true, scope: 'user',
    base: join(homedir(), '.teamkb'), tenant: undefined };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--help' || t === '-h') a.help = true;
    else if (t === '--index-only') a.indexOnly = true;
    else if (t === '--yes' || t === '-y') a.yes = true;
    else if (t === '--clean') a.clean = true;
    else if (t === '--base') a.base = resolve(argv[++i]);
    else if (t === '--tenant') a.tenant = argv[++i];
    else if (t === '--scope') a.scope = argv[++i];
    else if (t === '--no-register') a.register = false;
    else if (t === '--resume') {/* additive is the default; no-op */}
    // An unknown option must not become the folder to index (`init --hepl` would
    // otherwise try to build a brain from a directory named "--hepl").
    else if (t.startsWith('-')) die(`unknown option ${t} (see --help)`);
    else a._.push(t);
  }
  return a;
}

function walkTextFiles(root) {
  const out = [];
  const visit = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.') || name === 'node_modules') continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) visit(p);
      else if (TEXT_EXT.has(extname(name).toLowerCase()) && st.size > 0 && st.size < 1_000_000) out.push(p);
    }
  };
  visit(root);
  return out;
}

// Resolves false when stdin ends before an answer: an EOF used to leave the
// question pending, so the process drained its event loop and exited 0 having
// built nothing.
async function confirm(question) {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const ans = await new Promise((resolve) => {
      rl.once('close', () => resolve(null));
      rl.question(`${question} ${C.dim('[y/N]')} `).then(resolve, () => resolve(null));
    });
    const normalized = (ans ?? '').trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  } finally {
    rl.close();
  }
}

async function preflight(folder, args, fileCount) {
  log('');
  log(C.bold("  Bob's Big Brain — pre-flight"));
  log('  ' + C.dim('─'.repeat(58)));
  log(`  Mode        ${args.indexOnly ? C.green('index-only (no LLM egress)') : C.yellow('full compile (sends file text to DeepSeek)')}`);
  log(`  Source      ${folder}  ${C.dim(`(${fileCount} text file${fileCount === 1 ? '' : 's'})`)}`);
  log(`  Brain       ${args.base}  ${C.dim(`(tenant: ${args.tenant}${args.tenantSource === 'local.json' ? ', from local.json' : args.tenantSource === 'env' ? ', from TEAMKB_TENANT_ID' : ''})`)}`);
  log(`  qmd index   ${qmdIndexPath(args)}  ${C.dim('(derived, tenant-scoped)')}`);
  log('');
  log('  This will:');
  log(`    • ${C.bold('read')} every text file (.md/.txt/.mdx) under the source folder`);
  log(`    • ${C.bold('run local tools')} on your machine (the bundled govern kernel + qmd)`);
  log(`    • ${C.bold('write')} a governed brain (SQLite + JSONL audit + qmd index) under ${args.base}`);
  if (args.clean) {
    log(`    • ${C.bold('retain')} the existing brain in a recoverable sibling backup, then start fresh`);
    log('      --clean does not reclaim disk space; existing-brain cleanup requires Linux and /usr/bin/python3.');
  }
  if (args.indexOnly) {
    log(`    • ${C.green('send NOTHING over the network')} — index-only is fully local`);
  } else {
    log(`    • ${C.yellow('SEND your file text to DeepSeek')} (ICO compile derives knowledge) — this egresses`);
  }
  log('');
  if (args.yes) return true;
  // No terminal to ask: refuse loudly instead of reading an answer that never comes.
  if (!stdin.isTTY) {
    die('consent is required and stdin is not a terminal, so nothing was built.\n' +
      '    Re-run with --yes to accept the plan above non-interactively.');
  }
  return confirm('  Proceed?');
}

// Reuse the import-inert bootstrap's lockfile-pinned provisioner. Its native
// prefix is separate from any explicitly declared owned qmd artifact.
function ensureNativeDep() {
  bootstrap.provisionNativeDependencies();
}

async function checkQmd(args) {
  const deadline = Date.now() + 5_000;
  const { checkLocalQmd } = require(QMD_HELPER);
  const checked = await checkLocalQmd({
    tenantId: args.tenant, basePath: args.base, exportDir: join(args.base, 'kb-export'),
  }, deadline);
  const outcome = qmdAvailabilityOutcome(checked);
  args.qmdEnvironment = outcome.available
    ? selectedQmdEnvironment(checked.provenance, dirname(RUNTIME)) : {};
  if (outcome.available) {
    log(C.dim(`  qmd (${checked.provenance?.source ?? 'selected'}): ${outcome.version}`));
    return true;
  }
  log(C.yellow(`  ⚠ Selected qmd is unavailable: ${outcome.reason}`));
  log(C.yellow('    Capture/govern/audit can continue; native FTS may provide partial retrieval.'));
  return false;
}

function qmdIndexPath(args) {
  return join(args.base, 'qmd-index', args.tenant);
}

async function buildBrain(folder, files, args) {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [BOOTSTRAP],
    env: installerChildEnv(args),
  });
  const client = new Client({ name: 'gsb-installer', version: '0.1.0' }, { capabilities: {} });
  await client.connect(transport);
  const text = (r) => { try { return JSON.parse(r.content?.[0]?.text ?? '{}'); } catch { return {}; } };

  log('');
  log(C.bold(`  Capturing ${files.length} file${files.length === 1 ? '' : 's'} → governing…`));
  let captured = 0;
  for (const f of files) {
    const rel = relative(folder, f) || f;
    const content = readFileSync(f, 'utf8').slice(0, 200_000);
    const r = text(await client.callTool({
      name: 'brain_capture',
      arguments: { title: rel, content, category: 'reference', filePaths: [f] },
    }));
    if (r.ok) captured++;
    stdout.write(`\r  ${C.dim(`captured ${captured}/${files.length}`)}   `);
  }
  log('');
  const gov = text(await client.callTool({ name: 'brain_govern', arguments: {} }));
  const st = text(await client.callTool({ name: 'brain_status', arguments: {} }));
  await client.close();
  return { captured, gov, status: st };
}

// Resolve the ICO CLI: local sibling checkout first (built), then `ico` on PATH,
// then npx. Full-compile drives it with ICO_PROVIDER=deepseek.
function resolveIco() {
  const sibling = resolve(PLUGIN_ROOT, '..', 'bobs-big-brain-compiler', 'packages', 'cli', 'dist', 'index.js');
  if (process.env.GSB_ICO_CLI && existsSync(process.env.GSB_ICO_CLI)) {
    return { cmd: 'node', base: [process.env.GSB_ICO_CLI], label: process.env.GSB_ICO_CLI };
  }
  if (existsSync(sibling)) return { cmd: 'node', base: [sibling], label: '../bobs-big-brain-compiler (local)' };
  try {
    execFileSync('ico', ['--version'], { stdio: 'ignore' });
    return { cmd: 'ico', base: [], label: 'ico (PATH)' };
  } catch {
    return { cmd: 'npx', base: ['-y', 'intentional-cognition-os@^1.14.0'], label: 'npx intentional-cognition-os@^1.14.0' };
  }
}

// Full-compile path: ICO derives knowledge from the folder (6 passes, on DeepSeek),
// emits the spool, and brain_govern (the same in-process runtime) governs it.
async function fullCompile(folder, args) {
  const ico = resolveIco();
  // Preserve prior compiler state; reserve a new empty workspace for this run.
  mkdirSync(args.base, { recursive: true });
  const ws = mkdtempSync(join(args.base, 'ico-workspace-'));
  const icoEnv = { ...process.env, ICO_PROVIDER: 'deepseek' }; // DEEPSEEK_API_KEY already in env
  const run = (a, opts = {}) =>
    execFileSync(ico.cmd, [...ico.base, ...a], { stdio: ['ignore', 'ignore', 'inherit'], env: icoEnv, ...opts });

  log('');
  log(C.dim(`  ICO via ${ico.label} — provider: deepseek`));
  log(C.dim(`  Compiler workspace retained at ${ws}`));
  log(C.dim('  ico init…'));
  run(['init', basename(ws), '--path', dirname(ws)]);
  log(C.dim('  ico mount + ingest…'));
  run(['--workspace', ws, 'mount', 'add', 'corpus', folder]);
  run(['--workspace', ws, 'ingest', folder, '--yes']);
  log(C.yellow('  ico compile all (6 passes — sending content to DeepSeek)…'));
  run(['--workspace', ws, 'compile', 'all'], { stdio: ['ignore', 'inherit', 'inherit'] });
  log(C.dim('  ico spool emit…'));
  // An explicit --out: ICO 1.23 and later default to ${TEAMKB_BASE_PATH:-~/.teamkb}/spool,
  // which is not this workspace (and not a custom --base), so the copy below found nothing.
  const wsSpool = join(ws, 'spool');
  run(['--workspace', ws, 'spool', 'emit', '--scope', 'all', '--tenant', args.tenant, '--out', wsSpool]);

  // Hand the compiled spool (and each manifest, which carries the file hash and
  // batch receipt) to the brain's spool dir, then govern via the bundled MCP server.
  const brainSpool = join(args.base, 'spool');
  mkdirSync(brainSpool, { recursive: true });
  // Keep the compiler's publication order: every manifest first, then each body,
  // and each file appears whole (temp copy + rename), so a govern pass running
  // at the same time never reads a body without its manifest or a half-copied file.
  const publish = (f) => {
    const temporary = join(brainSpool, `.${f}.${process.pid}.tmp`);
    copyFileSync(join(wsSpool, f), temporary);
    renameSync(temporary, join(brainSpool, f));
  };
  let moved = 0;
  if (existsSync(wsSpool)) {
    const names = readdirSync(wsSpool).filter((f) => f.startsWith('spool-')).sort();
    for (const f of names) if (f.endsWith('.jsonl.manifest.json')) publish(f);
    for (const f of names) {
      if (f.endsWith('.jsonl')) {
        publish(f);
        moved++;
      }
    }
  }
  if (moved === 0) die('ICO compile produced no spool — nothing to govern (see the compile output above).');

  const transport = new StdioClientTransport({
    command: 'node',
    args: [BOOTSTRAP],
    env: installerChildEnv(args),
  });
  const client = new Client({ name: 'gsb-installer', version: '0.1.0' }, { capabilities: {} });
  await client.connect(transport);
  const text = (r) => {
    try {
      return JSON.parse(r.content?.[0]?.text ?? '{}');
    } catch {
      return {};
    }
  };
  log(C.bold('  Governing the compiled spool…'));
  const gov = text(await client.callTool({ name: 'brain_govern', arguments: {} }));
  const status = text(await client.callTool({ name: 'brain_status', arguments: {} }));
  await client.close();
  return { captured: gov.ingested ?? 0, gov, status };
}

function hasClaude() {
  try { execFileSync('claude', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

// Register the bundled server with Claude Code via the official CLI. Idempotent:
// drop any prior registration at this scope, then add fresh with absolute paths
// (so the server resolves its vendored native dep + the brain we just built).
function registerMcp(args) {
  try { execFileSync('claude', ['mcp', 'remove', 'governed-brain', '-s', args.scope], { stdio: 'ignore' }); } catch {}
  try {
    execFileSync('claude', mcpRegistrationArgs(args, BOOTSTRAP), { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

function printNextSteps(args, qmdOk, registered) {
  log('');
  log('  ' + C.green('✓ Brain built.') + ` ${C.dim(args.base)}`);
  log('  ' + C.dim(`qmd index: ${qmdIndexPath(args)}`));
  log('  ' + C.dim('─'.repeat(58)));
  if (registered) {
    log('  ' + C.green(`✓ MCP server 'governed-brain' registered with Claude Code`) + C.dim(` (scope: ${args.scope})`));
    log('  ' + C.dim('Start a new Claude Code session to load it.'));
    log('');
    log('  For the /brain and /brain-save skills too, install the full plugin:');
    log(C.cyan('    claude plugin marketplace add jeremylongshore/bobs-big-brain-plugin'));
    log(C.cyan('    claude plugin install governed-second-brain'));
  } else {
    log('  ' + C.yellow('Register the MCP server with Claude Code:'));
    log(C.cyan(`    claude ${mcpRegistrationArgs(args, BOOTSTRAP).map(shellQuote).join(' ')}`));
  }
  log('');
  log(C.bold('  Then try'));
  log(`    /brain ${C.dim('"<a few keywords from your notes>"')}        ${C.dim('→ a qmd://-cited answer')}`);
  log(`    /brain-save ${C.dim('"<a fact worth keeping>"')}            ${C.dim('→ governed capture + receipt')}`);
  if (!qmdOk) log('  ' + C.yellow('(repair the selected qmd configuration; native FTS alone may provide partial retrieval)'));
  log('');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args._[0] !== 'init' || !args._[1]) {
    log('Usage: governed-second-brain init <folder> [--index-only] [--yes] [--clean] [--base <dir>] [--tenant <id>] [--scope user|project|local] [--no-register]');
    process.exit(args.help || args._[0] !== 'init' ? 0 : 1);
  }
  const target = validateBrainTarget({
    home: homedir(), base: args.base, inputFolder: args._[1], clean: args.clean,
  });
  const folder = target.inputFolder;
  args.base = target.basePath;
  // --tenant, then TEAMKB_TENANT_ID (the runtime's own precedence), then the
  // tenant this brain already records, then "local".
  try {
    ({ tenant: args.tenant, source: args.tenantSource, recorded: args.recordedTenant } = resolveInstallerTenant(args));
  } catch (e) {
    die(e instanceof Error ? e.message : String(e));
  }
  assertLocalInstallerMode(effectiveInstallerEnv(args), bootstrap);
  if (!existsSync(RUNTIME)) die(`bundled runtime missing at ${RUNTIME} — run "pnpm build" in the plugin repo first.`);

  // Full compile mode egresses to DeepSeek — require the key up front (fail fast, before consent).
  if (!args.indexOnly && !process.env.DEEPSEEK_API_KEY) {
    die(
      'full compile mode sends your file text to DeepSeek and needs DEEPSEEK_API_KEY.\n' +
        '    export DEEPSEEK_API_KEY=…   — or use --index-only for the zero-egress path.',
    );
  }

  const files = walkTextFiles(folder);
  if (files.length === 0) die(`no .md/.txt/.mdx files found under ${folder}`);

  if (!(await preflight(folder, args, files.length))) {
    die('aborted: consent was declined, so nothing was built. Answer y, or pass --yes to proceed non-interactively.');
  }

  // Local tool execution follows consent, before cleanup/provisioning/capture.
  const qmdOk = await checkQmd(args);

  // Recheck after consent/availability. Existing-brain cleanup uses held
  // directory handles and retains old data; never recurse through a pathname.
  const currentTarget = revalidateBrainTarget(target);
  if (args.clean) {
    const cleaned = prepareCleanBrain(currentTarget);
    if (cleaned.backupPath) {
      log(C.yellow(`  --clean: old brain retained at ${cleaned.backupPath}`));
      log(C.dim('  Backup data still uses disk space. It is not automatically purged.'));
    }
    revalidateBrainTarget(cleaned.target);
  }

  ensureNativeDep();
  const { captured, gov, status } = args.indexOnly
    ? await buildBrain(folder, files, args)
    : await fullCompile(folder, args);

  log('  ' + C.dim('─'.repeat(58)));
  log(`  captured ${C.bold(captured)} · governed → ${C.green(`${gov.promoted ?? 0} promoted`)}, ` +
      `${gov.rejected ?? 0} rejected, ${gov.duplicates ?? 0} duplicate` +
      (gov.indexUpdated ? '' : C.yellow('  (index not refreshed — qmd?)')));
  log(`  brain now holds ${C.bold(status.total ?? 0)} governed memor${(status.total ?? 0) === 1 ? 'y' : 'ies'}`);

  // Record the tenant beside the brain, after the build (so --clean cannot drop it):
  // hosts that pass the plugin no environment read it from there.
  // A tenant taken from TEAMKB_TENANT_ID never replaces a different recorded
  // tenant: a variable left in the shell must not change, durably, which tenant
  // hosts without that variable open. --tenant is the explicit way to change it.
  const keepRecord = args.tenantSource === 'env' && args.recordedTenant !== undefined &&
    args.recordedTenant !== args.tenant;
  const recorded = keepRecord ? 'kept' : recordLocalTenant(args);
  if (recorded === 'kept') {
    log(C.yellow(`  local.json still records tenant "${args.recordedTenant}"; this build used "${args.tenant}" from TEAMKB_TENANT_ID.`));
    log(C.yellow(`  Hosts that pass no environment open "${args.recordedTenant}". To change the record, run init with --tenant ${args.tenant}.`));
  } else if (recorded === 'written') {
    log(C.dim(`  tenant "${args.tenant}" recorded in ${join(args.base, 'local.json')}`));
  } else if (recorded === 'not-recordable') {
    log(C.yellow('  this tenant name cannot be recorded in local.json (it contains a path separator);'));
    log(C.yellow('  hosts that pass no environment will open tenant "local". Set TEAMKB_TENANT_ID there.'));
  }

  let registered = false;
  if (args.register && hasClaude()) registered = registerMcp(args);
  printNextSteps(args, qmdOk, registered);
}

main().catch((e) => die(e?.stack || String(e)));
