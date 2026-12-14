import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, GRAPH_PATH, benchmark, buildGraph, initConfig, outputFor, validateGraph, writeGraph } from '../src/core.mjs';

const cli = fileURLToPath(new URL('../bin/knowledge-map.mjs', import.meta.url));
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const fixtureGit = (root, args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', env });
const write = (root, path, value) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), value); };
const commit = root => { fixtureGit(root, ['add', '.']); fixtureGit(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']); };
const km = (root, ...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--root', root], { encoding: 'utf8', env: { ...process.env } }));

function repo(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'km-init-'));
  const cache = mkdtempSync(join(tmpdir(), 'km-cache-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(cache, { recursive: true, force: true }); delete process.env.KNOWLEDGE_MAP_CACHE; });
  process.env.KNOWLEDGE_MAP_CACHE = cache;
  fixtureGit(root, ['init', '-q']);
  for (const [path, value] of Object.entries(files)) write(root, path, value);
  commit(root);
  return root;
}
const FILES = {
  'src/a.ts': 'import { b } from "./b";\nexport const call = () => invoke("not_tauri");\n',
  'src/b.ts': 'export const b = 1;\n',
  'README.md': '[a](src/a.ts)\n',
};
const AT = { generatedAt: '2026-12-14T00:00:00.000Z' };

test('init writes only the config, freezing what detect reports, and switches to installed mode', t => {
  const root = repo(t, FILES);
  const detected = km(root, 'detect');
  const zero = buildGraph(root, AT);
  const result = km(root, 'init');
  assert.equal(result.mode, 'installed');
  // The local .gitignore keeps the cache out of Git without touching the root one.
  assert.equal(result.graphIgnored, true);
  assert.deepEqual(result.created, ['.knowledge-map/.gitignore', CONFIG_PATH]);
  assert.equal(fixtureGit(root, ['status', '--porcelain', '--untracked-files=all']), `?? .knowledge-map/.gitignore\n?? ${CONFIG_PATH}\n`);
  const config = JSON.parse(readFileSync(join(root, CONFIG_PATH), 'utf8'));
  assert.deepEqual(config, detected.config);
  assert.deepEqual(config.adapters, ['typescript', 'documentation']);
  assert.deepEqual(km(root, 'where'), { mode: 'installed', output: join(outputFor(root).root, GRAPH_PATH), inRepo: true });
  assert.equal(km(root, 'detect').mode, 'installed');

  // Same graph as zero-config, plus the config itself as a source file.
  const installed = buildGraph(root, AT);
  const strip = g => ({ nodes: g.nodes.filter(n => n.path !== CONFIG_PATH), edges: g.edges, adapters: g.coverage.adapters });
  assert.deepEqual(strip(installed), strip(zero));
  assert.ok(installed.nodes.some(n => n.path === CONFIG_PATH));
  assert.equal(installed.edges.filter(e => e.type === 'invokes').length, 0);
});

test('init -> build -> validate stays current, also after committing the config; the cache stays untracked', t => {
  const root = repo(t, FILES);
  initConfig(root);
  const built = km(root, 'build');
  assert.equal(built.mode, 'installed');
  assert.equal(built.output, join(outputFor(root).root, GRAPH_PATH));
  assert.equal(km(root, 'validate').freshness, 'current');
  commit(root);
  assert.equal(km(root, 'build').freshness, 'current');
  // The graph sits in .knowledge-map/cache/, ignored and excluded, so it never feeds itself.
  assert.equal(km(root, 'build').freshness, 'current');
  assert.equal(km(root, 'validate').freshness, 'current');
  assert.equal(fixtureGit(root, ['status', '--porcelain']), '');
});

test('init excludes inputs zero-config only skips, so the installed build does not abort', t => {
  const root = repo(t, { ...FILES, 'data/bin.json': 'a\0b', 'data/huge.json': 'x'.repeat(2097153) });
  symlinkSync('src/a.ts', join(root, 'link.ts')); commit(root);
  const result = initConfig(root);
  assert.deepEqual(result.excludedSkipped, ['data/bin.json', 'data/huge.json', 'link.ts']);
  const graph = buildGraph(root);
  writeGraph(root, graph);
  assert.equal(validateGraph(root).freshness, 'current');
  assert.ok(!graph.nodes.some(n => ['data/bin.json', 'data/huge.json', 'link.ts'].includes(n.path)));
});

test('init refuses to overwrite and rejects unrelated options', t => {
  const root = repo(t, FILES);
  initConfig(root);
  const before = readFileSync(join(root, CONFIG_PATH), 'utf8');
  assert.throws(() => initConfig(root), /already exists/);
  assert.equal(readFileSync(join(root, CONFIG_PATH), 'utf8'), before);
  assert.throws(() => execFileSync(process.execPath, [cli, 'init', '--root', root, '--out', join(root, 'x.json')], { stdio: 'pipe' }), /Usage/);
  assert.throws(() => execFileSync(process.execPath, [cli, 'init', 'extra', '--root', root], { stdio: 'pipe' }), /Usage/);
  assert.equal(existsSync(join(root, 'x.json')), false);
});

test('init refuses a symlinked .knowledge-map directory', t => {
  const root = repo(t, FILES);
  const elsewhere = mkdtempSync(join(tmpdir(), 'km-elsewhere-')); t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  symlinkSync(elsewhere, join(root, '.knowledge-map'));
  assert.throws(() => initConfig(root), /Unsafe config directory/);
  assert.equal(existsSync(join(elsewhere, 'config.json')), false);
});

test('bench is read-only and reports resolution, uncovered languages and limits; init embeds it', t => {
  const root = repo(t, {
    ...FILES,
    'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["src/*"] } } }',
    'src/c.ts': 'import { b } from "@/b";\nimport x from "./gone";\n',
    'src/lonely.ts': 'export {};\n',
    ...Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(n => [`db/${n}.sql`, 'select 1;\n'])),
    'logo.png': 'png',
  });
  const report = km(root, 'bench');
  assert.equal(fixtureGit(root, ['status', '--porcelain', '--ignored']), '');
  assert.equal(readdirSync(process.env.KNOWLEDGE_MAP_CACHE).length, 0);
  assert.equal(report.mode, 'zero-config');
  assert.ok(Number.isInteger(report.buildMs.median));
  assert.deepEqual(report.imports, { resolved: 2, unresolved: 1, resolvedPct: 66.7 });
  assert.deepEqual(report.graph.edgesByProvenance, { 'markdown:local-link': 1, 'typescript-paths': 1, 'typescript-static': 1 });
  assert.deepEqual(report.notMapped, { '.sql': 5, '.png': 1 });
  assert.equal(report.isolatedCodeFiles.count, 1);
  assert.equal(report.hints.length, 2);
  assert.match(report.hints[1], /\.sql \(5\)/);
  assert.doesNotMatch(report.hints[1], /png/);
  assert.equal(initConfig(root).benchmark.mode, 'installed');
});

test('bench flags aliases the map does not follow, ignoring declared deps, builtins and node:', t => {
  const root = repo(t, {
    'package.json': JSON.stringify({ name: 'app', dependencies: { react: '1' }, devDependencies: { '@types/node': '1' } }),
    'packages/ui/package.json': JSON.stringify({ name: '@acme/ui' }),
    'packages/ui/index.ts': 'export const Button = 1;\n',
    'src/a.ts': 'import "@/b";\nimport "@/c/d";\nimport React from "react";\nimport fs from "fs";\nimport path from "node:path";\nimport { Button } from "@acme/ui";\nimport x from "left-pad";\nimport logo from "/assets/logo.svg";\nimport v from "virtual:pwa";\n',
  });
  const report = benchmark(root, { runs: 1 });
  assert.deepEqual(report.unresolvedBareImports, { '@/*': 2, '@acme/ui': 1, 'left-pad': 1 });
  assert.ok(report.hints.some(h => /4 non-relative imports/.test(h)));
});

test('bench and init survive a failing build', t => {
  const big = repo(t, { ...FILES });
  write(big, '.knowledge-map/config.json', JSON.stringify({ schemaVersion: 1, root: '.', include: ['**'], exclude: [], extensions: ['.ts', '.md'], limits: { maxNodes: 2 } }));
  const report = benchmark(big, { runs: 1 });
  assert.match(report.error, /limits/);
  assert.match(report.hints[0], /exceeds the v1 graph limits/);
});
