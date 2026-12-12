import { join } from 'node:path';
import { getTeamKbBasePath } from '@qmd-team-intent-kb/common';
import { resolveLocalTenant, type LocalTenantSource } from './local-config.js';

/**
 * Resolved configuration for the local governed brain.
 *
 * This is a single-user, local-first replica of the INTKB mcp-server config
 * resolution (which is not exported from its package). Differences from the
 * team server, by design:
 *   - tenantId defaults to "local" (the team server requires it and throws);
 *     a single owner collapses every repo/cwd to one brain. It comes from
 *     TEAMKB_TENANT_ID when that is genuinely set, otherwise from the brain's
 *     own `local.json` (src/local-config.ts), so hosts that pass no environment
 *     still open the same tenant as hosts that do.
 *   - role is always the owner ("admin"): local mode is a single trust domain,
 *     so write tools are always available. There is no server to re-enforce a
 *     role boundary, and there is no boundary to protect on a personal machine.
 *   - apiUrl/apiToken are intentionally absent: search runs in-process against
 *     the local qmd index, never over the network.
 */
export interface BrainConfig {
  tenantId: string;
  /** Where the tenant came from; reported by brain_status so a wrong tenant is diagnosable. */
  tenantSource: LocalTenantSource;
  basePath: string;
  spoolPath: string;
  dbPath: string;
  feedbackPath: string;
  exportDir: string;
  /** Derived qmd registry/cache root for this brain's tenant. */
  qmdIndexPath: string;
}

/**
 * Resolve the qmd index root used by the Registrar adapter.
 *
 * The adapter binds XDG, QMD_CONFIG_DIR and INDEX_PATH below this path and
 * adds an explicit --index selector to disable ancestor config discovery.
 * Keeping the derivation here makes the local BYO-brain contract
 * visible without introducing a second, plugin-only qmd path setting.
 */
export function resolveQmdIndexPath(basePath: string, tenantId: string): string {
  return join(basePath, 'qmd-index', tenantId);
}

export function resolveConfig(): BrainConfig {
  const basePath = getTeamKbBasePath();
  // Throws LocalConfigError on a present-but-unusable local.json: refuse rather
  // than open a different tenant from the one its author asked for.
  const { tenantId, source: tenantSource } = resolveLocalTenant(
    process.env['TEAMKB_TENANT_ID'],
    basePath,
  );
  const envExport = process.env['TEAMKB_EXPORT_DIR']?.trim();
  return {
    tenantId,
    tenantSource,
    basePath,
    spoolPath: join(basePath, 'spool'),
    dbPath: join(basePath, 'teamkb.db'),
    feedbackPath: join(basePath, 'feedback'),
    exportDir: envExport && envExport.length > 0 ? envExport : join(basePath, 'kb-export'),
    qmdIndexPath: resolveQmdIndexPath(basePath, tenantId),
  };
}
