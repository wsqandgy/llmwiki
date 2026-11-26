#!/usr/bin/env node
/**
 * Builds the three packages as they are published, into build/:
 *
 *   build/contracts   @llmwiki/contracts   shapes shared by the other two
 *   build/server      @llmwiki/server      llmwiki-server, with its migrations, rules and web interface
 *   build/cli         @llmwiki/cli         llmwiki, with the skill
 *
 * The sources are TypeScript that Node runs as it is. That stops at the door of
 * node_modules: Node does not strip types from installed packages, so what is published is
 * JavaScript. Nothing else changes; the compiled tree mirrors src/, and everything that
 * finds a file relative to the code finds it in the same place.
 *
 * Only what is listed here goes into a package. Nothing is taken from the repository root
 * except README.md and LICENSE, and those only when they exist.
 *
 *   node scripts/build-packages.mjs [--version X.Y.Z]
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const build = join(root, 'build');
const versionFlag = process.argv.indexOf('--version');
const version = versionFlag === -1 ? JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version : process.argv[versionFlag + 1];
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? '')) {
  console.error('error: --version needs a version such as 0.1.0');
  process.exit(2);
}

/** Directories copied into a package beside the compiled code: [from, relative to the repository; to, relative to the package]. */
const PACKAGES = {
  contracts: { assets: [] },
  server: { assets: [['packages/server/models', 'models'], ['packages/server/migrations', 'migrations'], ['packages/server/rules', 'rules'], ['packages/server/web', 'web']] },
  cli: { assets: [['skills', 'skills']] },
};

rmSync(build, { recursive: true, force: true });
mkdirSync(build, { recursive: true });

// One compilation for all three, so that the import of the shared package is checked against its source.
const compiled = join(build, '.compiled');
const tsconfig = join(build, 'tsconfig.build.json');
writeFileSync(
  tsconfig,
  JSON.stringify(
    {
      extends: '../tsconfig.json',
      compilerOptions: {
        noEmit: false,
        rewriteRelativeImportExtensions: true,
        rootDir: '../packages',
        outDir: './.compiled',
        declaration: false,
        sourceMap: false,
        removeComments: false,
      },
      include: ['../packages/*/src/**/*.ts'],
    },
    null,
    2,
  ),
);
execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', tsconfig], { cwd: root, stdio: 'inherit' });

for (const [name, spec] of Object.entries(PACKAGES)) {
  const out = join(build, name);
  cpSync(join(compiled, name, 'src'), join(out, 'dist'), { recursive: true });
  for (const [from, to] of spec.assets) cpSync(join(root, from), join(out, to), { recursive: true });
  for (const file of ['README.md', 'LICENSE']) {
    if (existsSync(join(root, file))) cpSync(join(root, file), join(out, file));
  }

  const source = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));
  const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const manifest = {
    name: source.name,
    version,
    description: source.description,
    type: 'module',
    license: rootManifest.license,
    engines: rootManifest.engines,
    ...(source.bin === undefined ? {} : { bin: Object.fromEntries(Object.entries(source.bin).map(([command]) => [command, './dist/bin.js'])) }),
    ...(source.exports === undefined ? {} : { exports: { '.': './dist/index.js' } }),
    // The three are released together and at the same version: a server and a CLI never meet a different set of shapes.
    ...(source.dependencies === undefined ? {} : { dependencies: Object.fromEntries(Object.keys(source.dependencies).map((dependency) => [dependency, version])) }),
    files: ['dist', ...spec.assets.map(([, to]) => to), 'README.md', 'LICENSE'],
  };
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  if (source.bin !== undefined) chmodSync(join(out, 'dist', 'bin.js'), 0o755);
}
rmSync(compiled, { recursive: true, force: true });
rmSync(tsconfig, { force: true });

// Nothing written in TypeScript may be left: Node would refuse to load it from node_modules.
const leftovers = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) walk(join(dir, entry.name));
    else if (entry.name.endsWith('.ts')) leftovers.push(join(dir, entry.name));
  }
};
walk(build);
if (leftovers.length > 0) {
  console.error(`error: TypeScript sources ended up in the packages:\n  ${leftovers.join('\n  ')}`);
  process.exit(1);
}
console.log(`Built ${Object.keys(PACKAGES).map((name) => `build/${name}`).join(', ')} at version ${version}`);
