import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Team-mode remote proxy — the error-surfacing the 6-engineer review flagged.
 *
 * remote-server.ts reads TEAMKB_API_URL / TEAMKB_API_TOKEN into module-level
 * consts at import time, so every scenario that depends on them re-imports a
 * FRESH module copy after stubbing env. `fetch` is stubbed as a dependency — the
 * function under test (errorResult / authHeaders / search) is always the real one.
 */
async function load(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  vi.unstubAllEnvs();
  // A fixed test tenant, so these scenarios exercise their own behaviour rather
  // than the whoami lookup (covered in its own describe block below). Pass
  // TEAMKB_TENANT_ID: undefined to test the lookup.
  for (const [k, v] of Object.entries({ TEAMKB_TENANT_ID: 'team-default', ...env })) vi.stubEnv(k, v);
  return import('./remote-server.js');
}

/** Unwrap the `{ content: [{ text }] }` MCP tool payload back into an object. */
function payload(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('errorResult — non-OK brain responses surface a clear, role-aware message', () => {
  it('401 → token-rejected, never a silent success', async () => {
    const { errorResult } = await load();
    const out = payload(await errorResult(new Response('nope', { status: 401 })));
    expect(out).toMatchObject({ ok: false, status: 401 });
    expect(String(out['error'])).toMatch(/token rejected/i);
  });

  it('403 → member-cannot-promote, nothing applied', async () => {
    const { errorResult } = await load();
    const out = payload(await errorResult(new Response('', { status: 403 })));
    expect(out['status']).toBe(403);
    expect(String(out['error'])).toMatch(/ADMIN token/);
    expect(String(out['error'])).toMatch(/nothing was applied/);
  });

  it('422 → surfaces the brain’s JSON {error} detail', async () => {
    const { errorResult } = await load();
    const body = JSON.stringify({ error: 'duplicate candidate' });
    const out = payload(await errorResult(new Response(body, { status: 422 })));
    expect(out['error']).toBe('the brain declined it: duplicate candidate');
  });

  it('422 → falls back to the raw text body when it is not JSON', async () => {
    const { errorResult } = await load();
    const out = payload(await errorResult(new Response('plain text reason', { status: 422 })));
    expect(out['error']).toBe('the brain declined it: plain text reason');
  });

  it('500 → generic failure carrying the status and detail', async () => {
    const { errorResult } = await load();
    const out = payload(await errorResult(new Response('boom', { status: 500 })));
    expect(out['error']).toBe('request failed (500): boom');
  });
});

describe('authHeaders — the one auth surface', () => {
  it('includes a Bearer token when TEAMKB_API_TOKEN is set', async () => {
    const { authHeaders } = await load({ TEAMKB_API_TOKEN: 'secret-tok' });
    expect(authHeaders()).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer secret-tok',
    });
  });

  it('omits authorization when no token is configured', async () => {
    const { authHeaders } = await load({ TEAMKB_API_TOKEN: undefined });
    const headers = authHeaders();
    expect(headers['content-type']).toBe('application/json');
    expect(headers['authorization']).toBeUndefined();
  });
});

describe('search — proxy to the team brain (errors are SURFACED, never swallowed)', () => {
  it('returns cited hits and drops citation-less entries', async () => {
    const { search } = await load({ TEAMKB_API_URL: 'http://brain:3847' });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              hits: [
                { citation: 'qmd://a', snippet: 'A', score: 0.9, title: 'T', collection: 'c' },
                { snippet: 'no citation — must be dropped' },
                { citation: 'qmd://b' },
              ],
            }),
            { status: 200 },
          ),
      ),
    );
    // search now returns the MCP jsonResult wrapper — unwrap the happy-path payload.
    const out = payload(await search('q', 'curated', 10));
    expect(out['source']).toBe('brain-api');
    expect(out['count']).toBe(2);
    const results = out['results'] as Array<Record<string, unknown>>;
    expect(results[0]).toEqual({
      citation: 'qmd://a',
      snippet: 'A',
      score: 0.9,
      title: 'T',
      collection: 'c',
    });
    // The sparse hit keeps its citation and gets safe defaults for the rest.
    expect(results[1]).toMatchObject({ citation: 'qmd://b', snippet: '', score: 0 });
  });

  it('passes on a team brain that keeps no index for the tenant, so empty is not "no matches"', async () => {
    const { search } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_TENANT_ID: 'probe' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ hits: [], totalCount: 0, indexed: false }), { status: 200 })),
    );
    const out = payload(await search('q', 'curated', 10));
    expect(out['source']).toBe('brain-api');
    expect(out['count']).toBe(0);
    expect(out['indexed']).toBe(false);
    expect(String(out['note'])).toContain('no search index for tenant probe');
  });

  it('adds no indexed flag when the team brain searched the tenant normally', async () => {
    const { search } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_TENANT_ID: 'probe' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ hits: [] }), { status: 200 })));
    const out = payload(await search('q', 'curated', 10));
    expect(out['count']).toBe(0);
    expect(out['indexed']).toBeUndefined();
  });

  // R4 fix (was a characterization gate for the old swallow): search now SURFACES
  // the unconfigured / transport / non-OK cases as a distinct, visible error
  // instead of a silent count:0 that reads like "the brain has nothing for you".
  it('surfaces a visible error (not source=unconfigured) when TEAMKB_API_URL is unset', async () => {
    const { search } = await load({ TEAMKB_API_URL: undefined });
    const out = payload(await search('q', 'curated', 10));
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toContain('unconfigured');
    // The failure must NOT masquerade as a successful empty search.
    expect(out['count']).toBeUndefined();
    expect(out['results']).toBeUndefined();
  });

  it('surfaces a network error (dead API / off-tailnet), never a silent empty result', async () => {
    const { search } = await load({ TEAMKB_API_URL: 'http://brain:3847' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    const out = payload(await search('q', 'all', 5));
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toContain('could not reach the brain API');
    expect(String(out['error'])).toContain('ECONNREFUSED');
    expect(out['count']).toBeUndefined();
    expect(out['results']).toBeUndefined();
  });

  it('surfaces a non-OK (500) response as a role-aware error, never a silent empty result', async () => {
    const { search } = await load({ TEAMKB_API_URL: 'http://brain:3847' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('err', { status: 500 })));
    const out = payload(await search('q', 'curated', 10));
    expect(out['ok']).toBe(false);
    expect(out['status']).toBe(500);
    expect(String(out['error'])).toBe('request failed (500): err');
    expect(out['count']).toBeUndefined();
    expect(out['results']).toBeUndefined();
  });
});

