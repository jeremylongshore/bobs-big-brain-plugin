import { appendAnchor, type AuditRepository } from '@qmd-team-intent-kb/store';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** File (in the brain base dir, outside the audit repo) holding the last witness-push outcome. */
export const WITNESS_PUSH_FILE = 'audit-witness-push.json';

export type WitnessPushReason = 'non-fast-forward' | 'auth' | 'timeout' | 'network' | 'other';

export interface WitnessPushStatus {
  ok: boolean;
  lastAttemptAt: string;
  /** Set while failing: when the current run of failures began. */
  firstFailedAt?: string;
  reason?: WitnessPushReason;
}

/**
 * Classify a failed `git push` without keeping its text: stderr can carry the
 * remote URL (and, for a misconfigured remote, a credential), so only the class is stored.
 */
export function classifyPushFailure(
  err: { killed?: boolean; signal?: string | null } | null,
  stderr: string,
): WitnessPushReason {
  if (err?.killed || err?.signal === 'SIGTERM') return 'timeout';
  if (/non-fast-forward|fetch first|\[rejected\]/i.test(stderr)) return 'non-fast-forward';
  if (/authentication|permission denied|could not read username|\b403\b|\b401\b/i.test(stderr)) return 'auth';
  if (/could not resolve host|unable to access|connection (refused|timed out)|network is unreachable/i.test(stderr)) return 'network';
  return 'other';
}

export function readWitnessPush(basePath: string): WitnessPushStatus | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(basePath, WITNESS_PUSH_FILE), 'utf8'));
    return typeof parsed?.ok === 'boolean' && typeof parsed?.lastAttemptAt === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export type WitnessView =
  | { state: 'unknown' }
  | { state: 'pushed'; lastAttemptAt: string }
  | { state: 'failing'; since: string; reason: WitnessPushReason; lastAttemptAt: string };

/** Read-surface view of the external witness, plus a sentence for the verify message when failing. */
export function describeWitness(status: WitnessPushStatus | undefined): { view: WitnessView; note?: string } {
  if (!status) return { view: { state: 'unknown' } };
  if (status.ok) return { view: { state: 'pushed', lastAttemptAt: status.lastAttemptAt } };
  const since = status.firstFailedAt ?? status.lastAttemptAt;
  const reason = status.reason ?? 'other';
  return {
    view: { state: 'failing', since, reason, lastAttemptAt: status.lastAttemptAt },
    note: `External witness push failing since ${since} (${reason}); anchors since then exist only on this machine.`,
  };
}

