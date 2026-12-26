#!/usr/bin/env node
/**
 * Bob's Big Brain — local, in-process MCP server.
 *
 * A self-contained stdio server that drives qmd + the deterministic govern
 * kernel + the local ~/.teamkb store DIRECTLY, in-process. No daemon, no HTTP,
 * no network, no API key. Read tools answer with qmd:// citations; write tools
 * capture a proposal and run it through deterministic governance, recording a
 * SHA-256 hash-chained audit event for every promotion.
 *
 * Tool surface (matches the brain / brain-save skills exactly):
 *   READ : brain_search, brain_status, brain_audit_verify
 *   WRITE: brain_capture, brain_govern, brain_transition
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { join } from 'node:path';
import {
  createDatabase,
  CandidateRepository,
  MemoryRepository,
  InvalidSupersessionError,
  AuditRepository,
  verifyAnchors,
  readManifest,
  classifyChainBreaks,
  type ExceptionManifest,
  type StoredRowTuple,
} from '@qmd-team-intent-kb/store';
import { createLocalQmdBinding } from './qmd-command.js';
import {
  assertDisclosureClean,
  DisclosureRejectedError,
  loadOrCreateOriginSecret,
  mintOriginToken,
  rerankCitedHits,
} from '@qmd-team-intent-kb/common';
import { writeToSpool } from '@qmd-team-intent-kb/claude-runtime';
import { ContentMetadata, TransitionRequest, validateTransition } from '@qmd-team-intent-kb/schema';
import type { MemoryCandidate } from '@qmd-team-intent-kb/schema';
import { resolveConfig } from './config.js';
import { toCitedHitMetadata } from './rerank-meta.js';
import { runGovern } from './govern.js';
import { formatGovernMessage, isIdle } from './govern-message.js';
import { anchorChainHead, describeWitness, readWitnessPush } from './anchor.js';
import { acquireWriteLock, WriteLockBusyError } from './write-lock.js';
import { SUBJECTS_PARAM, validateSubjects } from './subjects.js';
import { summarizeBacklog, type ReviewBacklog } from './review-backlog.js';

// Keep in lock-step with package.json + .mcp.json (the gybo.4 'one consistent
// 1.2.0 runtime' cleanup — serverInfo previously lagged at 1.1.0).
const VERSION = '1.3.1';
const config = resolveConfig();

const CATEGORIES = [
  'decision',
  'pattern',
  'convention',
  'architecture',
  'troubleshooting',
  'onboarding',
  'reference',
] as const;

function jsonResult(obj: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(obj, null, 2) }] };
}

/**
 * Safe local-mode configuration receipt. It makes a fork's tenant, export
 * source, and derived qmd index inspectable without exposing file contents or
 * credentials. The qmd adapter independently enforces the same tenant path.
 */
function localConfigReceipt() {
  return {
    mode: 'local' as const,
    tenantId: config.tenantId,
    tenantSource: config.tenantSource,
    basePath: config.basePath,
    exportDir: config.exportDir,
    qmdIndexPath: config.qmdIndexPath,
  };
}

/**
 * The local store (better-sqlite3) is a per-machine native module the plugin
 * keeps EXTERNAL to the bundle — the `npx governed-second-brain init` installer
 * builds it (ensureNativeDep). A file-copy install (e.g. `/plugin install` from a
 * marketplace) ships the bundle without that native build, so any DB-touching
 * tool fails until the installer is run. Detect that case and answer with a
 * clear, actionable message instead of a raw module/ABI error.
 */
function isMissingNativeDep(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /better[_-]sqlite3|MODULE_NOT_FOUND|Cannot find module|did not self-register|NODE_MODULE_VERSION|invalid ELF/i.test(
    msg,
  );
}

const NATIVE_DEP_HINT =
  "The brain's local store (better-sqlite3) isn't built for this machine. Run `npx governed-second-brain init <folder>` once — it builds the native module and registers the MCP — then retry. (Capture still works without it; only the governed store does not.)";

/** Default on-disk path of the byte-pinned audit-break exception manifest. */
function manifestPath(basePath: string): string {
  return join(basePath, 'audit', 'exceptions.manifest.json');
}