describe('brain_inbox / brain_approve / brain_reject — the admin review surface (jfv.8)', () => {
  it('brain_inbox lists quarantined then sweep-flagged inbox rows, compacted + limited, id-less rows dropped', async () => {
    const { listInbox } = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_API_TOKEN: 'admin-tok',
    });
    const capturedUrl: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        capturedUrl.push(url);
        const rows = url.includes('status=quarantined')
          ? [
              {
                id: 'c1',
                title: 'T1',
                content: 'body one',
                category: 'decision',
                author: { type: 'ai', id: 'ope' },
                capturedAt: '2026-07-11T00:00:00.000Z',
              },
              { title: 'no id — must be dropped' },
            ]
          : [{ id: 'c2', title: 'T2', content: 'x'.repeat(4001), category: 'pattern', author: 'max' }];
        return new Response(JSON.stringify(rows), { status: 200 });
      }),
    );
    const out = payload(await listInbox(undefined, 50));
    // Both reads hit the configured team tenant, quarantined first.
    expect(capturedUrl).toHaveLength(2);
    expect(capturedUrl[0]).toContain('status=quarantined');
    expect(capturedUrl[1]).toContain('status=inbox');
    for (const u of capturedUrl) expect(u).toContain('tenantId=team-default');
    expect(out['ok']).toBe(true);
    expect(out['count']).toBe(2);
    expect(out['candidates']).toEqual([
      {
        id: 'c1',
        status: 'quarantined',
        title: 'T1',
        content: 'body one',
        contentTruncated: false,
        category: 'decision',
        author: 'ope',
        capturedAt: '2026-07-11T00:00:00.000Z',
      },
      {
        id: 'c2',
        status: 'inbox',
        title: 'T2',
        // Capped so a long capture cannot swamp the reviewer's context; marked truncated.
        content: 'x'.repeat(4000),
        contentTruncated: true,
        category: 'pattern',
        author: 'max',
        capturedAt: '',
      },
    ]);
    // limit applies across both parts: quarantined rows come first.
    const one = payload(await listInbox(undefined, 1));
    expect(one['count']).toBe(1);
    expect((one['candidates'] as Array<Record<string, unknown>>)[0]?.['id']).toBe('c1');
  });

  it('brain_inbox fails the whole list when the inbox read fails, never a partial queue', async () => {
    const { listInbox } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_API_TOKEN: 'admin-tok' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('status=quarantined')
          ? new Response(JSON.stringify([{ id: 'c1', title: 'T1' }]), { status: 200 })
          : new Response('err', { status: 500 }),
      ),
    );
    const out = payload(await listInbox(undefined, 50));
    expect(out['ok']).toBe(false);
    expect(out['status']).toBe(500);
    expect(out['candidates']).toBeUndefined();
  });

  it('brain_inbox surfaces a 403 for a member token (admin-only), never a silent empty list', async () => {
    const { listInbox } = await load({ TEAMKB_API_URL: 'http://brain:3847' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })));
    const out = payload(await listInbox('intent-solutions', 50));
    expect(out['ok']).toBe(false);
    expect(out['status']).toBe(403);
    expect(String(out['error'])).toMatch(/ADMIN token/);
    expect(out['candidates']).toBeUndefined();
  });

  it('brain_approve POSTs to /promote with actorType:ai + reason, returns the new memory id', async () => {
    const { approveCandidate } = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_API_TOKEN: 'admin-tok',
    });
    let sentBody: Record<string, unknown> = {};
    let sentUrl = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { body: string }) => {
        sentUrl = url;
        sentBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ id: 'mem-99' }), { status: 200 });
      }),
    );
    const out = payload(await approveCandidate('cand-1', 'team-alpha', 'durable + useful'));
    expect(sentUrl).toContain('/api/candidates/cand-1/promote');
    expect(sentUrl).toContain('tenantId=team-alpha');
    // The agent proxy hints AI; the server owns the actor id (not sent here).
    expect(sentBody).toEqual({ reason: 'durable + useful', actorType: 'ai' });
    expect(out['ok']).toBe(true);
    expect(out['memoryId']).toBe('mem-99');
  });

  it('brain_approve surfaces the server 422 (secret/duplicate refused at the govern gate), nothing applied', async () => {
    const { approveCandidate } = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_API_TOKEN: 'admin-tok',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'disclosure gate' }), { status: 422 })),
    );
    const out = payload(await approveCandidate('cand-1', 'team-alpha', 'try to launder a secret'));
    expect(out['ok']).toBe(false);
    expect(out['status']).toBe(422);
    expect(String(out['error'])).toMatch(/disclosure gate/);
    expect(out['memoryId']).toBeUndefined();
  });

  it('brain_reject POSTs to /reject and reports the retirement, never deletes', async () => {
    const { rejectCandidate } = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_API_TOKEN: 'admin-tok',
    });
    let sentUrl = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        sentUrl = url;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );
    const out = payload(await rejectCandidate('cand-2', 'team-alpha', 'noise'));
    expect(sentUrl).toContain('/api/candidates/cand-2/reject');
    expect(out['ok']).toBe(true);
    expect(String(out['message'])).toMatch(/rejected/i);
  });

  it('all three surface an unconfigured error when TEAMKB_API_URL is unset', async () => {
    const { listInbox, approveCandidate, rejectCandidate } = await load({
      TEAMKB_API_URL: undefined,
    });
    for (const out of [
      payload(await listInbox(undefined, 50)),
      payload(await approveCandidate('x', undefined, 'r')),
      payload(await rejectCandidate('x', undefined, 'r')),
    ]) {
      expect(out['ok']).toBe(false);
      expect(String(out['error'])).toContain('unconfigured');
    }
  });

  it('brain_approve surfaces a network error (dead API / off-tailnet), never a silent success', async () => {
    const { approveCandidate } = await load({ TEAMKB_API_URL: 'http://brain:3847' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    const out = payload(await approveCandidate('cand-1', 'team-alpha', 'r'));
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toContain('could not reach the brain API');
  });

  it('brain_inbox surfaces (not crashes) an unreadable non-JSON 2xx body', async () => {
    const { listInbox } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_API_TOKEN: 'admin-tok' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>not json</html>', { status: 200 })));
    const out = payload(await listInbox(undefined, 50));
    expect(out['ok']).toBe(false);
    expect(String(out['error'])).toMatch(/unreadable/i);
    expect(out['candidates']).toBeUndefined();
  });

  it('brain_approve keeps a SUCCEEDED promotion ok even if the 2xx body is unreadable', async () => {
    const { approveCandidate } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_API_TOKEN: 'admin-tok' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not json', { status: 200 })));
    const out = payload(await approveCandidate('cand-1', 'team-alpha', 'ok'));
    // The 2xx means it was promoted — don't turn that into an error over a bad body.
    expect(out['ok']).toBe(true);
    expect(out['memoryId']).toBeUndefined();
  });
});

