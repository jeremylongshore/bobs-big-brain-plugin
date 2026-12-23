import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readLocalTenantFile,
  recordLocalTenant,
  resolveInstallerTenant,
} from '../bin/installer-runtime.mjs';
import { readLocalTenant, resolveLocalTenant } from '../src/local-config.js';

const roots: string[] = [];
function brain(contents?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'bbb-local-tenant-'));
  roots.push(root);
  if (contents !== undefined) writeFileSync(join(root, 'local.json'), contents);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('installer tenant choice', () => {
  it('uses --tenant over the recorded tenant', () => {
    const base = brain('{ "tenantId": "recorded" }');
    expect(resolveInstallerTenant({ base, tenant: 'flagged' }, {})).toEqual({
      tenant: 'flagged',
      source: 'flag',
    });
  });

  it('builds into the tenant the brain already records when --tenant is omitted', () => {
    const base = brain('{ "tenantId": "recorded" }');
    expect(resolveInstallerTenant({ base }, {})).toEqual({ tenant: 'recorded', source: 'local.json' });
  });

  it('defaults to local for a brain with no record', () => {
    expect(resolveInstallerTenant({ base: brain() }, {})).toEqual({ tenant: 'local', source: 'default' });
  });

  it.each(['', '  '])('refuses an empty --tenant %j', (tenant) => {
    expect(() => resolveInstallerTenant({ base: brain(), tenant }, {})).toThrow(/--tenant needs a value/);
  });

  it('keeps accepting the free-form tenant names the flag always allowed', () => {
    expect(resolveInstallerTenant({ base: brain(), tenant: "client's tenant" }, {}).tenant).toBe(
      "client's tenant",
    );
  });

  it('refuses to install beside a broken record rather than build the default tenant', () => {
    expect(() => resolveInstallerTenant({ base: brain('{ "tenant_id": "x" }') }, {})).toThrow(
      /has no "tenantId" key/,
    );
  });
});

// The runtime lets a configured TEAMKB_TENANT_ID win over local.json. The
// installer used to ignore the variable, so `TEAMKB_TENANT_ID=acme init` built
// tenant "local" while a runtime started with the same variable opened an empty
// "acme". Below the flag, the installer now resolves exactly as the runtime does.
describe('installer tenant choice honours TEAMKB_TENANT_ID like the runtime', () => {
  it('uses the variable when --tenant is omitted', () => {
    expect(resolveInstallerTenant({ base: brain() }, { TEAMKB_TENANT_ID: ' acme-local ' })).toEqual({
      tenant: 'acme-local',
      source: 'env',
      recorded: undefined,
    });
  });

  it('prefers the variable over the recorded tenant, as the runtime does', () => {
    const base = brain('{ "tenantId": "recorded" }');
    expect(resolveInstallerTenant({ base }, { TEAMKB_TENANT_ID: 'acme' })).toEqual({
      tenant: 'acme',
      source: 'env',
      recorded: 'recorded',
    });
    expect(resolveLocalTenant('acme', base)).toEqual({ tenantId: 'acme', source: 'env' });
  });

  it('keeps an explicit --tenant above the variable', () => {
    expect(
      resolveInstallerTenant({ base: brain(), tenant: 'flagged' }, { TEAMKB_TENANT_ID: 'acme' }),
    ).toEqual({ tenant: 'flagged', source: 'flag' });
  });

  // The runtime skips local.json when the variable is set, but init goes on to
  // write it, so it must refuse an unusable file rather than overwrite it.
  it.each([['not json{'], ['{ "tenant_id": "x" }'], ['{ "tenantId": "a/b" }']])(
    'still refuses an unusable local.json (%s) when the variable is set',
    (text) => {
      const base = brain(text);
      expect(() => resolveInstallerTenant({ base }, { TEAMKB_TENANT_ID: 'acme' })).toThrow(/local\.json/);
      expect(readFileSync(join(base, 'local.json'), 'utf8')).toBe(text);
    },
  );

  it('reports the recorded tenant alongside the variable so init can keep it', () => {
    const base = brain('{ "tenantId": "recorded" }');
    expect(resolveInstallerTenant({ base }, { TEAMKB_TENANT_ID: 'acme' }).recorded).toBe('recorded');
  });

  it.each(['', '   ', '${TEAMKB_TENANT_ID}'])('treats %j as unset, like the runtime', (value) => {
    const base = brain('{ "tenantId": "recorded" }');
    expect(resolveInstallerTenant({ base }, { TEAMKB_TENANT_ID: value })).toEqual({
      tenant: 'recorded',
      source: 'local.json',
    });
    expect(resolveLocalTenant(value, base)).toEqual({ tenantId: 'recorded', source: 'local.json' });
  });
});