/** Record one push outcome, keeping the start of a continuing failure run. Never throws. */
export function recordWitnessPush(
  basePath: string,
  outcome: { ok: true } | { ok: false; reason: WitnessPushReason },
  now: Date = new Date(),
): void {
  try {
    const at = now.toISOString();
    const previous = readWitnessPush(basePath);
    const status: WitnessPushStatus = outcome.ok
      ? { ok: true, lastAttemptAt: at }
      : {
          ok: false,
          lastAttemptAt: at,
          firstFailedAt: previous && !previous.ok && previous.firstFailedAt ? previous.firstFailedAt : at,
          reason: outcome.reason,
        };
    const target = join(basePath, WITNESS_PUSH_FILE);
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(status)}\n`, { mode: 0o600 });
    renameSync(temporary, target);
  } catch {
    /* status is diagnostic only; never affect the write path */
  }
}

/**
 * External anchor of the audit chain head after a durable write — the snapshot
 * `verifyAnchors` cross-checks a later local rewrite against. `committed` is
 * true when the anchor log's git commit succeeded; when there is no `origin`
 * remote it is still `true` (the local git history IS the witness until a remote
 * is added — the standalone verifier reports that honestly as
 * `UNPUSHED_LOCAL_WITNESS`, so callers must NOT read `committed:true` as external
 * tamper-evidence).
 */
export interface AnchorResult {
  chainHead: string;
  chainedRows: number;
  committed: boolean;
}

/**
 * Commit the anchor log to a small git repo under <base>/audit, so a later local
 * rewrite of the audit chain is detectable against git's content-addressed
 * history. If the user has added a remote to that repo, push to it — that remote
 * is the true external tamper-evidence (an offline editor cannot quietly rewrite
 * a pushed history). Best-effort: never fails the caller's write path.
 *
 * The LOCAL steps (init/add/commit) stay synchronous — they are fast local-disk
 * ops and the returned `committed` must reflect the local commit synchronously.
 * The `git push` is the ONLY network I/O; on a hot path (brain_transition now
 * anchors per write) a synchronous push would block the Node event loop / freeze
 * the MCP server on network latency. So the push is fired non-blocking:
 * `execFile` in fire-and-forget callback form with a bounded 15s timeout, errors
 * swallowed. `committed` is the local-commit success — the push is a background
 * bonus external witness; until it lands the standalone verifier reports the
 * anchor as UNPUSHED_LOCAL_WITNESS, so `committed:true` is not claimed as
 * external tamper-evidence.
 */
function commitAnchor(auditDir: string): boolean {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'governed-brain',
    GIT_AUTHOR_EMAIL: 'anchor@localhost',
    GIT_COMMITTER_NAME: 'governed-brain',
    GIT_COMMITTER_EMAIL: 'anchor@localhost',
  };
  const git = (args: string[]) => execFileSync('git', args, { cwd: auditDir, stdio: 'ignore', env });
  try {
    if (!existsSync(join(auditDir, '.git'))) git(['init', '-q']);
    git(['add', 'anchors.jsonl']);
    git(['commit', '-q', '-m', `anchor ${new Date().toISOString()}`]);
    try {
      execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: auditDir, stdio: 'ignore' });
      // Fire-and-forget: never blocks the event loop, never rejects. The local
      // commit above is already the witness until the push lands. The outcome is
      // recorded (class only, never git's text) so brain_audit_verify can report
      // a failing external witness instead of a silent green.
      const basePath = dirname(auditDir);
      execFile('git', ['push', '-q', 'origin', 'HEAD'], { cwd: auditDir, timeout: 15_000, env }, (error, _stdout, stderr) => {
        recordWitnessPush(
          basePath,
          error ? { ok: false, reason: classifyPushFailure(error, String(stderr ?? '')) } : { ok: true },
        );
      });
    } catch {
      /* no remote configured — local git history is the anchor until one is added */
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Snapshot the current audit chain head to the append-only, hash-chained anchor
 * log under `<basePath>/audit/anchors.jsonl` and commit it to git (the
 * tamper-evidence `verifyAnchors` checks against). Shared by every durable
 * audit-write path — the govern pass (`runGovern`) AND lifecycle transitions
 * (`brain_transition`) — so each durable write narrows the rewrite-detection
 * window to one write rather than one govern cycle.
 *
 * Best-effort by contract: NEVER throws. On any failure (mkdir, appendAnchor, or
 * commit) it returns `undefined`; the caller keeps its own write and surfaces the
 * absent anchor honestly. `committed` may be `true` while unpushed (no remote) —
 * that is a local-only witness, not external tamper-evidence (see AnchorResult).
 *
 * Concurrency: this does NOT take the brain write lock itself — its ONLY callers
 * (`runGovern` and the `brain_transition` handler) already hold the exclusive
 * flock(2) lock on `<base>/.write.lock` for the whole write, so the anchor append
 * is already serialized against concurrent govern/transition AND the cron
 * backup/compile. Re-locking here (a second fd requesting LOCK_EX on the same
 * file) would deadlock against the caller's own lock, so it must not.
 */
export function anchorChainHead(
  auditRepo: AuditRepository,
  basePath: string,
  tenantId: string,
): AnchorResult | undefined {
  try {
    const auditDir = join(basePath, 'audit');
    mkdirSync(auditDir, { recursive: true });
    const rec = appendAnchor(auditRepo, join(auditDir, 'anchors.jsonl'), { tenantId });
    return {
      chainHead: rec.chainHead,
      chainedRows: rec.chainedRows,
      committed: commitAnchor(auditDir),
    };
  } catch {
    return undefined;
  }
}