describe('capture — idempotency + durable outbox (jfv.9)', () => {
  const boxes = [];
  const mkbox = () => {
    const d = mkdtempSync(join(tmpdir(), 'gsb-outbox-'));
    boxes.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of boxes.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('deriveCandidateId is a deterministic, valid UUIDv5 — same input → same id, different content → different', async () => {
    const { deriveCandidateId } = await load();
    const a = deriveCandidateId('t', 'Title', 'the body');
    const b = deriveCandidateId('t', 'Title', 'the body');
    const c = deriveCandidateId('t', 'Title', 'a different body');
    expect(a).toBe(b); // idempotent
    expect(a).not.toBe(c); // content-sensitive without sessionId
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('deriveCandidateId with sessionId+index is stable on re-distill; multi-learning gets distinct slots', async () => {
    const { deriveCandidateId } = await load();
    // Same session + same learning index + different content → same id (re-distill).
    const a = deriveCandidateId('t', 'Title A', 'first distillation', 'sess-1', 0);
    const b = deriveCandidateId('t', 'Title B', 're-distilled wording entirely different', 'sess-1', 0);
    // Different learning index → different id (multi-learning SessionEnd).
    const c = deriveCandidateId('t', 'Title C', 'second learning', 'sess-1', 1);
    const d = deriveCandidateId('t', 'Title A', 'first distillation', 'sess-2', 0);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });

  it('capture derives the SAME candidateId for the same proposal (no duplicate rows on retry)', async () => {
    const { capture } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_TENANT_ID: 't1' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ intake: 'created' }), { status: 201 })),
    );
    const one = payload(await capture('T', 'same content here', undefined, undefined));
    const two = payload(await capture('T', 'same content here', undefined, undefined));
    expect(one['candidateId']).toBe(two['candidateId']);
  });

  it('capture names the scheduled server govern pass, not an admin or a future auto-govern', async () => {
    const { capture } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_TENANT_ID: 't1' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ intake: 'created' }), { status: 201 })),
    );
    const message = String(payload(await capture('T', 'govern wording', undefined, undefined))['message']);
    expect(message).toMatch(/server's scheduled govern pass/);
    expect(message).not.toMatch(/auto-govern once enabled|an admin governs/);
  });

  it('capture with sessionId+index keeps the same id when distillation text changes', async () => {
    const { capture } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_TENANT_ID: 't1' });
    const bodies = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ intake: 'created' }), { status: 201 });
      }),
    );
    const one = payload(await capture('T1', 'first distill', undefined, undefined, 'session-xyz', 0));
    const two = payload(
      await capture('T2', 'second distill different bytes', undefined, undefined, 'session-xyz', 0),
    );
    const three = payload(
      await capture('T3', 'another learning', undefined, undefined, 'session-xyz', 1),
    );
    expect(one['candidateId']).toBe(two['candidateId']);
    expect(one['candidateId']).not.toBe(three['candidateId']);
    expect(bodies[0].id).toBe(bodies[1].id);
    expect(bodies[0].content).not.toBe(bodies[1].content);
  });

  it('outbox freezes POST body bytes — drain replays the file, does not rebuild', async () => {
    const box = mkbox();
    const { capture, drainOutbox } = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_OUTBOX_DIR: box,
    });
    // First attempt: network throw → freeze in outbox.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    const out = payload(await capture('Freeze', 'frozen body content', undefined, undefined, 's1'));
    expect(out['queued']).toBe(true);
    const file = readdirSync(box)[0];
    const frozen = readFileSync(join(box, file), 'utf8');
    const frozenObj = JSON.parse(frozen);
    // Mutate would-be rebuild inputs are irrelevant: drain POSTs frozen file only.
    const drainedBodies = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        drainedBodies.push(init.body);
        return new Response(JSON.stringify({ intake: 'created' }), { status: 201 });
      }),
    );
    await drainOutbox();
    expect(drainedBodies).toEqual([frozen]);
    expect(JSON.parse(drainedBodies[0]).content).toBe(frozenObj.content);
  });

  it('queues to the durable outbox on a network throw (never drops), reports queued not error', async () => {
    const box = mkbox();
    const { capture, outboxFileName } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_OUTBOX_DIR: box });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    const out = payload(await capture('Title', 'a proposal made while offline', undefined, undefined));
    expect(out['ok']).toBe(true);
    expect(out['queued']).toBe(true);
    // A file was written to the outbox, named by the (deterministic) candidate id.
    const files = readdirSync(box);
    expect(files).toEqual([outboxFileName(String(out['candidateId']))]);
  });

  it('queues on a 5xx (transient) but NOT on a 4xx (real rejection surfaces)', async () => {
    const box = mkbox();
    const { capture } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_OUTBOX_DIR: box });
    // 5xx → queued.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 503 })));
    const q = payload(await capture('T', 'server was down', undefined, undefined));
    expect(q['queued']).toBe(true);
    expect(readdirSync(box).length).toBe(1);
    // 4xx → surfaced, nothing queued.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'bad' }), { status: 422 })));
    const r = payload(await capture('T', 'invalid proposal', undefined, undefined));
    expect(r['ok']).toBe(false);
    expect(r['status']).toBe(422);
    expect(readdirSync(box).length).toBe(1); // unchanged — the 422 was not queued
  });

  it('drains previously-queued proposals on the next successful capture', async () => {
    const box = mkbox();
    // Seed one already-queued candidate file (as if a prior offline capture).
    const { capture, outboxFileName } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_OUTBOX_DIR: box });
    writeFileSync(
      join(box, outboxFileName('queued-1')),
      JSON.stringify({ id: 'queued-1', content: 'earlier', tenantId: 't1' }),
    );
    const calls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        calls.push(JSON.parse(init.body));
        return new Response('{}', { status: 201 });
      }),
    );
    const out = payload(await capture('New', 'a fresh online proposal', undefined, undefined));
    expect(out['ok']).toBe(true);
    expect(out['outboxDrained']).toBe(1); // the queued one was delivered
    expect(readdirSync(box).length).toBe(0); // outbox is now empty
    // Both the new capture AND the drained backlog hit the API.
    expect(calls.some((c) => c.id === 'queued-1')).toBe(true);
  });

  it('drainOutbox stops (keeps the backlog) while the API is still down', async () => {
    const box = mkbox();
    const { drainOutbox, outboxFileName } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_OUTBOX_DIR: box });
    writeFileSync(join(box, outboxFileName('q1')), JSON.stringify({ id: 'q1', content: 'x' }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('still down');
      }),
    );
    const n = await drainOutbox();
    expect(n).toBe(0);
    expect(readdirSync(box).length).toBe(1); // kept for a later drain
  });

  it('never replays a capture queued by one token under a different token (gy905.8)', async () => {
    const box = mkbox();
    // Member A queues a capture while the API is down.
    const memberA = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_API_TOKEN: 'member-a-tok',
      TEAMKB_OUTBOX_DIR: box,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    const queued = payload(await memberA.capture('Title', 'queued by member A', undefined, undefined));
    expect(queued['queued']).toBe(true);
    expect(readdirSync(box)).toHaveLength(1);

    // Admin B shares the same outbox directory; its drain must not touch A's file.
    const adminB = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_API_TOKEN: 'admin-b-tok',
      TEAMKB_OUTBOX_DIR: box,
    });
    const seenByB = vi.fn(async () => new Response('{}', { status: 201 }));
    vi.stubGlobal('fetch', seenByB);
    expect(await adminB.drainOutbox()).toBe(0);
    expect(seenByB).not.toHaveBeenCalled();
    expect(readdirSync(box)).toHaveLength(1);

    // Member A's own drain delivers it, under A's token.
    const reloadedA = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_API_TOKEN: 'member-a-tok',
      TEAMKB_OUTBOX_DIR: box,
    });
    const headers: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        headers.push(String((init.headers as Record<string, string>)['authorization']));
        return new Response('{}', { status: 201 });
      }),
    );
    expect(await reloadedA.drainOutbox()).toBe(1);
    expect(headers).toEqual(['Bearer member-a-tok']);
    expect(readdirSync(box)).toHaveLength(0);
  });

  it('leaves unprefixed legacy outbox files in place instead of guessing their identity', async () => {
    const box = mkbox();
    writeFileSync(join(box, 'legacy-1.json'), JSON.stringify({ id: 'legacy-1', content: 'old' }));
    const { drainOutbox } = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_API_TOKEN: 'admin-b-tok',
      TEAMKB_OUTBOX_DIR: box,
    });
    const sent = vi.fn(async () => new Response('{}', { status: 201 }));
    vi.stubGlobal('fetch', sent);
    expect(await drainOutbox()).toBe(0);
    expect(sent).not.toHaveBeenCalled();
    expect(readdirSync(box)).toEqual(['legacy-1.json']);
  });

  it('drainOutbox KEEPS a queued item on a transient 429 (rate-limited), drops on a permanent 4xx', async () => {
    const box = mkbox();
    const { drainOutbox, outboxFileName } = await load({ TEAMKB_API_URL: 'http://brain:3847', TEAMKB_OUTBOX_DIR: box });
    writeFileSync(join(box, outboxFileName('q1')), JSON.stringify({ id: 'q1', content: 'x' }));
    // 429 = transient → keep it queued (a rate-limit is not a permanent reject).
    vi.stubGlobal('fetch', vi.fn(async () => new Response('slow down', { status: 429 })));
    expect(await drainOutbox()).toBe(0);
    expect(readdirSync(box).length).toBe(1);
    // 422 = permanent reject → drop it (it will never succeed).
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad', { status: 422 })));
    expect(await drainOutbox()).toBe(1);
    expect(readdirSync(box).length).toBe(0);
  });
});

