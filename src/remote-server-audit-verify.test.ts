import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Team-mode brain_audit_verify (bead gy905.12): proxies GET /api/audit/receipt-tip
 * and surfaces its integrity summary, including the fail-closed 503 body.
 */
async function load(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return import('./remote-server.js');
}

function payload(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

const env = { TEAMKB_API_URL: 'http://brain:3847/', TEAMKB_API_TOKEN: 'tok', TEAMKB_TENANT_ID: 't1' };
const integrity = { status: 'no_tamper_signatures', checkedRows: 42, unverifiedRows: 0, orderingForks: 1, tamperBreaks: 0 };
let calls: Array<{ url: string; method: string; auth: string | undefined }>;

function stub(status: number, body: unknown) {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { method: string; headers: Record<string, string> }) => {
      calls.push({ url, method: init.method, auth: init.headers['Authorization'] ?? init.headers['authorization'] });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    }),
  );
}

beforeEach(() => {
  calls = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('team brain_audit_verify', () => {
  it('GETs the receipt tip with the bearer token and returns the integrity summary', async () => {
    stub(200, { current: { hash: 'a'.repeat(64), sequence: 42, hashVersion: 2 }, integrity });
    const { auditVerify } = await load(env);
    const out = payload(await auditVerify());
    expect(calls).toEqual([{ url: 'http://brain:3847/api/audit/receipt-tip', method: 'GET', auth: 'Bearer tok' }]);
    expect(out).toMatchObject({ ok: true, chain: 'audit_events', integrity, tip: { sequence: 42 } });
  });

  it('surfaces a tamper finding from the fail-closed 503 instead of a generic error', async () => {
    const bad = { ...integrity, status: 'tamper_signatures_detected', tamperBreaks: 2 };
    stub(503, { current: null, integrity: bad, error: 'audit_chain_tamper_detected' });
    const { auditVerify } = await load(env);
    const out = payload(await auditVerify());
    expect(out['ok']).toBe(false);
    expect(out['integrity']).toEqual(bad);
  });

  it('reports a rejected token and an unconfigured client as errors', async () => {
    stub(401, { error: 'unauthorized' });
    const { auditVerify } = await load(env);
    expect(payload(await auditVerify())['ok']).toBe(false);
    const unconfigured = await load({ TEAMKB_API_URL: undefined });
    expect(String(payload(await unconfigured.auditVerify())['error'])).toMatch(/unconfigured/);
  });
});
