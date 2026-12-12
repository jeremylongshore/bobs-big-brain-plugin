#!/usr/bin/env node
/**
 * `bootstrap.cjs govern`: one governance pass without an agent, the step a team
 * server runs on a timer (its API records teammates' captures but never governs
 * them). Hermetic: an isolated TEAMKB_BASE_PATH, no network, never ~/.teamkb.
 *
 * Asserts:
 *   1. no TEAMKB_TENANT_ID → exit 2, nothing started
 *   2. team mode configured → exit 2 (govern runs where the data is)
 *   3. a brain with no spool directory (a team server) → exit 0 and intake counted,
 *      not reported as a failed intake
 *   4. remote-shape inbox rows: the admin one is promoted, the member one moves to
 *      the review queue (quarantined) and does not become a memory
 *   5. a second run is a no-op that still exits 0
 */
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BOOTSTRAP = join(ROOT, 'plugin-runtime', 'bootstrap.cjs');
const BASE = mkdtempSync(join(tmpdir(), 'gsb-govern-cmd-'));
const DB = join(BASE, 'teamkb.db');
const TENANT = 'acme';

let failed = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) failed += 1;
};
const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

function govern(extraEnv = {}) {
  const env = { ...process.env, TEAMKB_BASE_PATH: BASE, TEAMKB_TENANT_ID: TENANT, ...extraEnv };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  delete env.TEAMKB_API_URL;
  if (extraEnv.TEAMKB_API_URL) env.TEAMKB_API_URL = extraEnv.TEAMKB_API_URL;
  const r = spawnSync(process.execPath, [BOOTSTRAP, 'govern'], { env, encoding: 'utf8', timeout: 300_000 });
  let body = null;
  try {
    body = JSON.parse(r.stdout);
  } catch {
    body = null;
  }
  return { code: r.status, body, stderr: r.stderr };
}

function seedCandidate(db, { content, title, role, author }) {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO candidates (
       id, status, source, content, title, category, trust_level,
       author_json, tenant_id, metadata_json, pre_policy_flags_json,
       content_hash, captured_at
     ) VALUES (@id,'inbox','mcp',@content,@title,'reference','medium',
       @author,@tenant,@metadata,'{}',@hash,@at)`,
  ).run({
    id,
    content,
    title,
    author: JSON.stringify({ type: 'human', id: author }),
    tenant: TENANT,
    metadata: JSON.stringify({ filePaths: [], tags: [], proposedByRole: role }),
    hash: sha256(content),
    at: new Date().toISOString(),
  });
  return id;
}

const ADMIN_CONTENT = 'Releases are tagged on main only after the release PR passes its required checks.';
const MEMBER_CONTENT = 'Support requests go to the shared queue, and nobody answers them from personal mail.';

try {
  // (1) and (2): refusals.
  const noTenant = govern({ TEAMKB_TENANT_ID: undefined });
  ok(noTenant.code === 2 && /TEAMKB_TENANT_ID is not set/.test(noTenant.stderr), 'refuses without TEAMKB_TENANT_ID (exit 2)');
  const team = govern({ TEAMKB_API_URL: 'http://127.0.0.1:9' });
  ok(team.code === 2 && /team mode is configured/.test(team.stderr), 'refuses in team mode (exit 2)');
  ok(!existsSync(DB), 'a refused run creates no database');

  // (3): a brain with no spool directory, like a team server.
  const first = govern();
  ok(first.code === 0 && first.body?.ok === true, `first run on an empty brain exits 0 (code ${first.code})`);
  ok(first.body?.intake !== null && first.body?.intake !== undefined, 'a missing spool directory is an empty intake, not a failed one');
  ok(!/Spool intake failed/.test(first.body?.message ?? ''), 'the message does not report a failed intake');

  // (4): remote-shape captures, as the team API writes them.
  let db = new Database(DB);
  const adminId = seedCandidate(db, { content: ADMIN_CONTENT, title: 'Release tagging', role: 'admin', author: 'alice' });
  const memberId = seedCandidate(db, { content: MEMBER_CONTENT, title: 'Support queue', role: 'member', author: 'bob' });
  db.close();
  const second = govern();
  ok(second.code === 0 && second.body?.ok === true, `governing two captures exits 0 (${second.body?.message ?? second.stderr})`);
  db = new Database(DB, { readonly: true });
  const statusOf = (id) => db.prepare('SELECT status FROM candidates WHERE id = ?').get(id)?.status;
  const isMemory = (c) => db.prepare('SELECT COUNT(*) c FROM curated_memories WHERE content_hash = ?').get(sha256(c)).c > 0;
  ok(statusOf(adminId) === 'promoted' && isMemory(ADMIN_CONTENT), 'the admin capture is promoted');
  ok(statusOf(memberId) === 'quarantined' && !isMemory(MEMBER_CONTENT), 'the member capture waits for review and is not a memory');
  const audit = db.prepare('SELECT COUNT(*) c FROM audit_events').get().c;
  db.close();

  // (5): idempotent.
  const third = govern();
  db = new Database(DB, { readonly: true });
  const auditAfter = db.prepare('SELECT COUNT(*) c FROM audit_events').get().c;
  db.close();
  ok(third.code === 0 && third.body?.idle === true, 'a second run is idle and exits 0');
  ok(auditAfter === audit, `a second run writes no receipts (${audit} → ${auditAfter})`);
} finally {
  rmSync(BASE, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} govern-command check(s) failed`);
  process.exit(1);
}
console.log('\ngovern-command: all checks passed');