describe('origin tokens — H1 write-time provenance (team capture)', () => {
  const SECRET = 'a1'.repeat(32);

  it('mintOriginToken is a deterministic HMAC-SHA256 hex over the NUL-joined identity tuple', async () => {
    const { mintOriginToken } = await load();
    const a = mintOriginToken(SECRET, 'id-1', 't1', '2026-07-19T00:00:00.000Z');
    const b = mintOriginToken(SECRET, 'id-1', 't1', '2026-07-19T00:00:00.000Z');
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    // Any identity-field change or secret change yields a different token.
    expect(mintOriginToken(SECRET, 'id-2', 't1', '2026-07-19T00:00:00.000Z')).not.toBe(a);
    expect(mintOriginToken(SECRET, 'id-1', 't2', '2026-07-19T00:00:00.000Z')).not.toBe(a);
    expect(mintOriginToken(SECRET, 'id-1', 't1', '2026-07-19T00:00:00.001Z')).not.toBe(a);
    expect(mintOriginToken('b2'.repeat(32), 'id-1', 't1', '2026-07-19T00:00:00.000Z')).not.toBe(a);
    // Field boundaries are injective (NUL join, mirrors the Registrar helper).
    expect(mintOriginToken(SECRET, 'ab', 'c', 'x')).not.toBe(mintOriginToken(SECRET, 'a', 'bc', 'x'));
  });

  it('capture WITH TEAMKB_ORIGIN_SECRET sends origin { tokenHmac, channel: team-mcp, mintedAt } bound to the POSTed identity', async () => {
    const { capture, mintOriginToken } = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_TENANT_ID: 't1',
      TEAMKB_ORIGIN_SECRET: SECRET,
    });
    const bodies = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ intake: 'created' }), { status: 201 });
      }),
    );
    const out = payload(await capture('T', 'attested capture content', undefined, undefined));
    expect(out['ok']).toBe(true);
    const sent = bodies[0];
    expect(sent.origin).toBeDefined();
    expect(sent.origin.channel).toBe('team-mcp');
    expect(sent.origin.mintedAt).toBe(sent.capturedAt);
    // The token verifies against exactly the identity tuple that was POSTed.
    expect(sent.origin.tokenHmac).toBe(
      mintOriginToken(SECRET, sent.id, sent.tenantId, sent.capturedAt),
    );
  });

  it('capture WITHOUT the secret sends NO origin field (unattested — pre-H1 wire shape, never auto-generates)', async () => {
    const { capture } = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_TENANT_ID: 't1',
      TEAMKB_ORIGIN_SECRET: undefined,
    });
    const bodies = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ intake: 'created' }), { status: 201 });
      }),
    );
    const out = payload(await capture('T', 'unattested capture content', undefined, undefined));
    expect(out['ok']).toBe(true);
    expect('origin' in bodies[0]).toBe(false);
  });

  it('a server 422 rejecting the channel claim surfaces as a visible error (H3), not a silent success', async () => {
    const { capture } = await load({
      TEAMKB_API_URL: 'http://brain:3847',
      TEAMKB_TENANT_ID: 't1',
      TEAMKB_ORIGIN_SECRET: SECRET,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: "origin channel 'team-mcp' is not an authorized capture channel",
              code: 'unrecognized_channel',
            }),
            { status: 422 },
          ),
      ),
    );
    const out = payload(await capture('T', 'channel-refused content', undefined, undefined));
    expect(out['ok']).toBe(false);
    expect(out['status']).toBe(422);
    expect(String(out['error'])).toMatch(/not an authorized capture channel/);
  });
});

