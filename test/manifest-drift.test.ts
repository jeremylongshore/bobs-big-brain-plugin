/**
 * Manifest drift gate: every host manifest this repository ships must describe
 * the same plugin (name + version) and launch the same MCP server entry
 * (`node <root>/plugin-runtime/bootstrap.cjs`). Agent Plugins 1.0 manifests are
 * also validated against the vendored copies of the published schemas in
 * schemas/agent-plugins/1.0.0/ (fetched from agent-plugins.org; ajv is resolved
 * through the MCP SDK, which already depends on it).
 *
 * A host manifest that is not present is skipped, so later packaging phases
 * only need to add a row to HOST_MANIFESTS.
 */
import { describe, expect, test } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string): Record<string, any> => JSON.parse(readFileSync(join(root, path), 'utf8'));

const pkg = read('package.json');
const NAME = 'governed-second-brain';
const SERVER = 'governed-brain';
const ENTRY = 'plugin-runtime/bootstrap.cjs';

interface Launch {
  command: string;
  args: string[];
}

interface HostManifest {
  path: string;
  identity: (doc: Record<string, any>) => { name: string; version: string };
  /** Server launch, when this manifest declares one inline. */
  launch?: (doc: Record<string, any>) => Launch | undefined;
}

const HOST_MANIFESTS: HostManifest[] = [
  {
    path: '.claude-plugin/plugin.json',
    identity: (d) => ({ name: d.name, version: d.version }),
    launch: (d) => d.mcpServers?.[SERVER],
  },
  {
    path: '.claude-plugin/marketplace.json',
    identity: (d) => {
      const entry = d.plugins.find((p: { name: string }) => p.name === NAME);
      expect(d.metadata.version).toBe(entry.version);
      return { name: entry.name, version: entry.version };
    },
  },
  {
    path: 'plugin.json',
    identity: (d) => ({ name: d.name, version: d.version }),
  },
];

const SERVER_CONFIGS: { path: string; root: string }[] = [
  { path: '.mcp.json', root: '' },
  { path: 'mcp.json', root: '${PLUGIN_ROOT}/' },
];

describe('manifest drift', () => {
  test.each(HOST_MANIFESTS.filter((m) => existsSync(join(root, m.path))))(
    '$path names the same plugin and version as package.json',
    (manifest) => {
      const { name, version } = manifest.identity(read(manifest.path));
      expect(name).toBe(NAME);
      expect(version).toBe(pkg.version);
    },
  );

  test.each(HOST_MANIFESTS.filter((m) => m.launch && existsSync(join(root, m.path))))(
    '$path launches the shared bootstrap entry',
    (manifest) => {
      const launch = manifest.launch!(read(manifest.path));
      expect(launch?.command).toBe('node');
      expect(launch?.args).toHaveLength(1);
      expect(launch!.args[0].endsWith(`/${ENTRY}`)).toBe(true);
    },
  );

  test.each(SERVER_CONFIGS)('$path launches the shared bootstrap entry', ({ path, root: prefix }) => {
    const server = read(path).mcpServers[SERVER];
    expect(server.command).toBe('node');
    expect(server.args).toEqual([`${prefix}${ENTRY}`]);
  });

  test('the bootstrap entry exists', () => {
    expect(existsSync(join(root, ENTRY))).toBe(true);
  });
});

describe('Agent Plugins 1.0 schema conformance', () => {
  const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@modelcontextprotocol/sdk/package.json'));
  const Ajv2020 = sdkRequire('ajv/dist/2020').default;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const schemaDir = 'schemas/agent-plugins/1.0.0';

  test.each([
    ['plugin.json', 'plugin.schema.json'],
    ['mcp.json', 'mcp.schema.json'],
  ])('%s validates against the published schema', (doc, schema) => {
    const validate = ajv.compile(read(`${schemaDir}/${schema}`));
    const ok = validate(read(doc));
    expect(validate.errors ?? []).toEqual([]);
    expect(ok).toBe(true);
  });

  test('the vendored schemas are the 1.0.0 documents they claim to be', () => {
    expect(read(`${schemaDir}/plugin.schema.json`).$id).toBe(read('plugin.json').$schema);
    expect(read(`${schemaDir}/mcp.schema.json`).$id).toBe(read('mcp.json').$schema);
  });

  test('every skill directory carries a SKILL.md (Agent Plugins skill discovery)', () => {
    for (const skill of ['brain', 'brain-save']) {
      expect(existsSync(join(root, 'skills', skill, 'SKILL.md'))).toBe(true);
    }
  });
});
