#!/usr/bin/env node
/**
 * Build an MCPB bundle (Claude Desktop and other MCPB hosts) and the matching
 * MCP Registry server.json.
 *
 *   node scripts/build-mcpb.mjs                 # portable bundle, dist/
 *   node scripts/build-mcpb.mjs --with-native   # also ship this machine's provisioned
 *                                               # plugin-runtime/node_modules (platform-locked)
 *   node scripts/build-mcpb.mjs --out <dir>
 *
 * The portable bundle runs team mode as-is. Local mode provisions its three
 * native modules with `npm ci` on first start, which needs npm on PATH; hosts
 * that run bundles on an embedded Node without npm need a --with-native build
 * for their platform.
 *
 * server.json points at the GitHub release asset for this version. It is only
 * valid to publish (mcp-publisher) after that asset is uploaded with the exact
 * bytes hashed here. This script never publishes or uploads anything.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const MCPB_CLI = '@anthropic-ai/mcpb@2.1.2';
export const REGISTRY_NAME = 'io.github.jeremylongshore/governed-second-brain';
export const REGISTRY_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';
export const RUNTIME_FILES = [
  'plugin-runtime/bootstrap.cjs',
  'plugin-runtime/capture.cjs',
  'plugin-runtime/http.cjs',
  'plugin-runtime/governed-brain.cjs',
  'plugin-runtime/qmd-command.cjs',
  'plugin-runtime/local-review.cjs',
  'plugin-runtime/local-recovery.cjs',
  'plugin-runtime/package.json',
  'plugin-runtime/package-lock.json',
  'LICENSE',
];

const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));

/**
 * How to run npx without a shell. On Windows `npx` is a .cmd shim that Node refuses
 * to execute without one, so run npm's own npx-cli.js with this Node instead.
 */
/** The downloaded packer needs no brain settings: strip every TEAMKB_* variable (token included). */
export function packerEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith('TEAMKB_')));
}

export function npxCommand(platform = process.platform, execPath = process.execPath) {
  if (platform !== 'win32') return ['npx'];
  const cli = join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  if (!existsSync(cli)) throw new Error(`npx-cli.js not found next to ${execPath}; run from a standard Node install`);
  return [execPath, cli];
}

export function bundleFileName(version, nativePlatform) {
  const suffix = nativePlatform ? `-${nativePlatform}` : '';
  return `governed-second-brain-${version}${suffix}.mcpb`;
}

/** The MCP Registry entry for one built bundle. Pure, so tests can validate it. */
/**
 * The MCP Registry entry for a built bundle. Description, homepage, repository and
 * display name come from mcpb/manifest.json, so the two cannot drift apart.
 */
export function serverJson({ version, fileName, sha256, manifest = readJson('mcpb/manifest.json') }) {
  const repo = manifest.repository.url;
  return {
    $schema: REGISTRY_SCHEMA,
    name: REGISTRY_NAME,
    title: manifest.display_name,
    description: manifest.description,
    version,
    websiteUrl: manifest.homepage,
    repository: { url: repo, source: 'github' },
    packages: [
      {
        registryType: 'mcpb',
        identifier: `${repo}/releases/download/v${version}/${fileName}`,
        version,
        fileSha256: sha256,
        transport: { type: 'stdio' },
      },
    ],
  };
}

function main(argv) {
  const withNative = argv.includes('--with-native');
  const outIndex = argv.indexOf('--out');
  const outDir = outIndex === -1 ? join(ROOT, 'dist') : argv[outIndex + 1];
  const pkg = readJson('package.json');
  const manifest = readJson('mcpb/manifest.json');
  if (manifest.version !== pkg.version) {
    throw new Error(`mcpb/manifest.json version ${manifest.version} != package.json ${pkg.version}`);
  }

  const stage = mkdtempSync(join(tmpdir(), 'bbb-mcpb-'));
  try {
    for (const file of RUNTIME_FILES) {
      if (!existsSync(join(ROOT, file))) throw new Error(`missing runtime file ${file}`);
      mkdirSync(join(stage, file, '..'), { recursive: true });
      cpSync(join(ROOT, file), join(stage, file));
    }
    let nativePlatform = '';
    if (withNative) {
      const modules = join(ROOT, 'plugin-runtime', 'node_modules');
      if (!existsSync(modules)) throw new Error('--with-native needs a provisioned plugin-runtime/node_modules');
      cpSync(modules, join(stage, 'plugin-runtime', 'node_modules'), { recursive: true });
      nativePlatform = `${process.platform}-${process.arch}`;
      manifest.compatibility = { ...manifest.compatibility, platforms: [process.platform] };
    }
    writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    // mcpb's default ignore list drops package-lock.json, but first-start
    // provisioning runs `npm ci`, which refuses to run without it. Re-include it.
    writeFileSync(join(stage, '.mcpbignore'), '.mcpbignore\n!plugin-runtime/package-lock.json\n');

    mkdirSync(outDir, { recursive: true });
    const fileName = bundleFileName(pkg.version, nativePlatform);
    const bundle = join(outDir, fileName);
    const [cmd, ...pre] = npxCommand();
    execFileSync(cmd, [...pre, '-y', MCPB_CLI, 'pack', stage, bundle], { stdio: 'inherit', env: packerEnv() });

    const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex');
    const server = serverJson({ version: pkg.version, fileName, sha256 });
    writeFileSync(join(outDir, 'server.json'), JSON.stringify(server, null, 2) + '\n');
    process.stdout.write(`\n${basename(bundle)}  sha256 ${sha256}\n${join(outDir, 'server.json')}\n`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`build-mcpb: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