describe('origin tokens — byte-equality with the Registrar helper (frozen vector)', () => {
  it('mints the exact HMAC the Registrar mintOriginToken produces for a frozen known vector', async () => {
    // FROZEN KNOWN VECTOR — generated ONCE from the Registrar's
    // @qmd-team-intent-kb/common mintOriginToken (packages/common/src/
    // origin-token.ts, branch feat/h1-h5-origin-token-schema) via:
    //   mintOriginToken('9f'.repeat(32), {
    //     candidateId: '0f0e0d0c-0b0a-5910-8807-060504030201',
    //     tenantId: 'vector-tenant',
    //     capturedAt: '2026-07-19T12:34:56.789Z',
    //   })
    // and frozen here. If this test ever fails, the plugin's hand-rolled
    // team-mode mint has drifted from the Registrar's canonical derivation
    // (NUL-joined (candidateId, tenantId, capturedAt), HMAC-SHA256, lowercase
    // hex) — the server would reject every token this client mints. Fix the
    // mint, never the vector.
    const EXPECTED = '40dc2c6e3284e4c8ecf5bb5f10eaa0195c6491e33877dd1cb7d6d2435fb85ef4';
    const { mintOriginToken } = await load();
    expect(
      mintOriginToken(
        '9f'.repeat(32),
        '0f0e0d0c-0b0a-5910-8807-060504030201',
        'vector-tenant',
        '2026-07-19T12:34:56.789Z',
      ),
    ).toBe(EXPECTED);
  });
});

