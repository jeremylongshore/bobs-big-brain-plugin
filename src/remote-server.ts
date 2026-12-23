#!/usr/bin/env node
/**
 * Bob's Big Brain — team mode (remote proxy).
 *
 * The same plugin, in TEAM mode: a self-contained stdio server that proxies the
 * read tools (`brain_search`, `brain_status`), the member write tool
 * (`brain_capture`), and the admin tools (`brain_transition` + the inbox surface
 * `brain_inbox` / `brain_approve` / `brain_reject`) to your team's governed brain
 * API over the tailnet. Selected automatically by the dispatcher (src/index.ts) when
 * TEAMKB_API_URL is set; otherwise the plugin runs the local in-process brain
 * instead. Failures are surfaced as distinct, visible errors — never a silent
 * empty result set.
 *
 * Deliberately minimal: no database, no qmd-adapter, no native modules — so team
 * mode runs from a marketplace clone with zero install/build and never touches
 * better-sqlite3. Capture/govern/promote stay server-side (governed centrally);
 * a teammate reads + proposes, the server disposes. The tool surface is unified
 * with local mode (`brain_search`) so the /brain and /brain-save skills work in
 * either mode.
 *
 * Env:
 *   TEAMKB_API_URL    — brain API base (e.g. http://team-server:3847). Required for results.
 *   TEAMKB_API_TOKEN  — per-user bearer token (sent as Authorization: Bearer).
 *   TEAMKB_ORIGIN_SECRET — OPTIONAL admin-distributed origin-token secret (H1).
 *                       When set, brain_capture mints a write-time provenance
 *                       attestation (origin { tokenHmac, channel:'team-mcp',
 *                       mintedAt }) the server verifies before promotion. When
 *                       unset, captures are sent WITHOUT origin (unattested —
 *                       exactly the pre-H1 behavior). Never auto-generated
 *                       client-side: a freshly-invented secret would mint
 *                       tokens the server's secret rejects at promotion.
 */
import { createHash, createHmac } from 'node:crypto';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { SUBJECTS_PARAM, validateSubjects } from './subjects.js';

const VERSION = '1.3.1';
const API_URL = process.env['TEAMKB_API_URL'];
const API_TOKEN = process.env['TEAMKB_API_TOKEN'];
// The team brain's tenant. TEAMKB_TENANT_ID when set; otherwise the tenant the
// brain reports for this token (GET /api/auth/whoami `tenant`, or its only
// `tenants` entry on an older server). There is no built-in tenant: a public
// plugin must not send anyone's writes into ours. NEVER hardcode 'local' here
// (that would silently route team writes into a tenant the team brain never reads).
const CONFIGURED_TENANT = process.env['TEAMKB_TENANT_ID']?.trim() || undefined;
const NO_TENANT =
  'no team tenant: set TEAMKB_TENANT_ID, or use a team brain that reports your token\'s tenant (GET /api/auth/whoami)';
let reportedTenant: Promise<string | undefined> | undefined;

/**
 * The team tenant, or undefined when neither the environment nor the brain names
 * one. The brain's answer is cached for the process; a failed lookup is retried on
 * the next call (the brain may have been unreachable).
 */