/**
 * Load the audit-break exception manifest if it exists, else null. A missing
 * manifest is the common case (the live brain's 155 breaks are ALL benign
 * CHAIN_FORKs — no hash amnesty is needed), and null is a valid input to the
 * classifier: with no amnesty, every tamper-reason break is a tamper signature.
 * A manifest that FAILS its integrity gates (bad hash / count drift / malformed)
 * is treated as absent rather than trusted — fail-closed, never launder.
 */
function loadExceptionManifest(basePath: string): ExceptionManifest | null {
  const p = manifestPath(basePath);
  if (!existsSync(p)) return null;
  try {
    return readManifest(p);
  } catch (e) {
    // Fail-closed under ANY failure — an ExceptionManifestError (bad hash / count
    // drift), a SyntaxError from corrupt JSON, or an fs error must all be treated
    // as "no manifest" rather than trusted or crashing brain_audit_verify. Never
    // launder; never let a malformed amnesty file take down verification. (Gemini review.)
    process.stderr.write(
      `[audit-verify] exception manifest ignored (treated as absent): ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return null;
  }
}

/**
 * Build the classifier's `rowsById` map — audit row id → its CURRENT stored
 * `{entry_hash, prev_entry_hash, hash_version, seq}`. The classifier reads the
 * live DB tuple (not the manifest's recorded one) so it can byte-match and
 * catch drift. `findAllChronological()` returns `SELECT *` rows, so the raw
 * `seq` column is present even though the typed row shape omits it.
 */
function buildRowsById(auditRepo: AuditRepository): Map<string, StoredRowTuple> {
  const rowsById = new Map<string, StoredRowTuple>();
  for (const row of auditRepo.findAllChronological()) {
    const raw = row as unknown as { seq?: number };
    rowsById.set(row.id, {
      entry_hash: row.entry_hash,
      prev_entry_hash: row.prev_entry_hash,
      hash_version: row.hash_version ?? 1,
      seq: raw.seq ?? 0,
    });
  }
  return rowsById;
}

/**
 * Compose the newcomer-safe clean-chain message. Never calls a benign
 * ordering fork "tamper"; omits zero-count clauses so the common all-clean
 * case reads simply.
 */
function honestCleanMessage(
  totalEvents: number,
  forkCount: number,
  exceptionCount: number,
  anchorCount: number,
): string {
  const parts = ['0 tamper signatures'];
  if (forkCount > 0) {
    parts.push(`${forkCount} benign chain-ordering fork(s) (known artifact)`);
  }
  if (exceptionCount > 0) {
    parts.push(`${exceptionCount} documented exception(s)`);
  }
  return (
    `Audit chain verified over ${totalEvents} event(s): ${parts.join(', ')}, ` +
    `consistent with ${anchorCount} external anchor(s).`
  );
}

const server = new McpServer({ name: 'governed-brain', version: VERSION });

// ─── READ ────────────────────────────────────────────────────────────────────

server.tool(
  'brain_search',
  'Search your governed knowledge brain and return qmd:// citations — receipts, not recall. Runs in-process against your local qmd index (no network, no API key). Curated scope by default.',
  {
    query: z.string().min(1).describe('Natural-language search query'),
    scope: z
      .enum(['curated', 'all', 'inbox', 'archived'])
      .optional()
      .describe('Search scope: curated (default, governed knowledge), all, inbox, or archived'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe('Maximum number of cited hits to return (default 10)'),
  },
  async (params) => {
    const scope = params.scope ?? 'curated';
    const limit = params.limit ?? 10;
    const { adapter, provenance } = await createLocalQmdBinding(config);
    // Pass the bound tenant explicitly: adapter.query() is fail-closed on an
    // undefined tenantId (the c5k.2 hardening), so a local search that omits it
    // is refused and silently returns zero hits. In local mode the query tenant
    // IS the bound tenant.
    const res = await adapter.query(params.query, scope, config.tenantId);
    // Label where the hits came from. The adapter fuses the qmd binary with the
    // native FTS5 index (and the dense arm when its embedder is up); with no qmd
    // selected, every hit came from the other arms, so do not call them qmd's.
    const qmdSelected = provenance() !== null;
    const source = qmdSelected ? 'local-qmd' : 'local-native-fts';
    const qmdNote = qmdSelected
      ? undefined
      : 'qmd is not available, so these results come from the native FTS5 index (plus the dense arm when its embedder is running). Install qmd 2.x and run brain_govern for full retrieval.';
    if (!res.ok) {
      return jsonResult({
        source,
        query: params.query,
        scope,
        count: 0,
        results: [],
        note: `qmd-backed search is unavailable: ${res.error.message}. Native FTS may still provide partial results; repair the selected qmd configuration and run brain_govern.`,
      });
    }
    // R1 freshness + category rerank over the R2-fused cited hits.
    // adapter.query already fuses the qmd binary with the native FTS5 backend
    // (reciprocal-rank fusion, INTKB #257) — that comes for free with the
    // rebundle. What the local path historically SKIPPED is the freshness/
    // category rerank the INTKB API's SearchService.searchViaQmd applies (INTKB
    // #256): the local server returned adapter.query results raw. Wire it in
    // here so local mode ranks the same way the team path does — resolve each
    // qmd citation back to its governed store row for {category, updatedAt, title,
    // lifecycle},
    // opening the local DB read-only purely for that metadata lookup. If the DB
    // can't open (missing native store, empty brain), degrade to the un-reranked
    // fused order rather than break search.
    const nowIso = new Date().toISOString();
    let ranked: Array<{ file: string; snippet: string; score: number; collection: string }> = res.value;
    let db;
    try {
      db = createDatabase({ path: config.dbPath, readonly: true });
      const repo = new MemoryRepository(db);
      // Normalise the qmd/fusion scores to [0,1] against the top hit BEFORE the
      // rerank: exact hits can all score 0, and multiplying freshness into raw
      // zeros would erase the ordering (mirrors SearchService.searchViaQmd).
      const maxScore = res.value.reduce((m, h) => (h.score > m ? h.score : m), 0);
      const normalised = res.value.map((h, i) => ({
        ...h,
        score:
          maxScore > 0
            ? Math.min(Math.max(h.score / maxScore, 0), 1)
            : res.value.length > 0
              ? (res.value.length - i) / res.value.length
              : 0,
      }));
      const reranked = rerankCitedHits(
        normalised,
        (memoryId) => {
          const m = repo.findById(memoryId);
          return m ? toCitedHitMetadata(m) : null;
        },
        nowIso,
        undefined,
        // The query enables the historical-record demotion (and its history-intent
        // bypass); title/lifecycle ride in via toCitedHitMetadata above.
        { query: params.query },
      );
      ranked = reranked.map((r) => ({
        file: r.file,
        snippet: r.snippet,
        score: Math.min(r.finalScore, 1),
        collection: r.collection,
      }));
    } catch {
      // The rerank needs the store for {category, updatedAt}; if it's
      // unavailable, keep the raw fused order — never fail search over ranking.
      ranked = res.value;
    } finally {
      db?.close();
    }
    const results = ranked.slice(0, limit).map((r) => ({
      citation: r.file,
      snippet: r.snippet,
      score: r.score,
      collection: r.collection,
    }));
    return jsonResult({
      source,
      query: params.query,
      scope,
      count: results.length,
      results,
      ...(qmdNote !== undefined ? { note: qmdNote } : {}),
    });
  },
);

/**
 * Captures waiting in this tenant's queues. Null means they could not be read:
 * a damaged queue row must not take the whole status report down, or look empty.
 */
function readReviewBacklog(db: ReturnType<typeof createDatabase>): ReviewBacklog | null {
  try {
    const candidates = new CandidateRepository(db);
    return summarizeBacklog(
      candidates.findByStatus('inbox', config.tenantId),
      candidates.findByStatus('quarantined', config.tenantId),
      new Date(),
    );
  } catch {
    return null;
  }
}

server.tool(
  'brain_status',
  'Report the health and local storage routing of your governed brain — counts by lifecycle/category, captures waiting for review (with the age of the oldest), plus tenant and qmd paths. Read-only.',
  async () => {
    let db;
    try {
      db = createDatabase({ path: config.dbPath, readonly: true });
    } catch (e) {
      if (isMissingNativeDep(e)) return jsonResult({ ...localConfigReceipt(), total: 0, note: NATIVE_DEP_HINT });
      return jsonResult({
        ...localConfigReceipt(),
        total: 0,
        byLifecycle: {},
        byCategory: {},
        note: 'Brain is empty — capture something with /brain-save (brain_capture + brain_govern).',
      });
    }
    try {
      const repo = new MemoryRepository(db);
      return jsonResult({
        ...localConfigReceipt(),
        total: repo.count(),
        byLifecycle: repo.countByLifecycle(),
        byCategory: repo.countByCategory(),
        reviewBacklog: readReviewBacklog(db),
      });
    } finally {
      db.close();
    }
  },
);

server.tool(
  'brain_audit_verify',
  "Verify the integrity of your brain's audit trail — the SHA-256 hash chain AND the external anchor log. Reports an honest 3-state summary: tamper signatures (a broken hash link, or a silent rewrite of history caught by cross-checking the anchored snapshots), documented migration exceptions, and benign chain-ordering forks. Read-only.",
  {
    verbose: z
      .boolean()
      .optional()
      .describe(
        'Include the raw per-break detail arrays (row ids, tenants). Default false — the summary reports counts only, to avoid leaking row identity on a read surface an outsider may hit.',
      ),
  },
  async (params) => {
    const verbose = params.verbose ?? false;
    let db;
    try {
      db = createDatabase({ path: config.dbPath, readonly: true });
    } catch (e) {
      if (isMissingNativeDep(e)) return jsonResult({ ok: false, totalEvents: 0, note: NATIVE_DEP_HINT });
      return jsonResult({ ok: true, totalEvents: 0, note: 'Brain is empty — no audit chain yet.' });
    }
    try {
      const auditRepo = new AuditRepository(db);
      const result = verifyAnchors(auditRepo, join(config.basePath, 'audit', 'anchors.jsonl'));

      // Partition the raw breaks the walker found into an honest 3-state view:
      // tamper signatures vs documented migration exceptions vs benign ordering
      // forks. Load the byte-pinned exception manifest if present (else null →
      // every tamper-reason break is a tamper signature; benign forks stay
      // benign). rowsById is the DB's CURRENT stored tuple per audit row, so the
      // classifier can byte-match against the manifest and catch drift.
      const manifest = loadExceptionManifest(config.basePath);
      const rowsById = buildRowsById(auditRepo);
      const classified = classifyChainBreaks(result.chain.breaks, manifest, rowsById);

      const tamperCount = classified.tamperSignatures.length;
      const exceptionCount = classified.documentedExceptions.length;
      const forkCount = classified.chainForks.length;
      const anchorBreakCount = result.anchorBreaks.length;

      // `ok` reflects NO-TAMPERING, not a strict zero-breaks chain. Benign
      // ordering forks and documented, byte-pinned migration exceptions do not
      // make the brain "not ok". Anchor breaks are always tamper-grade.
      const ok = tamperCount === 0 && anchorBreakCount === 0;

      // External witness: the anchor commits are pushed in the background, so a
      // failing push (e.g. the remote gained a commit and rejects non-fast-forward)
      // is reported here rather than hidden behind a clean local verification.
      const witness = describeWitness(readWitnessPush(config.basePath));
      const verdict = ok
        ? honestCleanMessage(result.chain.totalRows, forkCount, exceptionCount, result.anchorCount)
        : `⚠ TAMPER DETECTED — ${tamperCount} tamper signature(s), ${anchorBreakCount} anchor break(s).`;
      const message = witness.note ? `${verdict} ${witness.note}` : verdict;

      // Default response is counts-only. The raw breaks[]/anchorBreaks[] arrays
      // carry row ids + tenant (an info-disclosure oracle on a read surface an
      // outsider may hit — R8), so they are gated behind an explicit `verbose`.
      const base = {
        ok,
        totalEvents: result.chain.totalRows,
        cleanRows: result.chain.cleanRows,
        tamperSignatures: tamperCount,
        documentedExceptions: exceptionCount,
        chainForks: forkCount,
        anchorCount: result.anchorCount,
        anchorBreaks: anchorBreakCount,
        externalWitness: witness.view,
        message,
      };
      if (!verbose) return jsonResult(base);
      return jsonResult({
        ...base,
        detail: {
          tamperSignatures: classified.tamperSignatures,
          documentedExceptions: classified.documentedExceptions,
          chainForks: classified.chainForks,
          anchorBreaks: result.anchorBreaks,
        },
      });
    } finally {
      db.close();
    }
  },
);

// ─── WRITE ───────────────────────────────────────────────────────────────────

server.tool(
  'brain_capture',
  'Capture a single fact, decision, pattern, or convention as a governance candidate (the model\'s PROPOSAL). It is appended to the local spool; run brain_govern to put it through deterministic dedupe/policy/promotion with a hash-chained receipt.',
  {
    title: z.string().min(1).describe('Short, specific title for the memory'),
    content: z.string().min(1).describe('The fact to remember, in full'),
    category: z.enum(CATEGORIES).optional().describe('Memory category (default: reference)'),
    filePaths: z.array(z.string()).optional().describe('Related file paths, if any'),
    subjects: SUBJECTS_PARAM,
  },
  async (params) => {
    // Validate subject keys FIRST: a bad key must not reach the spool, and a
    // typo'd key would silently supersede nothing at promotion.
    const subjectCheck = validateSubjects(params.subjects);
    if (!subjectCheck.ok) return jsonResult({ ok: false, error: subjectCheck.error });
    const metadata = {
      filePaths: params.filePaths ?? [],
      tags: [] as string[],
      // Absent (not []) when none declared: spool line stays byte-identical to a
      // pre-subjects capture.
      ...(subjectCheck.subjects !== undefined ? { subjects: subjectCheck.subjects } : {}),
    };
    // Authority check against the registrar's own schema (SubjectKey, max 8): the
    // plugin's mirror in subjects.ts is the fast path; if the two ever drift this
    // fails loudly here rather than writing a spool line the govern pass would
    // later refuse to parse.
    const metaCheck = ContentMetadata.safeParse(metadata);
    if (!metaCheck.success) {
      return jsonResult({
        ok: false,
        error: `subjects: rejected by the registrar schema — ${metaCheck.error.issues.map((i) => i.message).join('; ')}`,
      });
    }
    const id = randomUUID();
    const capturedAt = new Date().toISOString();
    const candidate: MemoryCandidate = {
      // Pinned literal (5bm.6): the registrar rejects unversioned/other-version
      // spool lines rather than silently stripping unknown fields.
      schemaVersion: '1',
      id,
      status: 'inbox',
      source: 'mcp',
      content: params.content,
      title: params.title,
      category: params.category ?? 'reference',
      trustLevel: 'medium',
      author: { type: 'ai', id: 'governed-brain' },
      tenantId: config.tenantId,
      metadata,
      prePolicyFlags: { potentialSecret: false, lowConfidence: false, duplicateSuspect: false },
      capturedAt,
    };
    // Use the same full-candidate disclosure gate as store admission, before
    // creating an origin secret or persisting any spool data. This is immediate
    // caller feedback, not a durable refusal receipt or an archive purge.
    try {
      assertDisclosureClean(candidate);
    } catch (error) {
      if (error instanceof DisclosureRejectedError) {
        return jsonResult({
          ok: false,
          error: 'capture-disclosure-rejected',
          category: error.category,
          message: 'Capture refused before writing to the spool.',
        });
      }
      // Scanner failures must neither acknowledge capture nor echo raw errors.
      return jsonResult({
        ok: false,
        error: 'capture-validation-unavailable',
        message: 'Capture refused before writing to the spool.',
      });
    }
    // H1 write-time provenance: mint the origin token over (id, tenantId,
    // capturedAt) with the per-installation secret (~/.teamkb/origin-secret,
    // auto-created 0600 on first capture; TEAMKB_ORIGIN_SECRET overrides). The
    // local govern pass verifies it with the SAME file before promotion.
    // Best-effort: an unwritable base dir degrades to an UNATTESTED capture
    // (governs exactly like a pre-H1 candidate) rather than losing the capture.
    // Channel `local-mcp` is self-asserted — local mode is one trust domain
    // (H4; see the Registrar's 049-AT-DECR).
    let origin: MemoryCandidate['origin'];
    try {
      const secret = loadOrCreateOriginSecret(config.basePath);
      origin = {
        tokenHmac: mintOriginToken(secret, {
          candidateId: id,
          tenantId: config.tenantId,
          capturedAt,
        }),
        channel: 'local-mcp',
        mintedAt: capturedAt,
      };
    } catch {
      origin = undefined;
    }
    if (origin !== undefined) candidate.origin = origin;
    const res = await writeToSpool(candidate, config.spoolPath);
    if (!res.ok) {
      return jsonResult({ ok: false, error: res.error });
    }
    return jsonResult({
      ok: true,
      candidateId: candidate.id,
      message: 'Captured to the spool. Run brain_govern to dedupe → policy → promote with a hash-chained receipt.',
    });
  },
);

server.tool(
  'brain_govern',
  "Run the deterministic govern pipeline once, in-process: ingest spool → dedupe → policy/secret-detection → promote, then refresh the search index. Durable inbox settlements write SHA-256 hash-chained audit events; review-only flags can remain without a new receipt. Pre-intake disclosure refusals are reported as safe counts, without candidate or audit rows; raw spool archives can retain refused content. This is the deterministic system DISPOSING of the model's proposals.",
  async () => {
    let s;
    try {
      s = await runGovern(config);
    } catch (e) {
      // Another writer (an interactive transition, or the cron backup/compile
      // holding /usr/bin/flock) held the write lock past the bounded wait. Return
      // a clean, retryable result instead of hanging the MCP.
      if (e instanceof WriteLockBusyError) return jsonResult({ ok: false, error: e.message });
      if (isMissingNativeDep(e)) return jsonResult({ ok: false, error: 'native-store-unavailable', message: NATIVE_DEP_HINT });
      throw e;
    }
    // Report observed inactivity without claiming an exhaustive empty-spool census.
    const message = formatGovernMessage(s);
    const idle = isIdle(s);
    return jsonResult({ ok: true, ...s, idle, message });
  },
);

server.tool(
  'brain_transition',
  'Change the lifecycle state of an existing governed memory (e.g. retire an outdated one). Writes a hash-chained audit event. Valid moves: active→{deprecated,superseded,archived}, deprecated→{active,archived}, superseded→archived.',
  {
    memoryId: z.string().uuid().describe('UUID of the memory to transition'),
    to: z
      .enum(['active', 'deprecated', 'superseded', 'archived'])
      .describe('Target lifecycle state'),
    reason: z.string().min(1).describe('Human-readable justification (lands in the audit trail)'),
    actor: z.string().optional().describe('Who is making the change (default: owner)'),
    supersededBy: z.string().uuid().optional().describe('Required UUID when transitioning to "superseded"'),
  },
  async (params) => {
    // Serialize the whole transition (DB lifecycle update + audit insert + anchor
    // append) under the brain's exclusive flock(2) write lock — THE SAME lock the
    // cron backup/compile take via /usr/bin/flock — so a lifecycle write can't land
    // mid-backup and can't fork the anchor log against a concurrent govern. On
    // contention past the bounded wait, report busy cleanly rather than hang.
    let lock;
    try {
      lock = await acquireWriteLock(config.basePath);
    } catch (e) {
      if (e instanceof WriteLockBusyError) return jsonResult({ ok: false, error: e.message });
      throw e;
    }
    try {
      let db;
      try {
        db = createDatabase({ path: config.dbPath });
      } catch (e) {
        if (isMissingNativeDep(e)) return jsonResult({ ok: false, error: 'native-store-unavailable', message: NATIVE_DEP_HINT });
        throw e;
      }
      try {
        const memoryRepo = new MemoryRepository(db);
        const auditRepo = new AuditRepository(db);
        const request = TransitionRequest.safeParse({
          reason: params.reason,
          actor: { type: 'human', id: params.actor ?? 'owner' },
          supersededBy: params.supersededBy,
        });
        if (!request.success) return jsonResult({ ok: false, error: 'Invalid transition metadata' });
        let transition;
        try {
          transition = db
            .transaction(() => {
              // Validate fresh endpoints under the same immediate transaction as
              // the state/link and audit writes. The outer flock also covers the
              // subsequent best-effort anchor append.
              const memory = memoryRepo.findById(params.memoryId);
              if (!memory) {
                return { ok: false as const, error: `No memory found with id ${params.memoryId}` };
              }
              const validation = validateTransition(memory.lifecycle, params.to, request.data);
              if (!validation.valid) return { ok: false as const, error: validation.error };
              const now = new Date().toISOString();
              const auditEventId = randomUUID();
              if (params.to === 'superseded') {
                const replacement = request.data.supersededBy;
                if (replacement === undefined) {
                  throw new InvalidSupersessionError('supersededBy is required');
                }
                memoryRepo.supersede(params.memoryId, replacement, request.data.reason, now);
              } else {
                memoryRepo.updateLifecycle(params.memoryId, params.to, now);
              }
              auditRepo.insert({
                id: auditEventId,
                action:
                  params.to === 'archived'
                    ? 'archived'
                    : params.to === 'superseded'
                      ? 'superseded'
                      : 'demoted',
                memoryId: params.memoryId,
                tenantId: memory.tenantId,
                actor: request.data.actor,
                reason: request.data.reason,
                details: {
                  from: memory.lifecycle,
                  to: params.to,
                  ...(params.to === 'superseded' ? { supersededBy: request.data.supersededBy } : {}),
                },
                timestamp: now,
              });
              return { ok: true as const, from: memory.lifecycle, auditEventId };
            })
            .immediate();
        } catch (error) {
          if (error instanceof InvalidSupersessionError) {
            return jsonResult({ ok: false, error: error.message });
          }
          throw error;
        }
        if (!transition.ok) return jsonResult(transition);
        // Re-anchor the chain head AFTER the durable audit write commits, so this
        // transition's row is snapshotted into the external anchor log immediately
        // — narrowing the rewrite-detection window to one write instead of one
        // govern cycle (010-AT-RISK R3b). Best-effort: a failed anchor must NOT
        // fail the transition; the memory move + audit event already committed.
        // `committed:true` may be unpushed when there's no remote — a local-only
        // witness, not external tamper-evidence (the verifier reports that as
        // UNPUSHED_LOCAL_WITNESS), so we don't overclaim in the message.
        const anchored = anchorChainHead(auditRepo, config.basePath, config.tenantId);
        return jsonResult({
          ok: true,
          memoryId: params.memoryId,
          from: transition.from,
          to: params.to,
          auditEventId: transition.auditEventId,
          anchored,
          message: anchored
            ? 'Transition applied; hash-chained audit event written and chain head re-anchored.'
            : 'Transition applied; hash-chained audit event written. (External anchor skipped — best-effort; the durable write is unaffected.)',
        });
      } finally {
        db.close();
      }
    } finally {
      lock.release();
    }
  },
);

// ─── boot ──────────────────────────────────────────────────────────────────

/**
 * Boot local mode: connect the stdio transport. Exported so the dispatcher
 * (src/index.ts) can start it. The dispatcher dynamic-imports this module ONLY
 * in local mode, so team mode never loads the local store's native module.
 */
export async function startLocalServer(): Promise<void> {
  const transport = new StdioServerTransport();
  const shutdown = async (sig: string): Promise<void> => {
    process.stderr.write(`[governed-brain:local] ${sig}, shutting down\n`);
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  await server.connect(transport);
  process.stderr.write(
    `[governed-brain:local] started — tenant=${config.tenantId} base=${config.basePath} qmd=${config.qmdIndexPath} (local, in-process, no network)\n`,
  );
}