describe('brain_holds / brain_hold_recommend — the human-escalation hold surface (K6)', () => {
  const ENV = { TEAMKB_API_URL: 'http://brain:3847', TEAMKB_API_TOKEN: 'admin-tok' };

  it('brain_holds lists open holds, compacted + limited, id-less rows dropped', async () => {
    const { listHolds } = await load(ENV);
    const capturedUrl: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        capturedUrl.push(url);
        return new Response(
          JSON.stringify({
            maxActive: 100,
            hiddenAboveStanding: 2,
            holds: [
              {
                candidateId: 'c1',
                title: 'T1',
                category: 'reference',
                declaredAudience: 'tenant',
                recommendedAudience: 'admins',
                triggers: ['audience_narrowing_flag', 7],
                matchedPatterns: ['email-address'],
                heldAt: '2026-10-04T00:00:00.000Z',
                expiresAt: '2026-10-18T00:00:00.000Z',
                expired: false,
                recommendations: [{ verdict: 'release' }],
                content: 'must never be forwarded',
              },
              { title: 'no id — must be dropped' },
              { candidateId: 'c2' },
            ],
          }),
          { status: 200 },
        );
      }),
    );
    const out = payload(await listHolds(undefined, 1));
    expect(capturedUrl[0]).toBe('http://brain:3847/api/holds?tenantId=team-default');
    expect(out).toMatchObject({ ok: true, count: 1, maxActive: 100, hiddenAboveStanding: 2 });
    expect(out['holds']).toEqual([
      {
        candidateId: 'c1',
        title: 'T1',
        category: 'reference',
        declaredAudience: 'tenant',
        recommendedAudience: 'admins',
        triggers: ['audience_narrowing_flag'],
        matchedPatterns: ['email-address'],
        heldAt: '2026-10-04T00:00:00.000Z',
        expiresAt: '2026-10-18T00:00:00.000Z',
        expired: false,
        recommendations: 1,
      },
    ]);
    // Only the compact view is forwarded — a stray content field never is.
    expect(JSON.stringify(out)).not.toContain('must never be forwarded');
    expect(String(out['note'])).toMatch(/person resolves a hold/);
  });

  it('brain_holds fills defaults for a sparse row and tolerates a body with no holds', async () => {
    const { listHolds } = await load(ENV);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ holds: [{ candidateId: 'c2' }] }), { status: 200 })),
    );
    const out = payload(await listHolds('team-alpha', 50));
    expect(out).toMatchObject({ tenantId: 'team-alpha', count: 1, hiddenAboveStanding: 0 });
    expect((out['holds'] as Array<Record<string, unknown>>)[0]).toEqual({
      candidateId: 'c2',
      title: '',
      category: '',
      declaredAudience: '',
      recommendedAudience: '',
      triggers: [],
      matchedPatterns: [],
      heldAt: '',
      expiresAt: '',
      expired: false,
      recommendations: 0,
    });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('null', { status: 200 })));
    expect(payload(await listHolds(undefined, 50))).toMatchObject({ ok: true, count: 0 });
  });

  it('brain_holds surfaces a 403 for a member token, an unreadable body, and an unreachable brain', async () => {
    const { listHolds } = await load(ENV);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })));
    const denied = payload(await listHolds(undefined, 50));
    expect(denied).toMatchObject({ ok: false, status: 403 });
    expect(denied['holds']).toBeUndefined();

    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 200 })));
    expect(String(payload(await listHolds(undefined, 50))['error'])).toMatch(/unreadable/);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    expect(String(payload(await listHolds(undefined, 50))['error'])).toMatch(/could not reach/);
  });

  it('brain_holds and brain_hold_recommend report unconfigured when TEAMKB_API_URL is unset', async () => {
    const { listHolds, recommendOnHold } = await load({ TEAMKB_API_URL: '' });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(String(payload(await listHolds(undefined, 50))['error'])).toMatch(/unconfigured/);
    expect(
      String(payload(await recommendOnHold('c1', undefined, 'reject', undefined, 'x'))['error']),
    ).toMatch(/unconfigured/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('brain_hold_recommend POSTs advice as actorType:ai and says nothing changed', async () => {
    const { recommendOnHold } = await load(ENV);
    let sentUrl = '';
    let sentBody: Record<string, unknown> = {};
    let sentMethod = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { method: string; body: string }) => {
        sentUrl = url;
        sentMethod = init.method;
        sentBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ ok: true, auditEventId: 'evt-1', duplicate: false }), {
          status: 200,
        });
      }),
    );
    const out = payload(
      await recommendOnHold('cand-1', 'team-alpha', 'release', 'admins', 'a customer contact'),
    );
    expect(sentMethod).toBe('POST');
    // The recommend route — never the resolve route.
    expect(sentUrl).toBe('http://brain:3847/api/holds/cand-1/recommend?tenantId=team-alpha');
    expect(sentBody).toEqual({
      verdict: 'release',
      audience: 'admins',
      reasoning: 'a customer contact',
      actorType: 'ai',
    });
    expect(out).toMatchObject({
      ok: true,
      candidateId: 'cand-1',
      verdict: 'release',
      audience: 'admins',
      auditEventId: 'evt-1',
      duplicate: false,
    });
    expect(String(out['message'])).toMatch(/Nothing changed/);
  });

  it('brain_hold_recommend omits the audience for a reject and survives an unreadable 2xx body', async () => {
    const { recommendOnHold } = await load(ENV);
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        sentBody = JSON.parse(init.body);
        return new Response('not json', { status: 200 });
      }),
    );
    const out = payload(await recommendOnHold('cand-1', undefined, 'reject', undefined, 'noise'));
    expect(sentBody).toEqual({ verdict: 'reject', reasoning: 'noise', actorType: 'ai' });
    expect(out).toMatchObject({ ok: true, verdict: 'reject', duplicate: false });
    expect(out['audience']).toBeUndefined();
    expect(out['auditEventId']).toBeUndefined();
  });

  it('brain_hold_recommend surfaces the brain’s refusal and an unreachable brain', async () => {
    const { recommendOnHold } = await load(ENV);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'The hold has expired', code: 'hold_expired' }), {
            status: 422,
          }),
      ),
    );
    const refused = payload(await recommendOnHold('c1', undefined, 'reject', undefined, 'x'));
    expect(refused).toMatchObject({ ok: false, status: 422 });
    expect(refused['error']).toBe('the brain declined it: The hold has expired');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    expect(
      String(payload(await recommendOnHold('c1', undefined, 'reject', undefined, 'x'))['error']),
    ).toMatch(/could not reach/);
  });

  it('brain_approve and brain_reject on a held candidate surface the server refusal: an approval cannot release a hold', async () => {
    const { approveCandidate, rejectCandidate } = await load(ENV);
    const refusal = (error: string, code: string) =>
      vi.fn(async () => new Response(JSON.stringify({ error, code }), { status: 422 }));

    vi.stubGlobal(
      'fetch',
      refusal('Candidate is on hold for human review until 2026-10-18T00:00:00.000Z', 'held_for_review'),
    );
    const approved = payload(await approveCandidate('cand-1', undefined, 'looks useful'));
    expect(approved).toMatchObject({ ok: false, status: 422 });
    expect(String(approved['error'])).toMatch(/the brain declined it: Candidate is on hold for human review/);
    expect(approved['memoryId']).toBeUndefined();

    vi.stubGlobal('fetch', refusal('Candidate is on hold for human review.', 'on_hold'));
    const rejected = payload(await rejectCandidate('cand-1', undefined, 'noise'));
    expect(rejected).toMatchObject({ ok: false, status: 422 });
    expect(String(rejected['error'])).toMatch(/on hold for human review/);
  });

  it('exposes no tool that resolves a hold', async () => {
    const mod = (await load(ENV)) as Record<string, unknown>;
    expect(Object.keys(mod).filter((name) => /resolve|release/i.test(name))).toEqual([]);
  });
});