describe('recording the tenant beside the brain', () => {
  it('writes nothing for the default tenant on a brain with no record', () => {
    const base = brain();
    expect(recordLocalTenant({ base, tenant: 'local' })).toBe('not-needed');
    expect(existsSync(join(base, 'local.json'))).toBe(false);
  });

  it('writes a record the runtime reader accepts', () => {
    const base = brain();
    expect(recordLocalTenant({ base, tenant: 'my-team' })).toBe('written');
    expect(readLocalTenant(base)).toBe('my-team');
    expect(readdirSync(base)).toEqual(['local.json']); // no temporary file left behind
  });

  it('records a tenant with spaces and punctuation', () => {
    const base = brain();
    expect(recordLocalTenant({ base, tenant: "client's tenant" })).toBe('written');
    expect(readLocalTenant(base)).toBe("client's tenant");
  });

  it('does not write a record the runtime would refuse', () => {
    const base = brain();
    expect(recordLocalTenant({ base, tenant: 'a/b' })).toBe('not-recordable');
    expect(existsSync(join(base, 'local.json'))).toBe(false);
  });

  it('is a no-op when the record already matches', () => {
    const base = brain('{ "tenantId": "my-team" }');
    const before = readFileSync(join(base, 'local.json'), 'utf8');
    expect(recordLocalTenant({ base, tenant: 'my-team' })).toBe('unchanged');
    expect(readFileSync(join(base, 'local.json'), 'utf8')).toBe(before);
  });

  it('keeps an existing record in step, including back to the default, and keeps other keys', () => {
    const base = brain('{ "tenantId": "old", "note": "keep me" }');
    expect(recordLocalTenant({ base, tenant: 'local' })).toBe('written');
    expect(JSON.parse(readFileSync(join(base, 'local.json'), 'utf8'))).toEqual({
      tenantId: 'local',
      note: 'keep me',
    });
  });
});

// The installer (plain JS, runs before the bundle is usable) and the runtime
// (TypeScript, bundled) each read local.json. If they ever disagree, an install
// builds one tenant and the running brain opens another.
describe('installer and runtime read local.json the same way', () => {
  const cases: Array<[string, string | undefined]> = [
    ['no file', undefined],
    ['a tenant', '{ "tenantId": "my-team" }'],
    ['a padded tenant', '{ "tenantId": " my-team " }'],
    ['an empty object', '{}'],
    ['not JSON', '{ nope'],
    ['an array', '[]'],
    ['null', 'null'],
    ['a snake_case key', '{ "tenant_id": "x" }'],
    ['a number', '{ "tenantId": 3 }'],
    ['a climbing path', '{ "tenantId": "../x" }'],
    ['a slash', '{ "tenantId": "a/b" }'],
    ['a backslash', '{ "tenantId": "a\\\\b" }'],
    ['dot-dot', '{ "tenantId": ".." }'],
    ['a newline', '{ "tenantId": "a\\nb" }'],
    ['spaces and punctuation', `{ "tenantId": "client's tenant" }`],
    ['128 characters', `{ "tenantId": "${'b'.repeat(128)}" }`],
    ['129 characters', `{ "tenantId": "${'b'.repeat(129)}" }`],
  ];
  const outcome = (read: (base: string) => string | undefined, base: string) => {
    try {
      return { tenant: read(base) };
    } catch {
      return { refused: true };
    }
  };
  it.each(cases)('%s', (_name, contents) => {
    const base = brain(contents);
    expect(outcome(readLocalTenantFile, base)).toEqual(outcome(readLocalTenant, base));
  });
});
