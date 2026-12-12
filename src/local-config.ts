/**
 * Bob's Big Brain — the ~/.teamkb/local.json tenant for LOCAL mode.
 *
 * Why this exists: local mode used to learn its tenant only from the
 * TEAMKB_TENANT_ID environment variable. Hosts that install the plugin from an
 * Agent Plugins manifest (Codex, Copilot, Cursor, Hermes-as-package) expand only
 * the plugin root and data paths in `mcp.json`; they pass no user environment.
 * On those hosts the variable is absent, so the brain ran as tenant "local"
 * while the same person's curated data lived in another tenant: searches came
 * back empty and captures landed in a stray tenant.
 *
 * `local.json` sits beside the brain it describes, so every host that opens
 * that brain agrees on the tenant with no per-host setting:
 *
 *     { "tenantId": "my-team" }
 *
 * Precedence (same shape as team.json): a genuinely set TEAMKB_TENANT_ID wins,
 * then local.json, then the default "local". An empty value or an unexpanded
 * "${TEAMKB_TENANT_ID}" placeholder counts as unset.
 *
 * A file that is present but unusable REFUSES (LocalConfigError) instead of
 * falling back to "local": whoever wrote it wanted a specific tenant, and
 * silently opening a different one is the failure this file exists to stop.
 *
 * Kept deliberately separate from team.json. That file exists to enter TEAM
 * mode and holds a bearer token; its tenantId must never leak into local-mode
 * scope (see src/team-config.ts). local.json holds no secret and is only ever
 * read in local mode.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isConfigured } from './mode.js';

/** A present-but-unusable local.json. Callers turn this into a loud refusal. */
export class LocalConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalConfigError';
  }
}

/**
 * One path segment: the tenant becomes a directory name under `qmd-index/`, so
 * a value from a file must not be able to climb out of it. Deliberately no
 * narrower than that: existing tenants set through the environment or
 * `init --tenant` may contain spaces or punctuation, and the file must be able
 * to record any of them.
 */
const FORBIDDEN_IN_TENANT = /[/\\\u0000-\u001f\u007f]/;
export function isRecordableTenant(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 128 &&
    value !== '.' &&
    value !== '..' &&
    !FORBIDDEN_IN_TENANT.test(value)
  );
}

export const DEFAULT_LOCAL_TENANT = 'local';

export type LocalTenantSource = 'env' | 'local.json' | 'default';

export interface ResolvedLocalTenant {
  tenantId: string;
  source: LocalTenantSource;
}

/** Absolute path of the local config file for a brain root. */
export function localConfigPath(basePath: string): string {
  return join(basePath, 'local.json');
}

/**
 * Read the tenant from `<basePath>/local.json`.
 * Returns undefined when the file does not exist, or exists without a
 * `tenantId` key. Throws LocalConfigError when it exists but cannot be trusted.
 */
export function readLocalTenant(basePath: string): string | undefined {
  const path = localConfigPath(basePath);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined;
    throw new LocalConfigError(`cannot read ${path}: ${err.code ?? err.message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LocalConfigError(
      `${path} is not valid JSON. It should look like { "tenantId": "my-team" }.`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new LocalConfigError(`${path} must be a JSON object like { "tenantId": "my-team" }.`);
  }
  const obj = parsed as Record<string, unknown>;
  if (!('tenantId' in obj)) {
    // snake_case or a typo is a mistake, not an absent setting: name what was found.
    const found = Object.keys(obj);
    if (found.length > 0) {
      throw new LocalConfigError(
        `${path} has no "tenantId" key (camelCase). Found keys: ${found.join(', ')}. ` +
          `Fix the spelling, or remove the file to use the default tenant.`,
      );
    }
    return undefined;
  }
  const value = obj['tenantId'];
  if (typeof value !== 'string' || !isRecordableTenant(value.trim())) {
    throw new LocalConfigError(
      `${path}: "tenantId" must be a single name of 1-128 characters with no slash, backslash or control character.`,
    );
  }
  return value.trim();
}

/**
 * Resolve the local-mode tenant: env, then local.json, then the default.
 * When the environment supplies the tenant the file is not read at all, so an
 * explicit setting keeps working even beside a broken file.
 */
export function resolveLocalTenant(
  rawEnvTenant: string | undefined,
  basePath: string,
): ResolvedLocalTenant {
  if (isConfigured(rawEnvTenant)) {
    return { tenantId: (rawEnvTenant as string).trim(), source: 'env' };
  }
  const fromFile = readLocalTenant(basePath);
  if (fromFile !== undefined) return { tenantId: fromFile, source: 'local.json' };
  return { tenantId: DEFAULT_LOCAL_TENANT, source: 'default' };
}
