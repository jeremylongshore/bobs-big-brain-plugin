import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// CI intentionally removes the private Registrar sibling links before running
// this package's unit suite. The test only needs the base-path helper's
// contract, so keep that dependency boundary explicit and mock the helper.
vi.mock('@qmd-team-intent-kb/common', () => ({
  getTeamKbBasePath: () => process.env['TEAMKB_BASE_PATH']?.trim() || '/tmp/teamkb',
}));

import { resolveConfig, resolveQmdIndexPath } from './config.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('local BYO-brain configuration', () => {
  it('derives a tenant-scoped qmd index below the configured brain root', () => {
    expect(resolveQmdIndexPath('/tmp/fork-brain', 'my-tenant')).toBe(
      '/tmp/fork-brain/qmd-index/my-tenant',
    );
  });

  it('resolves the complete local storage contract from explicit overrides', () => {
    vi.stubEnv('TEAMKB_BASE_PATH', '/tmp/fork-brain');
    vi.stubEnv('TEAMKB_TENANT_ID', 'my-tenant');
    vi.stubEnv('TEAMKB_EXPORT_DIR', '/tmp/fork-export');

    expect(resolveConfig()).toEqual({
      tenantId: 'my-tenant',
      tenantSource: 'env',
      basePath: '/tmp/fork-brain',
      spoolPath: '/tmp/fork-brain/spool',
      dbPath: '/tmp/fork-brain/teamkb.db',
      feedbackPath: '/tmp/fork-brain/feedback',
      exportDir: '/tmp/fork-export',
      qmdIndexPath: '/tmp/fork-brain/qmd-index/my-tenant',
    });
  });

  it('keeps the safe local defaults when tenant and export overrides are blank', () => {
    vi.stubEnv('TEAMKB_BASE_PATH', '/tmp/fork-brain');
    vi.stubEnv('TEAMKB_TENANT_ID', '   ');
    vi.stubEnv('TEAMKB_EXPORT_DIR', '   ');

    expect(resolveConfig()).toMatchObject({
      tenantId: 'local',
      tenantSource: 'default',
      basePath: '/tmp/fork-brain',
      exportDir: '/tmp/fork-brain/kb-export',
      qmdIndexPath: '/tmp/fork-brain/qmd-index/local',
    });
  });

  it('opens the tenant recorded beside the brain when the host passes no environment', () => {
    const root = mkdtempSync(join(tmpdir(), 'bbb-config-'));
    try {
      writeFileSync(join(root, 'local.json'), '{ "tenantId": "my-team" }');
      vi.stubEnv('TEAMKB_BASE_PATH', root);
      // What an Agent Plugins host passes for a variable the user never set.
      vi.stubEnv('TEAMKB_TENANT_ID', '${TEAMKB_TENANT_ID}');

      expect(resolveConfig()).toMatchObject({
        tenantId: 'my-team',
        tenantSource: 'local.json',
        qmdIndexPath: join(root, 'qmd-index', 'my-team'),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a broken local.json instead of opening the default tenant', () => {
    const root = mkdtempSync(join(tmpdir(), 'bbb-config-'));
    try {
      writeFileSync(join(root, 'local.json'), '{ "tenant_id": "my-team" }');
      vi.stubEnv('TEAMKB_BASE_PATH', root);
      vi.stubEnv('TEAMKB_TENANT_ID', '');

      expect(() => resolveConfig()).toThrow(/has no "tenantId" key/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
