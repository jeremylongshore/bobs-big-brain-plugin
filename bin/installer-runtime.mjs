import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

const FORBIDDEN_IN_TENANT = /[/\\\u0000-\u001f\u007f]/;
/** Same rule as src/local-config.ts: one path segment, nothing narrower.
 * @param {string} value */
export function isRecordableTenant(value) {
  return (
    value.length >= 1 &&
    value.length <= 128 &&
    value !== '.' &&
    value !== '..' &&
    !FORBIDDEN_IN_TENANT.test(value)
  );
}

/**
 * The tenant recorded in `<base>/local.json`, or undefined when there is none.
 * Mirrors src/local-config.ts (the runtime reader); a present-but-unusable file
 * throws, so the installer never builds one tenant while the runtime opens another.
 * @param {string} base
 * @returns {string | undefined}
 */
export function readLocalTenantFile(base) {
  const path = join(base, 'local.json');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined;
    throw new Error(`cannot read ${path}: ${error?.code ?? 'unknown error'}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON. It should look like { "tenantId": "my-team" }.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} must be a JSON object like { "tenantId": "my-team" }.`);
  }
  if (!('tenantId' in parsed)) {
    const found = Object.keys(parsed);
    if (found.length > 0) {
      throw new Error(`${path} has no "tenantId" key (camelCase). Found keys: ${found.join(', ')}.`);
    }
    return undefined;
  }
  const value = parsed.tenantId;
  if (typeof value !== 'string' || !isRecordableTenant(value.trim())) {
    throw new Error(
      `${path}: "tenantId" must be a single name of 1-128 characters with no slash, backslash or control character.`,
    );
  }
  return value.trim();
}

/** Same rule as src/mode.ts isConfigured: empty or an unexpanded "${...}" is unset.
 * @param {string | undefined} value */
function isConfiguredValue(value) {
  const normalized = value?.trim();
  return normalized !== undefined && normalized !== '' && !normalized.startsWith('${');
}

/**
 * The tenant an install uses: --tenant, then TEAMKB_TENANT_ID, then the brain's
 * own local.json, then "local". Below the flag this is the runtime's precedence
 * (src/local-config.ts resolveLocalTenant), so an install with the variable set
 * builds the same tenant a runtime started with that variable opens.
 * @param {{base: string, tenant?: string}} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{tenant: string, source: 'flag' | 'env' | 'local.json' | 'default', recorded?: string}}
 */
export function resolveInstallerTenant(args, env = process.env) {
  if (args.tenant !== undefined) {
    // The flag keeps its long-standing freedom (any non-empty value); only an
    // empty tenant is refused. Whether it can be recorded is a separate question.
    const tenant = String(args.tenant).trim();
    if (tenant === '') throw new Error('--tenant needs a value.');
    return { tenant, source: 'flag' };
  }
  // As in the runtime, a configured variable wins. Unlike the runtime, the
  // installer still validates an existing local.json (an unusable file refuses,
  // as the README promises) and reports what it records, so init can avoid
  // durably replacing a different recorded tenant on the strength of a variable.
  if (isConfiguredValue(env.TEAMKB_TENANT_ID)) {
    const recorded = readLocalTenantFile(args.base);
    return { tenant: env.TEAMKB_TENANT_ID.trim(), source: 'env', recorded };
  }
  const recorded = readLocalTenantFile(args.base);
  if (recorded !== undefined) return { tenant: recorded, source: 'local.json' };
  return { tenant: 'local', source: 'default' };
}

/**
 * Record the tenant beside the brain so every host opens the same one, including
 * hosts that pass no environment to the plugin. The default tenant needs no file;
 * an existing file is kept in step. Other keys in the file are preserved.
 * @param {{base: string, tenant: string}} args
 * A tenant the runtime reader would refuse (it contains a path separator) is
 * not written: such an install keeps relying on TEAMKB_TENANT_ID, as before.
 * @returns {'written' | 'unchanged' | 'not-needed' | 'not-recordable'}
 */