describe('team mode hides admin-only tools from a member token (gy905.13)', () => {
  const ENV = { TEAMKB_API_URL: 'http://brain:3847', TEAMKB_API_TOKEN: 'some-tok' };
  const enabled = (tools: Record<string, { enabled: boolean }>) =>
    Object.entries(tools)
      .filter(([, t]) => t.enabled)
      .map(([n]) => n)
      .sort();

  it('disables all six admin tools when whoami says member', async () => {
    const mod = await load(ENV);
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        seen.push(url);
        return new Response(JSON.stringify({ actor: 'pablo', role: 'member' }), { status: 200 });
      }),
    );
    expect(Object.keys(mod.adminTools).sort()).toEqual([
      'brain_approve',
      'brain_hold_recommend',
      'brain_holds',
      'brain_inbox',
      'brain_reject',
      'brain_transition',
    ]);
    expect(await mod.applyRoleToolVisibility()).toBe('hidden');
    expect(seen).toEqual(['http://brain:3847/api/auth/whoami']);
    expect(enabled(mod.adminTools)).toEqual([]);
  });

  it('keeps every tool for an admin, an older server (404) or an unreachable brain', async () => {
    for (const reply of [
      async () => new Response(JSON.stringify({ role: 'admin' }), { status: 200 }),
      async () => new Response('not found', { status: 404 }),
      async () => {
        throw new Error('ECONNREFUSED');
      },
    ]) {
      const mod = await load(ENV);
      vi.stubGlobal('fetch', vi.fn(reply));
      expect(await mod.applyRoleToolVisibility()).toBe('unchanged');
      expect(enabled(mod.adminTools)).toHaveLength(6);
    }
  });
});

