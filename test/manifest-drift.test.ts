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
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string): Record<string, any> => JSON.parse(readFileSync(join(root, path), 'utf8'));

const pkg = read('package.json');
const NAME: string = pkg.name;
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
  /** False for build inputs that ship in a release asset, not in the npm package. */
  npm?: boolean;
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
  {
    // Codex overlay on the Agent Plugins root manifest (interface + skills).
    path: '.codex-plugin/plugin.json',
    identity: (d) => {
      expect(d.skills).toBe('./skills/');
      expect(d.hooks).toBeUndefined(); // Codex's public directory excludes plugins with lifecycle hooks.
      // A copy of the root identity, not an inheritance: every shared field must match.
      const rootManifest = read('plugin.json');
      for (const key of ['description', 'author', 'homepage', 'repository', 'license', 'keywords']) {
        expect(d[key], key).toEqual(rootManifest[key]);
      }
      return { name: d.name, version: d.version };
    },
  },
  {
    // Codex repo marketplace: one local entry pointing at this repository root.
    path: '.agents/plugins/marketplace.json',
    identity: (d) => {
      expect(d.plugins).toHaveLength(1);
      expect(d.plugins[0].source).toEqual({ source: 'local', path: './' });
      return { name: d.plugins[0].name, version: pkg.version };
    },
  },
  {
    // MCPB bundle manifest (Claude Desktop and other MCPB hosts).
    path: 'mcpb/manifest.json',
    identity: (d) => ({ name: d.name, version: d.version }),
    launch: (d) => d.server?.mcp_config,
    npm: false, // packed into the .mcpb release asset by scripts/build-mcpb.mjs
  },
];

/** No manifest may declare the capture hook: autocapture is enabled per host by consent only. */
const NO_PLUGIN_HOOKS = [
  'hooks/hooks.json',
  'com.github.copilot/hooks/hooks.json',
  '.cursor-plugin/hooks.json',
  '.codex-plugin/hooks.json',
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

  test('every known host-manifest location present in the repo is registered here', () => {
    // Locations hosts read plugin or marketplace manifests from. A file at one of
    // these paths that is not in HOST_MANIFESTS / SERVER_CONFIGS escapes the drift gate.
    const known = [
      'plugin.json',
      'mcp.json',
      '.mcp.json',
      '.claude-plugin/plugin.json',
      '.claude-plugin/marketplace.json',
      '.codex-plugin/plugin.json',
      '.agents/plugins/marketplace.json',
      '.cursor-plugin/plugin.json',
      '.grok-plugin/marketplace.json',
      '.grok-plugin/plugin.json',
      '.plugin/plugin.json',
      '.github/plugin/plugin.json',
      '.github/plugin/marketplace.json',
      'marketplace.json',
      'mcpb/manifest.json',
      'manifest.json',
      'server.json',
    ];
    const registered = new Set([...HOST_MANIFESTS.map((m) => m.path), ...SERVER_CONFIGS.map((c) => c.path)]);
    const unregistered = known.filter((path) => existsSync(join(root, path)) && !registered.has(path));
    expect(unregistered).toEqual([]);
  });

  test.each(NO_PLUGIN_HOOKS)('%s is absent (hooks are opt-in per host, never plugin-declared)', (path) => {
    expect(existsSync(join(root, path))).toBe(false);
  });

  test.each(['plugin.json', 'mcp.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'])(
    '%s declares no hooks',
    (path) => {
      expect(read(path).hooks).toBeUndefined();
    },
  );

  test.each(HOST_MANIFESTS.filter((m) => m.npm !== false).map((m) => m.path))('%s is in the npm files allowlist', (path) => {
    const files: string[] = pkg.files;
    expect(files.some((entry) => path === entry || path.startsWith(`${entry}/`))).toBe(true);
  });

  test('the Hermes adapter plugin.yaml carries the package version', () => {
    const yaml = readFileSync(join(root, 'adapters/hermes/governed-brain/plugin.yaml'), 'utf8');
    expect(yaml.match(/^version:\s*(\S+)\s*$/m)?.[1]).toBe(pkg.version);
    expect(yaml.match(/^name:\s*(\S+)\s*$/m)?.[1]).toBe(SERVER); // Hermes provider name = directory name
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

  test('the vendored schemas match their recorded upstream hashes and ids', () => {
    const source = read(`${schemaDir}/SOURCE.json`);
    for (const [file, meta] of Object.entries(source.files as Record<string, { url: string; sha256: string }>)) {
      const bytes = readFileSync(join(root, schemaDir, file));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(meta.sha256);
      expect(read(`${schemaDir}/${file}`).$id).toBe(meta.url);
    }
    expect(read(`${schemaDir}/plugin.schema.json`).$id).toBe(read('plugin.json').$schema);
    expect(read(`${schemaDir}/mcp.schema.json`).$id).toBe(read('mcp.json').$schema);
  });

  test('every skill directory carries a SKILL.md (Agent Plugins skill discovery)', () => {
    for (const skill of ['brain', 'brain-save']) {
      expect(existsSync(join(root, 'skills', skill, 'SKILL.md'))).toBe(true);
    }
  });
});