export function recordLocalTenant(args) {
  const path = join(args.base, 'local.json');
  let current = {};
  let exists = false;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    exists = true;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) current = parsed;
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') exists = true;
  }
  if (!exists && args.tenant === 'local') return 'not-needed';
  if (!isRecordableTenant(args.tenant)) return 'not-recordable';
  if (exists && current.tenantId === args.tenant) return 'unchanged';
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ ...current, tenantId: args.tenant }, null, 2)}\n`, {
    mode: 0o644,
  });
  renameSync(temporary, path);
  return 'written';
}

/** @param {{base: string, tenant: string}} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function effectiveInstallerEnv(args, env = process.env) {
  return { ...env, TEAMKB_BASE_PATH: args.base, TEAMKB_TENANT_ID: args.tenant };
}

/** Only the successful selection travels to installer MCP children.
 * @param {{base: string, tenant: string, qmdEnvironment?: Record<string, string>}} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function installerChildEnv(args, env = process.env) {
  const child = effectiveInstallerEnv(args, env);
  delete child.TEAMKB_QMD_BIN;
  delete child.TEAMKB_QMD_RUNTIME;
  return { ...child, ...args.qmdEnvironment };
}

/**
 * The requested brain base controls team.json lookup. Do not consult an
 * unrelated default brain or duplicate bootstrap's team-mode predicate.
 * @param {NodeJS.ProcessEnv} env
 * @param {{teamModeRequested: (env: NodeJS.ProcessEnv) => boolean}} bootstrap
 */
export function assertLocalInstallerMode(env, bootstrap) {
  if (bootstrap.teamModeRequested(env)) {
    throw new Error(
      'Local init refuses an effective team configuration. Use team onboarding, or clear the team API environment and choose a brain base without team.json.',
    );
  }
}

/** @param {string} parent @param {string} child */
function withinOrEqual(parent, child) {
  const tail = relative(parent, child);
  return tail === '' || (tail !== '..' && !tail.startsWith(`..${sep}`) && !isAbsolute(tail));
}

/**
 * Persist only a selection already inspected by the Registrar. This does not
 * verify an artifact or activate/copy a runtime. Future execution rechecks it.
 * @param {import('@qmd-team-intent-kb/qmd-adapter').QmdCommandProvenance | null} selected
 * @param {string} runtimeDirectory
 * @returns {Record<string, string>}
 */
export function selectedQmdEnvironment(selected, runtimeDirectory) {
  if (!selected) return {};
  if (selected.source === 'env' || selected.source === 'explicit') {
    if (selected.source === 'explicit' && !isAbsolute(selected.executable)) {
      throw new Error(
        'Cannot persist a relative explicit qmd binary; provide an absolute filesystem path. Execution itself retains the explicit verbatim contract.',
      );
    }
    return { TEAMKB_QMD_BIN: realpathSync(selected.executable) };
  }
  if (selected.source !== 'owned') return {};
  if (!selected.runtime) throw new Error('Selected owned qmd is missing its provenance.');
  const runtime = selected.runtime;
  const nodeModules = join(realpathSync(runtimeDirectory), 'node_modules');
  const forbidden = [nodeModules];
  if (existsSync(nodeModules)) forbidden.push(realpathSync(nodeModules));
  if (forbidden.some((root) => withinOrEqual(root, runtime.root))) {
    throw new Error(
      'Cannot persist an owned qmd runtime beneath plugin-runtime/node_modules; place the verified artifact in a separate prefix before registration.',
    );
  }
  return {
    TEAMKB_QMD_RUNTIME: JSON.stringify({
      root: runtime.root,
      manifestSha256: runtime.manifestSha256,
    }),
  };
}

/**
 * A failed explicitly configured choice is not an undeclared legacy miss.
 * Inspect presence only; selection/parsing/validation remain Registrar-owned.
 * @param {import('../src/qmd-command.js').LocalQmdCheck} checked
 * @param {NodeJS.ProcessEnv} [env]
 */
export function qmdAvailabilityOutcome(checked, env = process.env) {
  const version = checked.result.stdout.trim();
  const major = version.match(/(\d+)\.\d+\.\d+/);
  const reason =
    checked.result.exitCode !== 0
      ? checked.result.stderr.trim() ||
        `qmd availability exited with code ${checked.result.exitCode}`
      : !major
        ? 'qmd availability did not report a parseable version'
        : Number(major[1]) < 2
          ? `${version} is too old; qmd-backed retrieval needs qmd 2.x`
          : undefined;
  const selected = checked.provenance?.source;
  const required =
    selected === 'explicit' ||
    selected === 'env' ||
    selected === 'owned' ||
    Boolean(env.TEAMKB_QMD_BIN?.trim()) ||
    env.TEAMKB_QMD_RUNTIME !== undefined;
  if (reason !== undefined && required) {
    throw new Error(
      `Configured qmd selection refused: ${reason}. Repair the pin or owned declaration before local capture.`,
    );
  }
  return { available: reason === undefined, version, reason };
}

/** POSIX shell rendering only; process execution uses structured argv.
 * @param {string} value
 */
export function shellQuote(value) {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

/**
 * @param {{scope: string, tenant: string, base: string, qmdEnvironment?: Record<string, string>}} args
 * @param {string} bootstrapPath
 */
export function mcpRegistrationArgs(args, bootstrapPath) {
  return [
    'mcp',
    'add',
    'governed-brain',
    '-s',
    args.scope,
    '-e',
    `TEAMKB_TENANT_ID=${args.tenant}`,
    '-e',
    `TEAMKB_BASE_PATH=${args.base}`,
    ...Object.entries(args.qmdEnvironment ?? {}).flatMap(([key, value]) => [
      '-e',
      `${key}=${value}`,
    ]),
    '--',
    'node',
    bootstrapPath,
  ];
}