export async function teamTenant(timeoutMs = 3000): Promise<string | undefined> {
  if (CONFIGURED_TENANT !== undefined) return CONFIGURED_TENANT;
  if (API_URL === undefined || API_URL === '') return undefined;
  reportedTenant ??= (async () => {
    const res = await fetch(`${API_URL.replace(/\/+$/, '')}/api/auth/whoami`, {
      method: 'GET',
      headers: authHeaders(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    const who = (await res.json()) as { tenant?: unknown; tenants?: unknown };
    if (typeof who.tenant === 'string' && who.tenant.trim() !== '') return who.tenant.trim();
    if (Array.isArray(who.tenants) && who.tenants.length === 1 && typeof who.tenants[0] === 'string') {
      return who.tenants[0];
    }
    return undefined;
  })().catch(() => undefined);
  const tenant = await reportedTenant;
  if (tenant === undefined) reportedTenant = undefined;
  return tenant;
}
// H1 write-time provenance: the ADMIN-DISTRIBUTED origin secret (see header).
// Env-only by design — no ~/.teamkb/origin-secret fallback in team mode: a box
// that also ran LOCAL mode has its own auto-generated local secret there, and
// minting team captures with it would poison this member's proposals (the
// server's secret rejects them at promotion as origin_token_invalid).
const ORIGIN_SECRET = process.env['TEAMKB_ORIGIN_SECRET']?.trim() || undefined;
/** The capture channel team-mode proposals claim (must be on the server's allowlist, H3). */
const TEAM_ORIGIN_CHANNEL = 'team-mcp';

/**
 * Mint the H1 origin token: HMAC-SHA256 (lowercase hex) over the candidate
 * identity tuple `(candidateId, tenantId, capturedAt)`, NUL-joined. Hand-rolled
 * with node:crypto — byte-identical to the Registrar's
 * `@qmd-team-intent-kb/common` mintOriginToken, NOT imported (team mode stays
 * dependency-free). Exported for unit tests.
 */
export function mintOriginToken(
  secret: string,
  candidateId: string,
  tenantId: string,
  capturedAt: string,
): string {
  const payload = [candidateId, tenantId, capturedAt].join(String.fromCharCode(0));
  return createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

// Category enum, copied verbatim from local-server.ts (NOT imported — team mode
// stays dependency-free: no @qmd-team-intent-kb/* in the bundle).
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

/** content-type + (optional) per-user bearer — the one auth surface for every call. */
export function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (API_TOKEN !== undefined && API_TOKEN !== '') {
    headers['authorization'] = `Bearer ${API_TOKEN}`;
  }
  return headers;
}

/** Map a non-OK brain-API response to a clear, role-aware message (no silent failures). */
export async function errorResult(res: Response): Promise<ReturnType<typeof jsonResult>> {
  // Read the body stream ONCE as text, then parse — calling res.json() then
  // res.text() in a fallback throws "body stream already read" and loses non-JSON
  // error bodies (plain text / HTML error pages).
  let detail = '';
  try {
    const text = await res.text();
    try {
      const b = JSON.parse(text) as { error?: unknown };
      detail = typeof b.error === 'string' ? b.error : text;
    } catch {
      detail = text;
    }
  } catch {
    detail = '';
  }
  const msg =
    res.status === 401
      ? 'team token rejected — check TEAMKB_API_TOKEN'
      : res.status === 403
        ? 'this action needs an ADMIN token; your member token can propose but not promote/transition — nothing was applied'
        : res.status === 422
          ? `the brain declined it: ${detail}`
          : `request failed (${res.status})${detail ? ': ' + detail : ''}`;
  return jsonResult({ ok: false, status: res.status, error: msg });
}

// ─── IDEMPOTENCY + DURABLE OUTBOX (jfv.9 + session-stable seam) ───────────────
// An automated/hook-driven capture must neither DUPLICATE nor SILENTLY LOSE.
//
// Identity (Property 1):
//  • When sessionId is present: UUIDv5 over (tenant, sessionId, "session-end") so
//    the key exists BEFORE content. Re-distillation / re-serialization cannot mint
//    a second id for the same session (Alex Spinov seam review).
//  • When sessionId is absent (manual /brain-save): fall back to
//    (tenant, title, content) for content-stable ad-hoc captures.
//
// Outbox (Property 2): stores the FINAL serialized POST body bytes (not a rebuild
// recipe). Drain POSTs that file verbatim — never re-derives id or re-builds the
// candidate from title/content args. A durable outbox that stored "intent" and
// rebuilt on drain would quietly reintroduce the Property 1 failure mode.

// Fixed namespace UUID for candidate-id derivation (RFC-4122 §4.3 UUIDv5 seed).
const CANDIDATE_ID_NAMESPACE = '6ba7b8f0-9dad-11d1-80b4-00c04fd430c8';

/** RFC-4122 UUIDv5 (SHA-1) — dependency-free (team mode pulls no uuid package). */
function uuidv5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const h = createHash('sha1').update(ns).update(name, 'utf8').digest().subarray(0, 16);
  h[6] = (h[6]! & 0x0f) | 0x50; // version 5
  h[8] = (h[8]! & 0x3f) | 0x80; // RFC-4122 variant
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/**
 * Deterministic candidate id.
 * - With sessionId: stable before content. Include learningIndex (0..N) so a
 *   multi-learning SessionEnd can mint up to N distinct slots; re-distill of the
 *   *same* slot collapses. Without learningIndex, defaults to 0 (single-slot).
 * - Without sessionId: content-derived (manual /brain-save; backward compatible).
 */
export function deriveCandidateId(
  tenant: string,
  title: string,
  content: string,
  sessionId?: string,
  learningIndex?: number,
): string {
  const sid = sessionId?.trim();
  if (sid !== undefined && sid !== '') {
    const idx =
      typeof learningIndex === 'number' && Number.isInteger(learningIndex) && learningIndex >= 0
        ? learningIndex
        : 0;
    return uuidv5(`${tenant}\n${sid}\nsession-end\n${idx}`, CANDIDATE_ID_NAMESPACE);
  }
  return uuidv5(`${tenant}\n${title}\n${content}`, CANDIDATE_ID_NAMESPACE);
}

/** The durable-outbox directory (env-overridable for tests). */
export function outboxDir(): string {
  const o = process.env['TEAMKB_OUTBOX_DIR']?.trim();
  return o !== undefined && o !== '' ? o : join(homedir(), '.teamkb-outbox');
}

/**
 * Identity that queued an outbox entry: a hash of the brain URL and bearer token
 * (never the token itself). Queued files carry it as a filename prefix and a drain
 * replays only its own identity's files, so two team-mode clients sharing one
 * outbox directory (a member and an admin, or two scoped members) can never
 * submit each other's captures under the wrong token.
 */
export function outboxIdentityKey(): string {
  const url = (API_URL ?? '').trim().replace(/\/+$/, '');
  return createHash('sha256').update(`${url}\n${API_TOKEN ?? ''}`).digest('hex').slice(0, 16);
}

/** Outbox filename for a candidate queued by this identity. */
export function outboxFileName(candidateId: string): string {
  return `${outboxIdentityKey()}--${candidateId}.json`;
}

/**
 * Queue a candidate that could not be delivered (network throw / 5xx).
 * FREEZES the final JSON body that would have been POSTed — drain replays these
 * bytes, it does not rebuild the candidate. Async + non-blocking.
 */
async function enqueueOutbox(candidate: { id: string }): Promise<boolean> {
  const dir = outboxDir();
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Freeze exact POST body (not args-to-rebuild). Filename is advisory; body is authority.
    const body = JSON.stringify(candidate);
    await writeFile(join(dir, outboxFileName(candidate.id)), body, { mode: 0o600 });
    return true;
  } catch (e) {
    process.stderr.write(
      `[governed-brain:team] outbox enqueue failed: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return false;
  }
}

// A drain runs at most ONE at a time: concurrent captures (two overlapping tool
// calls) must not both process the same outbox file and double-POST it.
let draining = false;
// Report files from other identities (or from before identity keys) once per process.
let reportedForeignOutbox = false;

/**
 * Drain the outbox: re-POST each queued candidate. Remove on a definitive outcome
 * (2xx delivered, or a NON-transient 4xx permanent reject — logged); STOP (keep the
 * rest queued) on a TRANSIENT status (5xx, or 429/408 rate-limit/timeout) or a
 * network throw. Async, non-blocking, single-flight, and never throws — a drain
 * failure must not fail the capture that triggered it.
 */
export async function drainOutbox(): Promise<number> {
  if (API_URL === undefined || API_URL === '') return 0;
  if (draining) return 0; // single-flight guard
  draining = true;
  try {
    const dir = outboxDir();
    let files: string[];
    const own = `${outboxIdentityKey()}--`;
    try {
      const queued = (await readdir(dir)).filter((f) => f.endsWith('.json'));
      files = queued.filter((f) => f.startsWith(own));
      const foreign = queued.length - files.length;
      if (foreign > 0 && !reportedForeignOutbox) {
        reportedForeignOutbox = true;
        process.stderr.write(
          `[governed-brain:team] outbox: ${foreign} queued capture(s) belong to another identity or predate identity keys; not replayed under this token\n`,
        );
      }
    } catch {
      return 0; // dir absent / unreadable → nothing to drain
    }
    let cleared = 0;
    for (const f of files) {
      const path = join(dir, f);
      let body: string;
      try {
        body = await readFile(path, 'utf8');
        JSON.parse(body); // validate — a corrupt file is dropped below, not retried forever
      } catch {
        await unlink(path).catch(() => {});
        continue;
      }
      let res: Response;
      try {
        res = await fetch(`${API_URL.replace(/\/+$/, '')}/api/candidates`, {
          method: 'POST',
          headers: authHeaders(),
          body,
        });
      } catch {
        break; // still offline — keep this + the rest queued
      }
      // 429 (rate-limited) + 408 (timeout) are TRANSIENT — keep them queued and retry
      // later, exactly like a 5xx. Only a non-transient 4xx (validation/auth) is a
      // permanent reject worth dropping.
      const transient = res.status === 429 || res.status === 408;
      if (res.ok || (res.status >= 400 && res.status < 500 && !transient)) {
        if (!res.ok) {
          process.stderr.write(`[governed-brain:team] outbox: dropping ${f} on ${res.status} (permanent)\n`);
        }
        await unlink(path)
          .then(() => {
            cleared++;
          })
          .catch(() => {});
      } else {
        break; // 5xx or transient 4xx — retry on a later drain
      }
    }
    return cleared;
  } finally {
    draining = false;
  }
}

interface CitedHit {
  citation: string;
  snippet: string;
  score: number;
  title?: string;
  collection?: string;
}

/**
 * Query the team brain and return an MCP result. Errors are SURFACED, never
 * swallowed into an empty hit set: a rejected token, a dead API, and being
 * off-tailnet each produce a distinct, visible error (the exact shaping
 * capture/transition already use) instead of a silent count:0 that reads like
 * "the brain has nothing for you."
 */
export async function search(
  query: string,
  scope: string,
  limit: number,
): Promise<ReturnType<typeof jsonResult>> {
  if (API_URL === undefined || API_URL === '') {
    return jsonResult({ ok: false, error: 'unconfigured — set TEAMKB_API_URL to your team brain' });
  }
  const tenantId = await teamTenant();
  if (tenantId === undefined) return jsonResult({ ok: false, error: NO_TENANT });
  const url = `${API_URL.replace(/\/+$/, '')}/api/search`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: authHeaders(),
      // Send the tenant — the API's /api/search scopes qmd by tenantId and returns
      // ZERO hits without it (unlike capture, which carried tenantId in the candidate).
      // A scoped teammate token still has its tenantId validated server-side by the
      // tenancy guard.
      body: JSON.stringify({ query, scope, tenantId, pagination: { page: 1, pageSize: limit } }),
    });
  } catch (e) {
    // fetch() itself threw — dead API, off-tailnet, DNS failure. Surface it.
    return jsonResult({
      ok: false,
      error: `could not reach the brain API: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  // Non-OK response — role-aware message (401 → token rejected, 403 → admin-only,
  // …), identical shaping to brain_capture / brain_transition. Never return empty.
  if (!res.ok) return errorResult(res);
  const body = (await res.json()) as {
    indexed?: boolean;
    hits?: Array<{
      citation?: string;
      snippet?: string;
      score?: number;
      title?: string;
      collection?: string;
    }>;
  };
  const results: CitedHit[] = (body.hits ?? [])
    .filter((h) => typeof h.citation === 'string' && h.citation.length > 0)
    .map((h) => ({
      citation: h.citation as string,
      snippet: typeof h.snippet === 'string' ? h.snippet : '',
      score: typeof h.score === 'number' ? h.score : 0,
      title: h.title,
      collection: h.collection,
    }));
  // A team brain that keeps no search index for this tenant answers
  // `indexed: false`. Pass that on, so an empty result is not read as "nothing
  // matched".
  if (body.indexed === false) {
    return jsonResult({
      source: 'brain-api',
      query,
      scope,
      count: 0,
      results: [],
      indexed: false,
      note: `the team brain keeps no search index for tenant ${tenantId}, so search there returns nothing`,
    });
  }
  return jsonResult({ source: 'brain-api', query, scope, count: results.length, results });
}

/**
 * team-mode connectivity probe. Calls the brain's health route (GET /api/health,
 * auth-exempt server-side) so a teammate can answer "am I connected, in team
 * mode, with a token?" without touching any brain data. Read-only.
 */
export async function status(): Promise<ReturnType<typeof jsonResult>> {
  const tokenSet = API_TOKEN !== undefined && API_TOKEN !== '';
  if (API_URL === undefined || API_URL === '') {
    return jsonResult({
      mode: 'team',
      apiUrl: null,
      tokenSet,
      healthy: false,
      version: null,
      error: 'unconfigured — set TEAMKB_API_URL to your team brain',
    });
  }
  const apiUrl = API_URL.replace(/\/+$/, '');
  let res: Response;
  try {
    res = await fetch(`${apiUrl}/api/health`, { method: 'GET' });
  } catch (e) {
    return jsonResult({
      mode: 'team',
      apiUrl,
      tokenSet,
      healthy: false,
      version: null,
      error: `could not reach the brain API: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  let version: string | null = null;
  try {
    const b = (await res.json()) as { version?: unknown };
    if (typeof b.version === 'string') version = b.version;
  } catch {
    version = null;
  }
  // healthy tracks the HTTP status: the health route replies 200 healthy / 503 degraded.
  return jsonResult({ mode: 'team', apiUrl, tokenSet, healthy: res.ok, version });
}

/**
 * Team-mode audit verification (bead gy905.12). Reads the server's integrity
 * summary from GET /api/audit/receipt-tip, which runs the hash-chain verifier
 * over audit_events on every call. Member-readable and content-safe: counts and
 * the chain tip hash only. The server answers 503 with the same integrity block
 * when it finds a tamper signature, so that body is surfaced, not discarded.
 */
export async function auditVerify(): Promise<ReturnType<typeof jsonResult>> {
  if (API_URL === undefined || API_URL === '') {
    return jsonResult({ ok: false, error: 'unconfigured — set TEAMKB_API_URL to your team brain' });
  }
  let res: Response;
  try {
    res = await fetch(`${API_URL.replace(/\/+$/, '')}/api/audit/receipt-tip`, {
      method: 'GET',
      headers: authHeaders(),
    });
  } catch (e) {
    return jsonResult({
      ok: false,
      error: `could not reach the brain API: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  if (!res.ok && res.status !== 503) return errorResult(res);
  let body: {
    current?: { hash?: string; sequence?: number } | null;
    integrity?: {
      status?: string;
      checkedRows?: number;
      unverifiedRows?: number;
      orderingForks?: number;
      tamperBreaks?: number;
    };
  };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return jsonResult({ ok: false, error: 'the brain returned an unreadable (non-JSON) audit response' });
  }
  if (body.integrity === undefined) {
    return jsonResult({ ok: false, error: 'the brain returned no integrity summary' });
  }
  return jsonResult({
    ok: res.ok,
    source: 'brain-api',
    chain: 'audit_events',
    integrity: body.integrity,
    tip: body.current ?? null,
    scope:
      'Server hash-chain check only. The anchor-log cross-check runs in local mode (brain_audit_verify there).',
  });
}

const server = new McpServer({ name: 'governed-brain', version: VERSION });

/**
 * Admin-only tools, kept by name so team mode can hide them from a member token
 * (bead gy905.13). The server's 403 remains the enforcement; this only stops
 * members from being offered calls that will always be refused.
 */
export const adminTools: Record<string, RegisteredTool> = {};

server.tool(
  'brain_search',
  'Search your team\'s governed knowledge brain and return qmd:// citations. Every hit is anchored to a verifiable source — receipts, not recall. Read-only; curated scope by default. Proxies to the governed brain over the tailnet (team mode).',
  {
    query: z.string().min(1).describe('Natural-language search query'),
    scope: z
      .enum(['curated', 'all', 'inbox', 'archived'])
      .optional()
      .describe('Search scope: curated (default), all, inbox, or archived'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe('Maximum number of cited hits to return (default 10)'),
  },
  async (params) => search(params.query, params.scope ?? 'curated', params.limit ?? 10),
);

server.tool(
  'brain_status',
  'Check your connection to the team brain: are you in team mode, is TEAMKB_API_URL reachable, and is a per-user token set? Calls the brain\'s health probe (no auth) and reports { mode, apiUrl, tokenSet, healthy, version }. Read-only — no query, touches no data.',
  {},
  async () => status(),
);

server.tool(
  'brain_audit_verify',
  "Verify the team brain's governance receipt chain. The server re-walks its SHA-256 hash chain over audit_events and reports tamper signatures, ordering forks and unverified legacy rows, plus the current chain tip. Read-only, member-allowed. Checks integrity of the chain, not the truth of its content.",
  {},
  async () => auditVerify(),
);

// ─── WRITE (team mode: member proposes, the server disposes) ──────────────────

/**
 * Propose a candidate to the team brain (exported for unit testing). Idempotent +
 * durable: session-stable id when sessionId is set; content-derived otherwise.
 * Network throw / 5xx freezes the POST body in the durable outbox; success drains.
 * Response includes `intake` when the server reports created vs already_exists.
 */
export async function capture(
  title: string,
  content: string,
  category: string | undefined,
  filePaths: string[] | undefined,
  sessionId?: string,
  learningIndex?: number,
  subjects?: string[],
  derivedFromCandidateId?: string,
): Promise<ReturnType<typeof jsonResult>> {
  if (API_URL === undefined || API_URL === '') {
    return jsonResult({ ok: false, error: 'unconfigured — set TEAMKB_API_URL to your team brain' });
  }
  // Subject keys are validated BEFORE anything is built, sent, or queued: a bad
  // key must never reach the durable outbox (it would be replayed and rejected
  // forever) and a typo'd key silently supersedes nothing server-side.
  const subjectCheck = validateSubjects(subjects);
  if (!subjectCheck.ok) return jsonResult({ ok: false, error: subjectCheck.error });
  // Build the FULL MemoryCandidate client-side once. This object (serialized) is
  // what gets POSTed and, on failure, FROZEN in the outbox — drain never rebuilds it.
  // The H1 origin token binds (id, tenantId, capturedAt); freezing the body means
  // an outbox replay re-sends the SAME identity tuple + token, so the attestation
  // stays valid across retries.
  const tenantId = await teamTenant();
  if (tenantId === undefined) return jsonResult({ ok: false, error: NO_TENANT });
  const candidateId = deriveCandidateId(tenantId, title, content, sessionId, learningIndex);
  const capturedAt = new Date().toISOString();
  const candidate = {
    id: candidateId,
    status: 'inbox',
    source: 'mcp',
    content,
    title,
    category: category ?? 'reference',
    trustLevel: 'medium',
    author: { type: 'ai', id: 'governed-brain' },
    tenantId,
    metadata: {
      filePaths: filePaths ?? [],
      tags: [] as string[],
      ...(sessionId?.trim() ? { sessionId: sessionId.trim() } : {}),
      ...(typeof learningIndex === 'number' && Number.isInteger(learningIndex)
        ? { learningIndex }
        : {}),
      // Omitted entirely when none were declared: the body stays byte-identical
      // to a pre-subjects capture, so older servers and outbox replays are unaffected.
      ...(subjectCheck.subjects !== undefined ? { subjects: subjectCheck.subjects } : {}),
      // A cleaned copy of a refused capture names its source. The server checks
      // it and stamps the original proposer; the client never sends the author.
      ...(derivedFromCandidateId?.trim()
        ? { derivedFromCandidateId: derivedFromCandidateId.trim() }
        : {}),
    },
    prePolicyFlags: { potentialSecret: false, lowConfidence: false, duplicateSuspect: false },
    capturedAt,
    // H1 write-time provenance — only when the admin distributed the secret.
    // Unset → no origin field at all (unattested; identical to pre-H1 bodies).
    ...(ORIGIN_SECRET !== undefined
      ? {
          origin: {
            tokenHmac: mintOriginToken(ORIGIN_SECRET, candidateId, tenantId, capturedAt),
            channel: TEAM_ORIGIN_CHANNEL,
            mintedAt: capturedAt,
          },
        }
      : {}),
  };
  const body = JSON.stringify(candidate);
  let res: Response;
  try {
    res = await fetch(`${API_URL.replace(/\/+$/, '')}/api/candidates`, {
      method: 'POST',
      headers: authHeaders(),
      body,
    });
  } catch (e) {
    // API unreachable (dead / off-tailnet). DON'T drop it — freeze body in outbox.
    const queued = await enqueueOutbox(candidate);
    return jsonResult({
      ok: queued,
      queued,
      candidateId: candidate.id,
      tenantId,
      message: queued
        ? `Could not reach the brain (${e instanceof Error ? e.message : String(e)}). Queued to the durable outbox — it will be sent on the next successful capture. Nothing was lost.`
        : `Could not reach the brain (${e instanceof Error ? e.message : String(e)}) AND could not write the durable outbox — this capture was NOT saved. Please retry.`,
    });
  }
  if (!res.ok) {
    // 5xx = transient server error → queue (retry later). 4xx = a real rejection
    // (validation/auth/disclosure) → surface it; queuing would just loop.
    // Note: 200 already_exists is res.ok — handled below.
    if (res.status >= 500) {
      const queued = await enqueueOutbox(candidate);
      return jsonResult({
        ok: queued,
        queued,
        candidateId: candidate.id,
        tenantId,
        message: queued
          ? `The brain returned ${res.status}. Queued to the durable outbox — it will be retried on the next successful capture. Nothing was lost.`
          : `The brain returned ${res.status} AND the durable outbox write failed — this capture was NOT saved. Please retry.`,
      });
    }
    return errorResult(res);
  }
  // Delivered (201 created or 200 already_exists). Read body once, then drain.
  let intake: string | undefined;
  try {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text) as { intake?: string };
      if (typeof parsed.intake === 'string') intake = parsed.intake;
    } catch {
      /* non-JSON body — still ok */
    }
  } catch {
    intake = undefined;
  }
  const drained = await drainOutbox();
  // Prefer body.intake for knowledge; do not invent already_exists from bare 200
  // (old servers / proxies may return 200 without meaning collapse).
  const known =
    intake === 'created' || intake === 'already_exists'
      ? intake
      : res.status === 201
        ? 'created'
        : 'unknown';
  const already = known === 'already_exists';
  return jsonResult({
    ok: true,
    candidateId: candidate.id,
    tenantId,
    intake: known,
    alreadyExists: already,
    ...(drained > 0 ? { outboxDrained: drained } : {}),
    message: already
      ? 'Idempotent: this proposal already exists in the team brain inbox (same session slot or same content). Safe to retry; not a new capture.'
      : known === 'unknown'
        ? 'Proposed to the team brain inbox (server did not report created vs already_exists). This is a PROPOSAL — not durable memory until promoted.'
        : "Proposed to the team brain inbox. This is a PROPOSAL — the server's scheduled govern pass runs the deterministic pipeline over it: an admin's capture can be promoted, a member's goes to the admin review queue. It is not durable memory, and search does not show it, until it is promoted.",
  });
}

server.tool(
  'brain_capture',
  "Propose a fact, decision, pattern, or convention to your team's governed brain — a PROPOSAL, not a promotion. Member-allowed: the server queues it as a candidate and the deterministic govern pipeline disposes; it is not durable memory until promoted. Proxies to the brain over the tailnet (team mode). For SessionEnd: pass sessionId + learningIndex (0..4) so each learning is its own slot and re-distill of that slot collapses.",
  {
    title: z.string().min(1).describe('Short, specific title for the memory'),
    content: z.string().min(1).describe('The fact to remember, in full'),
    category: z.enum(CATEGORIES).optional().describe('Memory category (default: reference)'),
    filePaths: z.array(z.string()).optional().describe('Related file paths, if any'),
    subjects: SUBJECTS_PARAM,
    sessionId: z
      .string()
      .optional()
      .describe(
        'Stable session id (Claude Code session). With learningIndex, forms a per-learning slot so re-distill does not duplicate and multi-learning sessions keep separate rows.',
      ),
    learningIndex: z
      .number()
      .int()
      .min(0)
      .max(4)
      .optional()
      .describe(
        '0-based index of this learning within the session (SessionEnd: 0..4 for up to 5 learnings). Defaults to 0 when sessionId is set.',
      ),
    derivedFromCandidateId: z
      .string()
      .uuid()
      .optional()
      .describe(
        'Only when re-proposing a cleaned copy of a capture the rules refused: the refused candidate id. The server records the original proposer from it.',
      ),
  },
  async (params) =>
    capture(
      params.title,
      params.content,
      params.category,
      params.filePaths,
      params.sessionId,
      params.learningIndex,
      params.subjects,
      params.derivedFromCandidateId,
    ),
);

adminTools['brain_transition'] = server.tool(
  'brain_transition',
  'Change the lifecycle state of an existing governed memory (e.g. retire an outdated one). ADMIN-ONLY in team mode — a member token gets a clear 403 and nothing is applied. The server writes a hash-chained audit event. Valid moves: active→{deprecated,superseded,archived}, deprecated→{active,archived}, superseded→archived.',
  {
    memoryId: z.string().uuid().describe('UUID of the memory to transition'),
    to: z.enum(['active', 'deprecated', 'superseded', 'archived']).describe('Target lifecycle state'),
    reason: z.string().min(1).describe('Human-readable justification (lands in the audit trail)'),
    actor: z
      .string()
      .optional()
      .describe('Ignored by current team brains, which record the calling token\'s identity in the receipt'),
    supersededBy: z.string().uuid().optional().describe('Required UUID when transitioning to "superseded"'),
  },
  async (params) => {
    if (API_URL === undefined || API_URL === '') {
      return jsonResult({ ok: false, error: 'unconfigured — set TEAMKB_API_URL to your team brain' });
    }
    // The transition route expects an Author OBJECT (not local mode's string).
    const body: Record<string, unknown> = {
      to: params.to,
      reason: params.reason,
      actor: { type: 'human', id: params.actor ?? 'owner' },
    };
    if (params.supersededBy !== undefined) body['supersededBy'] = params.supersededBy;
    let res: Response;
    try {
      res = await fetch(`${API_URL.replace(/\/+$/, '')}/api/memories/${params.memoryId}/transition`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(body),
      });
    } catch (e) {
      return jsonResult({ ok: false, error: `could not reach the brain API: ${e instanceof Error ? e.message : String(e)}` });
    }
    if (!res.ok) return errorResult(res);
    return jsonResult({
      ok: true,
      memoryId: params.memoryId,
      to: params.to,
      message: 'Transition applied; hash-chained audit event written server-side.',
    });
  },
);

// ─── ADMIN INBOX (team mode: review + dispose the quarantined queue) ──────────
// The last mile of team capture (jfv.8 / 014-AT-DECR): member proposals land
// QUARANTINED by the nightly govern sweep and, without these, rot unreviewed.
// brain_inbox lists them; brain_approve / brain_reject dispose them. All three are
// ADMIN-ONLY (a member token gets a clear 403 via errorResult) and HTTP-proxy only
// — no sqlite, so team mode stays install-free. The deterministic pipeline OWNS the
// transition: brain_approve's promote re-runs the govern rules server-side
// (dedupe/policy/secret-scan) as a hard floor the caller cannot override, and every
// decision is a hash-chained receipt naming the acting token as the actor.
//
// Handlers are exported (like search/status) so they are unit-testable against a
// stubbed fetch. Tenant defaults to teamTenant(); an explicit tenantId overrides.

/** Resolve the target tenant: an explicit non-empty override, else the team tenant. */
async function resolveTenant(tenantId: string | undefined): Promise<string | undefined> {
  const t = tenantId?.trim();
  return t !== undefined && t !== '' ? t : teamTenant();
}

type InboxRow = {
  id?: string;
  title?: string;
  content?: string;
  category?: string;
  author?: { id?: string } | string;
  capturedAt?: string;
};

/**
 * The review queue (admin), in two parts, quarantined first:
 * - `quarantined` — member proposals and holds;
 * - `inbox` — candidates the govern sweep left in the inbox because a rule flagged
 *   them for something no hold covers (an internal path or hostname, a contradiction).
 *   Local review lists these as pending; without this second read a team reviewer
 *   never saw them and they stayed undecided. The API promotes and rejects both
 *   statuses (approve re-runs the rules, so a flagged one is refused until cleaned).
 * Each row carries its `status`. Returns a compact per-candidate view.
 */
/**
 * Per-row content cap for brain_inbox. A reviewer must read what it judges (without
 * the body the nightly agent could only stop), but 200 full bodies would swamp its
 * context. Captures are typically well under this; longer ones are marked truncated.
 */
const INBOX_CONTENT_MAX = 4000;

export async function listInbox(
  tenantId: string | undefined,
  limit: number,
): Promise<ReturnType<typeof jsonResult>> {
  if (API_URL === undefined || API_URL === '') {
    return jsonResult({ ok: false, error: 'unconfigured — set TEAMKB_API_URL to your team brain' });
  }
  const tenant = await resolveTenant(tenantId);
  if (tenant === undefined) return jsonResult({ ok: false, error: NO_TENANT });
  const candidates: Array<{
    id: string;
    status: 'quarantined' | 'inbox';
    title: string;
    content: string;
    contentTruncated: boolean;
    category: string;
    author: string;
    capturedAt: string;
  }> = [];
  for (const status of ['quarantined', 'inbox'] as const) {
    const url =
      `${API_URL.replace(/\/+$/, '')}/api/candidates` +
      `?status=${status}&tenantId=${encodeURIComponent(tenant)}`;
    let res: Response;
    try {
      res = await fetch(url, { method: 'GET', headers: authHeaders() });
    } catch (e) {
      return jsonResult({ ok: false, error: `could not reach the brain API: ${e instanceof Error ? e.message : String(e)}` });
    }
    // Either read failing fails the whole list: a partial queue must not look complete.
    if (!res.ok) return errorResult(res);
    let rows: InboxRow[];
    try {
      // A 2xx with an unreadable (non-JSON) body must not crash the tool — surface it.
      rows = (await res.json()) as InboxRow[];
    } catch {
      return jsonResult({ ok: false, error: 'the brain returned an unreadable (non-JSON) inbox response' });
    }
    for (const r of Array.isArray(rows) ? rows : []) {
      if (typeof r.id !== 'string' || r.id.length === 0) continue;
      const body = typeof r.content === 'string' ? r.content : '';
      candidates.push({
        id: r.id,
        status,
        title: typeof r.title === 'string' ? r.title : '',
        content: body.slice(0, INBOX_CONTENT_MAX),
        contentTruncated: body.length > INBOX_CONTENT_MAX,
        category: typeof r.category === 'string' ? r.category : '',
        author:
          typeof r.author === 'object' && r.author !== null ? (r.author.id ?? '') : (r.author ?? ''),
        capturedAt: typeof r.capturedAt === 'string' ? r.capturedAt : '',
      });
    }
  }
  const shown = candidates.slice(0, limit);
  return jsonResult({ ok: true, tenantId: tenant, count: shown.length, candidates: shown });
}

/** Promote a quarantined candidate to durable memory through the govern gate (admin). */
export async function approveCandidate(
  candidateId: string,
  tenantId: string | undefined,
  reason: string,
): Promise<ReturnType<typeof jsonResult>> {
  if (API_URL === undefined || API_URL === '') {
    return jsonResult({ ok: false, error: 'unconfigured — set TEAMKB_API_URL to your team brain' });
  }
  const tenant = await resolveTenant(tenantId);
  if (tenant === undefined) return jsonResult({ ok: false, error: NO_TENANT });
  let res: Response;
  try {
    res = await fetch(
      `${API_URL.replace(/\/+$/, '')}/api/candidates/${encodeURIComponent(candidateId)}/promote` +
        `?tenantId=${encodeURIComponent(tenant)}`,
      {
        method: 'POST',
        headers: authHeaders(),
        // actorType:'ai' — this is the review AGENT proxying; the SERVER derives
        // the actor id from the authenticated token, so it can't be spoofed here.
        body: JSON.stringify({ reason, actorType: 'ai' }),
      },
    );
  } catch (e) {
    return jsonResult({ ok: false, error: `could not reach the brain API: ${e instanceof Error ? e.message : String(e)}` });
  }
  if (!res.ok) return errorResult(res);
  // The promotion already SUCCEEDED (2xx). An unreadable/null body must not turn a
  // real promotion into an error — just report ok without the memory id.
  let memory: { id?: string } | null = null;
  try {
    memory = (await res.json()) as { id?: string } | null;
  } catch {
    memory = null;
  }
  return jsonResult({
    ok: true,
    candidateId,
    memoryId: memory?.id,
    tenantId: tenant,
    message:
      'Promoted to durable team memory — it passed the deterministic govern rules and a hash-chained receipt names you as the approving actor.',
  });
}

/** Retire a quarantined candidate as `rejected` (admin) — a marker, never a delete. */
export async function rejectCandidate(
  candidateId: string,
  tenantId: string | undefined,
  reason: string,
): Promise<ReturnType<typeof jsonResult>> {
  if (API_URL === undefined || API_URL === '') {
    return jsonResult({ ok: false, error: 'unconfigured — set TEAMKB_API_URL to your team brain' });
  }
  const tenant = await resolveTenant(tenantId);
  if (tenant === undefined) return jsonResult({ ok: false, error: NO_TENANT });
  let res: Response;
  try {
    res = await fetch(
      `${API_URL.replace(/\/+$/, '')}/api/candidates/${encodeURIComponent(candidateId)}/reject` +
        `?tenantId=${encodeURIComponent(tenant)}`,
      {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ reason, actorType: 'ai' }),
      },
    );
  } catch (e) {
    return jsonResult({ ok: false, error: `could not reach the brain API: ${e instanceof Error ? e.message : String(e)}` });
  }
  if (!res.ok) return errorResult(res);
  return jsonResult({
    ok: true,
    candidateId,
    tenantId: tenant,
    message: 'Retired as rejected (row preserved); a hash-chained receipt names you + your reason.',
  });
}

adminTools['brain_inbox'] = server.tool(
  'brain_inbox',
  "List your team brain's review queue, awaiting an admin's promote/reject: quarantined candidates (member proposals and holds) first, then inbox candidates the govern sweep left because a rule flagged them (an internal path, hostname or contradiction; approval is refused until a cleaned copy is captured). ADMIN-ONLY in team mode (a member token gets a clear 403). Read-only; returns { id, status, title, content (first 4000 chars), contentTruncated, category, author, capturedAt } per candidate so you can review then brain_approve / brain_reject by id. Proxies to the governed brain over the tailnet.",
  {
    tenantId: z.string().optional().describe('Tenant to inspect (default: the team tenant)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe('Max candidates to return (default 50)'),
  },
  async (params) => listInbox(params.tenantId, params.limit ?? 50),
);

adminTools['brain_approve'] = server.tool(
  'brain_approve',
  "Promote a quarantined candidate to durable team memory — the agent-review 'this is worth keeping' verdict. ADMIN-ONLY (member token → 403, nothing applied). The server re-runs the deterministic govern rules (dedupe / policy / secret-scan) as a hard floor you CANNOT override, then writes a hash-chained receipt naming you (the acting token) + your reason. A secret or duplicate is refused server-side (422) — it cannot be laundered through an approval.",
  {
    candidateId: z.string().uuid().describe('UUID of the quarantined candidate (from brain_inbox)'),
    tenantId: z.string().optional().describe('Tenant the candidate belongs to (default: the team tenant)'),
    reason: z.string().min(1).describe('Why it should become durable memory (lands in the receipt)'),
  },
  async (params) => approveCandidate(params.candidateId, params.tenantId, params.reason),
);

adminTools['brain_reject'] = server.tool(
  'brain_reject',
  "Retire a quarantined candidate as noise WITHOUT promoting it — the agent-review 'don't keep proposing this' verdict. ADMIN-ONLY (member token → 403). Non-destructive: the candidate row survives (never deleted), stamped `rejected`, and a hash-chained receipt names you + your reason. Proxies to the governed brain over the tailnet.",
  {
    candidateId: z.string().uuid().describe('UUID of the quarantined candidate (from brain_inbox)'),
    tenantId: z.string().optional().describe('Tenant the candidate belongs to (default: the team tenant)'),
    reason: z.string().min(1).describe('Why it is being retired (lands in the receipt)'),
  },
  async (params) => rejectCandidate(params.candidateId, params.tenantId, params.reason),
);

// ─── HUMAN-ESCALATION HOLDS (team mode: see the queue, attach a recommendation) ─
// K6 (registrar decision 053-AT-DECR, reusing 014-AT-DECR's recommend /
// pipeline-owns split). The deterministic pipeline puts a candidate on a BOUNDED
// hold when an audience or secret question can be detected but not decided.
// These two tools let an admin's session SEE the queue and ATTACH A
// RECOMMENDATION. There is deliberately NO resolve tool: releasing or rejecting a
// hold is a person's decision (it chooses the audience), and an MCP tool call is
// a model emitting it. A person resolves with `curator-cli holds resolve` or
// `POST /api/holds/:candidateId/resolve` under their own token; the server
// refuses agent tokens there. Both tools are ADMIN-ONLY and HTTP-proxy only.

const AUDIENCES = ['tenant', 'admins', 'owner'] as const;

/** List the open human-escalation holds (admin). Never returns candidate content. */
export async function listHolds(
  tenantId: string | undefined,
  limit: number,
): Promise<ReturnType<typeof jsonResult>> {
  if (API_URL === undefined || API_URL === '') {
    return jsonResult({ ok: false, error: 'unconfigured — set TEAMKB_API_URL to your team brain' });
  }
  const tenant = await resolveTenant(tenantId);
  if (tenant === undefined) return jsonResult({ ok: false, error: NO_TENANT });
  let res: Response;
  try {
    res = await fetch(
      `${API_URL.replace(/\/+$/, '')}/api/holds?tenantId=${encodeURIComponent(tenant)}`,
      { method: 'GET', headers: authHeaders() },
    );
  } catch (e) {
    return jsonResult({ ok: false, error: `could not reach the brain API: ${e instanceof Error ? e.message : String(e)}` });
  }
  if (!res.ok) return errorResult(res);
  type HoldsBody = { maxActive?: unknown; hiddenAboveStanding?: unknown; holds?: unknown } | null;
  let body: HoldsBody;
  try {
    body = (await res.json()) as HoldsBody;
  } catch {
    return jsonResult({ ok: false, error: 'the brain returned an unreadable (non-JSON) holds response' });
  }
  const rows = Array.isArray(body?.holds) ? (body.holds as Array<Record<string, unknown>>) : [];
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const holds = rows
    .filter((r) => typeof r['candidateId'] === 'string' && r['candidateId'].length > 0)
    .slice(0, limit)
    .map((r) => ({
      candidateId: r['candidateId'] as string,
      title: text(r['title']),
      category: text(r['category']),
      declaredAudience: text(r['declaredAudience']),
      recommendedAudience: text(r['recommendedAudience']),
      triggers: list(r['triggers']),
      matchedPatterns: list(r['matchedPatterns']),
      heldAt: text(r['heldAt']),
      expiresAt: text(r['expiresAt']),
      expired: r['expired'] === true,
      recommendations: Array.isArray(r['recommendations']) ? r['recommendations'].length : 0,
    }));
  return jsonResult({
    ok: true,
    tenantId: tenant,
    count: holds.length,
    maxActive: typeof body?.maxActive === 'number' ? body.maxActive : undefined,
    hiddenAboveStanding:
      typeof body?.hiddenAboveStanding === 'number' ? body.hiddenAboveStanding : 0,
    holds,
    note: 'A person resolves a hold (curator-cli holds resolve, or POST /api/holds/:candidateId/resolve). This session can only recommend.',
  });
}

/** Attach a recommendation to a hold (admin). Advice only: it changes no state. */
export async function recommendOnHold(
  candidateId: string,
  tenantId: string | undefined,
  verdict: 'release' | 'reject',
  audience: (typeof AUDIENCES)[number] | undefined,
  reasoning: string,
): Promise<ReturnType<typeof jsonResult>> {
  if (API_URL === undefined || API_URL === '') {
    return jsonResult({ ok: false, error: 'unconfigured — set TEAMKB_API_URL to your team brain' });
  }
  const tenant = await resolveTenant(tenantId);
  if (tenant === undefined) return jsonResult({ ok: false, error: NO_TENANT });
  const body: Record<string, unknown> = { verdict, reasoning, actorType: 'ai' };
  if (audience !== undefined) body['audience'] = audience;
  let res: Response;
  try {
    res = await fetch(
      `${API_URL.replace(/\/+$/, '')}/api/holds/${encodeURIComponent(candidateId)}/recommend` +
        `?tenantId=${encodeURIComponent(tenant)}`,
      { method: 'POST', headers: authHeaders(), body: JSON.stringify(body) },
    );
  } catch (e) {
    return jsonResult({ ok: false, error: `could not reach the brain API: ${e instanceof Error ? e.message : String(e)}` });
  }
  if (!res.ok) return errorResult(res);
  // The recommendation is recorded (2xx). An unreadable body must not turn that into an error.
  type Recorded = { auditEventId?: unknown; duplicate?: unknown } | null;
  let recorded: Recorded = null;
  try {
    recorded = (await res.json()) as Recorded;
  } catch {
    recorded = null;
  }
  return jsonResult({
    ok: true,
    candidateId,
    tenantId: tenant,
    verdict,
    ...(audience !== undefined ? { audience } : {}),
    auditEventId: typeof recorded?.auditEventId === 'string' ? recorded.auditEventId : undefined,
    duplicate: recorded?.duplicate === true,
    message:
      'Recommendation recorded as a hash-chained receipt. Nothing changed: the candidate is still on hold until a person resolves it.',
  });
}

adminTools['brain_holds'] = server.tool(
  'brain_holds',
  "List your team brain's open human-escalation holds — candidates the deterministic pipeline held because an audience or secret question could be detected but not decided. Each is neither promoted nor dropped, and closes UNPROMOTED at its expiry. ADMIN-ONLY (a member token gets a clear 403). Read-only; returns ids, titles, audience tiers, trigger names and the expiry — never content. You cannot resolve a hold from here: a person does that. Use brain_hold_recommend to attach your recommendation.",
  {
    tenantId: z.string().optional().describe('Tenant to inspect (default: the team tenant)'),
    limit: z.number().int().min(1).max(200).optional().describe('Max holds to return (default 50)'),
  },
  async (params) => listHolds(params.tenantId, params.limit ?? 50),
);

adminTools['brain_hold_recommend'] = server.tool(
  'brain_hold_recommend',
  "Attach a recommendation to a held candidate: 'release' (with the audience you would choose) or 'reject', plus your reasoning. ADMIN-ONLY. This is ADVICE: it writes one hash-chained receipt naming you and changes NO state — the candidate stays on hold, unpromoted, until a person with admin or owner standing resolves it. Repeating the same recommendation is a no-op.",
  {
    candidateId: z.string().uuid().describe('UUID of the held candidate (from brain_holds)'),
    tenantId: z.string().optional().describe('Tenant the candidate belongs to (default: the team tenant)'),
    verdict: z.enum(['release', 'reject']).describe('What you would do with it'),
    audience: z
      .enum(AUDIENCES)
      .optional()
      .describe('For a release: the audience you would choose (tenant | admins | owner)'),
    reasoning: z.string().min(1).describe('Why (lands in the receipt)'),
  },
  async (params) =>
    recommendOnHold(
      params.candidateId,
      params.tenantId,
      params.verdict,
      params.audience,
      params.reasoning,
    ),
);

/**
 * Ask the brain which role this token has and hide the admin-only tools from a
 * member. Never throws and never blocks startup: an older server without
 * /api/auth/whoami, a network error, a timeout or any non-member answer leaves
 * every tool visible (the server still enforces roles).
 */
export async function applyRoleToolVisibility(timeoutMs = 3000): Promise<'hidden' | 'unchanged'> {
  if (API_URL === undefined || API_URL === '') return 'unchanged';
  try {
    const res = await fetch(`${API_URL.replace(/\/+$/, '')}/api/auth/whoami`, {
      method: 'GET',
      headers: authHeaders(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return 'unchanged';
    const who = (await res.json()) as { role?: unknown };
    if (who.role !== 'member') return 'unchanged';
    for (const tool of Object.values(adminTools)) tool.disable();
    return 'hidden';
  } catch {
    return 'unchanged';
  }
}

/**
 * Boot team mode: connect the stdio transport. Exported so the dispatcher
 * (src/index.ts) can start it, and invoked directly when this module is the
 * entry point (e.g. running the bundle standalone).
 */
export async function startRemoteServer(): Promise<void> {
  const transport = new StdioServerTransport();
  const shutdown = async (sig: string): Promise<void> => {
    process.stderr.write(`[governed-brain:team] ${sig}, shutting down\n`);
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  await server.connect(transport);
  void applyRoleToolVisibility();
  process.stderr.write(
    `[governed-brain:team] started — brain=${API_URL ?? '(TEAMKB_API_URL unset)'} token=${API_TOKEN ? 'set' : 'none'}\n`,
  );
}
