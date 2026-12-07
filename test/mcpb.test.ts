/**
 * MCPB bundle + MCP Registry entry. The bundle itself is built by
 * scripts/build-mcpb.mjs (it needs npx + network for the mcpb CLI, so CI does
 * not pack it); these tests pin what the script emits.
 */
import { describe, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error — plain ESM build script without type declarations.
import { bundleFileName, npxCommand, packerEnv, REGISTRY_NAME, REGISTRY_SCHEMA, RUNTIME_FILES, serverJson } from '../scripts/build-mcpb.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const schemaDir = 'schemas/mcp-registry/2025-12-11';

describe('MCP Registry server.json', () => {
  const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@modelcontextprotocol/sdk/package.json'));
  const Ajv = sdkRequire('ajv').default;
  const ajv = new Ajv({ strict: false, allErrors: true });

  test('the vendored registry schema matches its recorded hash', () => {
    const source = read(`${schemaDir}/SOURCE.json`);
    const meta = source.files['server.schema.json'];
    const bytes = readFileSync(join(root, schemaDir, 'server.schema.json'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(meta.sha256);
  });

  test('the emitted entry validates and points at a hashed release asset', () => {
    const version = read('package.json').version;
    const fileName = bundleFileName(version, '');
    const entry = serverJson({ version, fileName, sha256: 'a'.repeat(64) });
    const validate = ajv.compile(read(`${schemaDir}/server.schema.json`));
    expect(validate(entry), JSON.stringify(validate.errors)).toBe(true);
    expect(entry.name).toBe(REGISTRY_NAME);
    expect(entry.packages[0].identifier).toBe(
      `https://github.com/jeremylongshore/bobs-big-brain-plugin/releases/download/v${version}/${fileName}`,
    );
    expect(entry.packages[0].fileSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('native builds are named per platform', () => {
    expect(bundleFileName('1.2.0', 'linux-x64')).toBe('governed-second-brain-1.2.0-linux-x64.mcpb');
  });
});

describe('MCPB manifest', () => {
  test('ships every runtime file the bootstrap needs, lockfile included', () => {
    expect(RUNTIME_FILES).toContain('plugin-runtime/package-lock.json');
    expect(RUNTIME_FILES).toContain('plugin-runtime/capture.cjs');
    expect(RUNTIME_FILES).toContain('plugin-runtime/governed-brain.cjs');
  });

  test('team credentials come from user_config and the token is marked sensitive', () => {
    const manifest = read('mcpb/manifest.json');
    expect(manifest.server.mcp_config.env.TEAMKB_API_TOKEN).toBe('${user_config.team_api_token}');
    expect(manifest.user_config.team_api_token.sensitive).toBe(true);
    for (const field of Object.values(manifest.user_config) as { required?: boolean }[]) {
      expect(field.required).toBe(false); // empty = local mode
    }
  });
});

describe('npxCommand', () => {
  test('POSIX runs npx directly', () => {
    expect(npxCommand('linux', '/usr/bin/node')).toEqual(['npx']);
  });

  test('Windows runs npm\'s npx-cli.js with node instead of the .cmd shim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsb-npx-'));
    const cli = join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    mkdirSync(join(dir, 'node_modules', 'npm', 'bin'), { recursive: true });
    writeFileSync(cli, '');
    const node = join(dir, 'node.exe');
    expect(npxCommand('win32', node)).toEqual([node, cli]);
    expect(() => npxCommand('win32', join(dir, 'missing', 'node.exe'))).toThrow(/npx-cli\.js not found/);
  });
});

describe('team tenant', () => {
  test('the bundle names the tenant as required for team mode', () => {
    const tenant = JSON.parse(readFileSync(join(root, 'mcpb/manifest.json'), 'utf8')).user_config.team_tenant_id;
    expect(tenant.title).toMatch(/required for team mode/i);
  });
});

describe('packerEnv', () => {
  test('drops every TEAMKB_* variable and keeps the rest', () => {
    const env = packerEnv({ PATH: '/bin', HOME: '/h', TEAMKB_API_TOKEN: 'x', TEAMKB_API_URL: 'y', teamkb_home: 'z' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h' });
  });
});

describe('registry entry single source', () => {
  test('metadata comes from mcpb/manifest.json and the schema URL from SOURCE.json', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'mcpb/manifest.json'), 'utf8'));
    const entry = serverJson({ version: '9.9.9', fileName: 'x.mcpb', sha256: 'b'.repeat(64) });
    expect(entry.title).toBe(manifest.display_name);
    expect(entry.description).toBe(manifest.description);
    expect(entry.websiteUrl).toBe(manifest.homepage);
    expect(entry.repository.url).toBe(manifest.repository.url);
    expect(entry.packages[0].identifier.startsWith(`${manifest.repository.url}/releases/download/v9.9.9/`)).toBe(true);
    const source = JSON.parse(readFileSync(join(root, 'schemas/mcp-registry/2025-12-11/SOURCE.json'), 'utf8'));
    expect(REGISTRY_SCHEMA).toBe(source.files['server.schema.json'].url);
  });
});