describe('team tenant — from the environment, else from the brain, never a built-in one', () => {
  const env = { TEAMKB_API_URL: 'http://brain:3847', TEAMKB_API_TOKEN: 'tok', TEAMKB_TENANT_ID: undefined };

  function brain(whoami: () => Response) {
    const urls: string[] = [];
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        urls.push(url);
        if (url.endsWith('/api/auth/whoami')) return whoami();
        bodies.push(String(init?.body ?? ''));
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }),
    );
    return { urls, bodies };
  }

  it('uses the tenant the brain reports for this token, and asks only once', async () => {
    const { search } = await load(env);
    const seen = brain(() => new Response(JSON.stringify({ role: 'member', tenants: [], tenant: 'acme' })));
    await search('q', 'curated', 5);
    await search('q', 'curated', 5);
    expect(seen.urls.filter((u) => u.endsWith('/api/auth/whoami'))).toHaveLength(1);
    expect(seen.bodies.map((b) => JSON.parse(b).tenantId)).toEqual(['acme', 'acme']);
  });

  it("falls back to a token's only tenant on a brain that does not report `tenant`", async () => {
    const { listHolds } = await load(env);
    const seen = brain(() => new Response(JSON.stringify({ role: 'admin', tenants: ['team-b'] })));
    await listHolds(undefined, 5);
    expect(seen.urls.at(-1)).toBe('http://brain:3847/api/holds?tenantId=team-b');
  });

  it('refuses, naming the setting, when neither the environment nor the brain names a tenant', async () => {
    const { search, capture } = await load(env);
    const seen = brain(() => new Response(JSON.stringify({ role: 'admin', tenants: [] })));
    const out = payload(await search('q', 'curated', 5));
    expect(out).toMatchObject({ ok: false });
    expect(String(out['error'])).toContain('TEAMKB_TENANT_ID');
    const cap = payload(await capture('title', 'content', undefined, undefined));
    expect(cap).toMatchObject({ ok: false });
    expect(seen.bodies).toEqual([]);
  });

  it('asks again after a failed lookup instead of caching the failure', async () => {
    const { search } = await load(env);
    let calls = 0;
    const seen = brain(() =>
      ++calls === 1 ? new Response('down', { status: 503 }) : new Response(JSON.stringify({ tenant: 'acme' })),
    );
    expect(payload(await search('q', 'curated', 5))).toMatchObject({ ok: false });
    await search('q', 'curated', 5);
    expect(seen.bodies.map((b) => JSON.parse(b).tenantId)).toEqual(['acme']);
  });

  it('never asks the brain when TEAMKB_TENANT_ID is set', async () => {
    const { search } = await load({ ...env, TEAMKB_TENANT_ID: 'explicit' });
    const seen = brain(() => new Response(JSON.stringify({ tenant: 'acme' })));
    await search('q', 'curated', 5);
    expect(seen.urls.some((u) => u.endsWith('/api/auth/whoami'))).toBe(false);
    expect(JSON.parse(seen.bodies[0]!).tenantId).toBe('explicit');
  });
});
