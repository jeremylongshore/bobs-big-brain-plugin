/**
 * plugin-runtime/http.cjs: the loopback MCP Streamable HTTP bridge. The bridge is
 * exercised against a fake stdio MCP child (a few lines of Node) so these tests
 * check the HTTP contract and the relay, not the brain. A live smoke against the
 * real server lives in the PR evidence.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const bridgeModule = require('../plugin-runtime/http.cjs') as {
  createBridge: (child: ChildProcess, opts?: { timeoutMs?: number }) => { handle: (m: unknown) => Promise<unknown> };
  createHttpHandler: (o: { bridge: unknown; token: string; env?: Record<string, string> }) => Parameters<typeof createServer>[1];
  parseArgs: (argv: string[]) => { port: number; host: string };
  resolveToken: (env: Record<string, string>) => { token: string; source: string };
  originAllowed: (origin: string | undefined, env?: Record<string, string>) => boolean;
};

const TOKEN = randomBytes(32).toString('hex'); // ephemeral, generated per run
const dir = mkdtempSync(join(tmpdir(), 'gsb-http-'));
const FAKE = join(dir, 'fake-mcp.cjs');
const LOG = join(dir, 'received.jsonl');
// Echoes every request id back with a result naming its method; logs what it receives.
writeFileSync(
  FAKE,
  `const fs = require('node:fs');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    const m = JSON.parse(line);
    fs.appendFileSync(${JSON.stringify(LOG)}, line + '\\n');
    if (m.id === undefined) continue;
    const delay = m.params && m.params.delay ? m.params.delay : 0;
    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { method: m.method, echo: m.params } }) + '\\n'), delay);
  }
});`,
);


/** Poll a JSONL file until `done(lines)` holds (or 5 s pass): child start-up is slow under load. */
async function waitForLines(file: string, done: (lines: { method?: string; id?: unknown; params?: any }[]) => boolean) {
  const read = () => {
    try {
      return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  for (let i = 0; i < 100 && !done(read()); i++) await new Promise((r) => setTimeout(r, 50));
  return read();
}

let child: ChildProcess;
let server: Server;
let base: string;

beforeAll(async () => {
  child = spawn(process.execPath, [FAKE], { stdio: ['pipe', 'pipe', 'inherit'] });
  const bridge = bridgeModule.createBridge(child);
  server = createServer(
    bridgeModule.createHttpHandler({ bridge, token: TOKEN, env: { TEAMKB_HTTP_ALLOWED_ORIGINS: 'https://chat.example' } }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  child.kill();
});

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const received = () =>
  readFileSync(LOG, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

describe('http bridge: access control', () => {
  test('no token -> 401 with a Bearer challenge', async () => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  });

  test('wrong token -> 401', async () => {
    expect((await post({}, { Authorization: 'Bearer nope' })).status).toBe(401);
  });

  test('foreign browser Origin -> 403; loopback and allow-listed origins pass', async () => {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    expect((await post(ping, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(ping, { Origin: 'http://localhost:3000' })).status).toBe(200);
    expect((await post(ping, { Origin: 'https://chat.example' })).status).toBe(200);
  });

  test('other paths -> 404, GET -> 405', async () => {
    expect((await fetch(`${base}/other`)).status).toBe(404);
    const get = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST, OPTIONS');
  });

  test('an allowed origin gets a CORS preflight and CORS headers; a foreign one does not', async () => {
    const pre = await fetch(`${base}/mcp`, { method: 'OPTIONS', headers: { Origin: 'https://chat.example' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('https://chat.example');
    expect(pre.headers.get('access-control-allow-headers')).toMatch(/Authorization/);
    const call = await post({ jsonrpc: '2.0', id: 9, method: 'ping' }, { Origin: 'https://chat.example' });
    expect(call.headers.get('access-control-allow-origin')).toBe('https://chat.example');
    const evil = await fetch(`${base}/mcp`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('batches and malformed bodies -> 400', async () => {
    expect((await post([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status).toBe(400);
    expect((await post('{not json')).status).toBe(400);
  });
});

describe('http bridge: relay', () => {
  test('a request is answered with the client id, not the internal one', async () => {
    const res = await post({ jsonrpc: '2.0', id: 'client-7', method: 'tools/list', params: {} });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 'client-7', result: { method: 'tools/list', echo: {} } });
  });

  test('initialize reaches the child once; later initializes reuse its result', async () => {
    const first = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { a: 1 } })).json();
    const second = await (await post({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { b: 2 } })).json();
    expect(first.result).toEqual(second.result);
    expect(second.id).toBe(2);
    expect(received().filter((m) => m.method === 'initialize')).toHaveLength(1);
  });

  test('notifications get 202; notifications/initialized is forwarded once', async () => {
    const note = { jsonrpc: '2.0', method: 'notifications/initialized' };
    const forwarded = () => received().filter((m) => m.method === 'notifications/initialized');
    expect((await post(note)).status).toBe(202);
    // The 202 is sent before the child has recorded the message, so wait for it.
    await expect.poll(() => forwarded().length, { timeout: 5_000, interval: 20 }).toBe(1);
    expect((await post(note)).status).toBe(202);
    // A request the child answers proves it has drained everything sent before it.
    expect((await post({ jsonrpc: '2.0', id: 'after-notes', method: 'ping' })).status).toBe(200);
    expect(forwarded()).toHaveLength(1);
  });

  test('concurrent clients reusing the same id each get their own answer', async () => {
    const [slow, fast] = await Promise.all([
      post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { delay: 150, who: 'slow' } }).then((r) => r.json()),
      post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { who: 'fast' } }).then((r) => r.json()),
    ]);
    expect(slow.result.echo.who).toBe('slow');
    expect(fast.result.echo.who).toBe('fast');
  });
});

describe('http bridge: startup guards', () => {
  test('only loopback hosts can be bound', () => {
    expect(bridgeModule.parseArgs(['--host', '127.0.0.1', '--port', '0'])).toEqual({ host: '127.0.0.1', port: 0 });
    expect(() => bridgeModule.parseArgs(['--host', '0.0.0.0'])).toThrow(/only loopback/);
    expect(() => bridgeModule.parseArgs(['--host', '100.64.0.1'])).toThrow(/only loopback/);
  });

  test('the token file is created owner-only once and reused; short env tokens are refused', () => {
    const home = mkdtempSync(join(tmpdir(), 'gsb-http-token-'));
    const first = bridgeModule.resolveToken({ TEAMKB_HOME: home });
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(join(home, 'http-token')).mode & 0o777).toBe(0o600);
    expect(bridgeModule.resolveToken({ TEAMKB_HOME: home }).token).toBe(first.token);
    expect(() => bridgeModule.resolveToken({ TEAMKB_HOME: home, TEAMKB_HTTP_TOKEN: 'short' })).toThrow(/32 characters/);
    expect(bridgeModule.resolveToken({ TEAMKB_HOME: home, TEAMKB_HTTP_TOKEN: 'b'.repeat(40) }).source).toBe('TEAMKB_HTTP_TOKEN');
  });

  test('a request in flight when the child exits gets an error, and later requests 503', async () => {
    const dying = spawn(process.execPath, ['-e', 'process.stdin.once("data", () => process.exit(3))'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const bridge = bridgeModule.createBridge(dying);
    const local = createServer(bridgeModule.createHttpHandler({ bridge, token: TOKEN }));
    await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(local.address() as AddressInfo).port}/mcp`;
    const call = (id: number) =>
      fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }),
      });
    const inflight = await (await call(1)).json();
    expect(inflight.error.message).toMatch(/exited/);
    expect((await call(2)).status).toBe(503);
    local.close();
  });

  test('a timed-out request is cancelled in the child with its internal id', async () => {
    const quietLog = join(dir, 'quiet.jsonl');
    const quiet = spawn(
      process.execPath,
      ['-e', `process.stdin.on('data', (c) => require('node:fs').appendFileSync(${JSON.stringify(quietLog)}, c))`],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const bridge = bridgeModule.createBridge(quiet, { timeoutMs: 100 });
    const reply = (await bridge.handle({ jsonrpc: '2.0', id: 'c1', method: 'tools/call', params: {} })) as {
      id: string;
      error: { message: string };
    };
    expect(reply.id).toBe('c1');
    expect(reply.error.message).toMatch(/timed out/);
    const lines = await waitForLines(quietLog, (ls) => ls.some((m) => m.method === 'notifications/cancelled'));
    const internal = lines.find((m) => m.method === 'tools/call').id;
    expect(lines.find((m) => m.method === 'notifications/cancelled')?.params.requestId).toBe(internal);
    quiet.kill();
  });

  test('a client cancellation is rewritten to the internal id, and an ambiguous one is dropped', async () => {
    const log2 = join(dir, 'cancel.jsonl');
    const sink = spawn(
      process.execPath,
      ['-e', `process.stdin.on('data', (c) => require('node:fs').appendFileSync(${JSON.stringify(log2)}, c))`],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const bridge = bridgeModule.createBridge(sink, { timeoutMs: 60_000 }); // no timeout cancels in this test
    void bridge.handle({ jsonrpc: '2.0', id: 'solo', method: 'tools/call', params: {} });
    void bridge.handle({ jsonrpc: '2.0', id: 'dup', method: 'tools/call', params: {} });
    void bridge.handle({ jsonrpc: '2.0', id: 'dup', method: 'tools/call', params: {} });
    await bridge.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'solo' } });
    await bridge.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'dup' } });
    const lines = await waitForLines(log2, (ls) => ls.length >= 4);
    const calls = lines.filter((m) => m.method === 'tools/call').map((m) => m.id);
    const cancels = lines.filter((m) => m.method === 'notifications/cancelled').map((m) => m.params.requestId);
    expect(cancels).toEqual([calls[0]]); // only "solo", by its internal id; never the raw client id
    sink.kill();
  });
});

