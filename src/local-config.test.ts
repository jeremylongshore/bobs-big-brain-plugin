import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalConfigError,
  localConfigPath,
  readLocalTenant,
  resolveLocalTenant,
} from './local-config.js';

const roots: string[] = [];
function brain(contents?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'bbb-local-config-'));
  roots.push(root);
  if (contents !== undefined) writeFileSync(localConfigPath(root), contents);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('local.json tenant', () => {
  it('is absent when the brain has no local.json', () => {
    expect(readLocalTenant(brain())).toBeUndefined();
  });

  it('is absent when the brain root itself does not exist yet', () => {
    expect(readLocalTenant(join(brain(), 'not-created'))).toBeUndefined();
  });

  it('returns the recorded tenant, trimmed', () => {
    expect(readLocalTenant(brain('{ "tenantId": "  my-team  " }'))).toBe('my-team');
  });

  it('treats an empty object as no setting', () => {
    expect(readLocalTenant(brain('{}'))).toBeUndefined();
  });

  it.each([
    ['not JSON', '{ tenantId: my-team', 'not valid JSON'],
    ['an array', '["my-team"]', 'must be a JSON object'],
    ['a snake_case key', '{ "tenant_id": "my-team" }', 'Found keys: tenant_id'],
    ['a number', '{ "tenantId": 7 }', '"tenantId" must be'],
    ['an empty string', '{ "tenantId": "  " }', '"tenantId" must be'],
    ['a path that climbs out', '{ "tenantId": "../other" }', '"tenantId" must be'],
    ['a nested path', '{ "tenantId": "a/b" }', '"tenantId" must be'],
    ['a backslash path', '{ "tenantId": "a\\\\b" }', '"tenantId" must be'],
    ['a bare dot-dot', '{ "tenantId": ".." }', '"tenantId" must be'],
    ['a control character', '{ "tenantId": "a\\nb" }', '"tenantId" must be'],
    ['129 characters', `{ "tenantId": "${'a'.repeat(129)}" }`, '"tenantId" must be'],
  ])('refuses %s instead of falling back to the default', (_name, contents, message) => {
    const root = brain(contents);
    expect(() => readLocalTenant(root)).toThrow(LocalConfigError);
    expect(() => readLocalTenant(root)).toThrow(message);
  });

  it('accepts a 128-character tenant', () => {
    const id = 'a'.repeat(128);
    expect(readLocalTenant(brain(`{ "tenantId": "${id}" }`))).toBe(id);
  });

  it('accepts the spaces and punctuation existing tenants may already use', () => {
    expect(readLocalTenant(brain(`{ "tenantId": "client's tenant" }`))).toBe("client's tenant");
  });

  it('refuses a local.json it cannot read, without echoing its contents', () => {
    const root = brain();
    mkdirSync(localConfigPath(root)); // a directory where the file should be
    expect(() => readLocalTenant(root)).toThrow(/cannot read .*local\.json: EISDIR/);
  });

  it('never echoes the file contents of a malformed file', () => {
    const root = brain('{ "tenantId": "ok", SECRET-LOOKING-TEXT');
    try {
      readLocalTenant(root);
      throw new Error('expected a refusal');
    } catch (e) {
      expect((e as Error).message).not.toContain('SECRET-LOOKING-TEXT');
    }
  });
});

describe('local tenant precedence', () => {
  it('uses the environment when it is genuinely set', () => {
    expect(resolveLocalTenant(' from-env ', brain('{ "tenantId": "from-file" }'))).toEqual({
      tenantId: 'from-env',
      source: 'env',
    });
  });

  it('does not read a broken file when the environment supplies the tenant', () => {
    expect(resolveLocalTenant('from-env', brain('not json'))).toEqual({
      tenantId: 'from-env',
      source: 'env',
    });
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['whitespace', '   '],
    ['an unexpanded placeholder', '${TEAMKB_TENANT_ID}'],
  ])('falls through to local.json when the environment value is %s', (_name, raw) => {
    expect(resolveLocalTenant(raw, brain('{ "tenantId": "from-file" }'))).toEqual({
      tenantId: 'from-file',
      source: 'local.json',
    });
  });

  it('falls back to the default tenant with neither', () => {
    expect(resolveLocalTenant(undefined, brain())).toEqual({ tenantId: 'local', source: 'default' });
  });

  it('never turns an unexpanded placeholder into a tenant name', () => {
    expect(resolveLocalTenant('${TEAMKB_TENANT_ID}', brain()).tenantId).toBe('local');
  });

  it('refuses rather than defaulting when the file is present but unusable', () => {
    expect(() => resolveLocalTenant(undefined, brain('{ "tenant": "typo" }'))).toThrow(
      LocalConfigError,
    );
  });

  it('reads a file that is not world-readable-restricted (it holds no secret)', () => {
    const root = brain('{ "tenantId": "shared" }');
    chmodSync(localConfigPath(root), 0o644);
    expect(resolveLocalTenant(undefined, root).tenantId).toBe('shared');
  });
});
