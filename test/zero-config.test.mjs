import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGraph, outputFor, readGraph, validateGraph, writeGraph } from '../src/core.mjs';
import { detectAdapters } from '../src/adapters/index.mjs';

const cli = fileURLToPath(new URL('../bin/knowledge-map.mjs', import.meta.url));
const fixtureGit = (root, args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
const write = (root, path, value) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), value); };
const commit = root => { fixtureGit(root, ['add', '.']); fixtureGit(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']); };

function repo(t, files, { commitIt = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'km-zero-'));
  const cache = mkdtempSync(join(tmpdir(), 'km-cache-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(cache, { recursive: true, force: true }); delete process.env.KNOWLEDGE_MAP_CACHE; });
  process.env.KNOWLEDGE_MAP_CACHE = cache;
  fixtureGit(root, ['init', '-q']);
  for (const [path, value] of Object.entries(files)) write(root, path, value);
  if (commitIt) commit(root);
  return { root, cache };
}

test('zero-config writes nothing inside the repository and keys the cache by checkout', t => {
  const { root, cache } = repo(t, {
    'src/a.ts': 'import { b } from "./b";\nexport const call = () => invoke("not_tauri");\n',
    'src/b.ts': 'export const b = 1;\n',
    'README.md': '[a](src/a.ts)\n',
  });
  const graph = buildGraph(root, { generatedAt: '2026-12-14T00:00:00.000Z' });
  const file = writeGraph(root, graph);
  assert.ok(file.startsWith(cache));
  assert.equal(outputFor(root).inRepo, false);
  assert.equal(existsSync(join(root, '.knowledge-map')), false);
  assert.equal(fixtureGit(root, ['status', '--porcelain', '--ignored']), '');
  assert.deepEqual(readGraph(root), graph);
  assert.equal(validateGraph(root).freshness, 'current');
  assert.deepEqual(graph.coverage.adapters, ['typescript', 'documentation']);
  assert.ok(graph.edges.some(e => e.source === 'file:src/a.ts' && e.target === 'file:src/b.ts'));
  assert.ok(graph.edges.some(e => e.type === 'documents'));
});

test('without tauri, invoke() and #[tauri::command] produce no command nodes or diagnostics', t => {
  const { root } = repo(t, {
    'web/app.ts': 'invoke("read_state");\n',
    'src/lib.rs': '#[tauri::command]\nfn read_state() {}\nfn setup() { tauri::generate_handler![read_state]; }\n',
    'Cargo.toml': '[package]\nname = "plain"\n',
  });
  const graph = buildGraph(root);
  assert.deepEqual(graph.coverage.adapters, ['typescript', 'rust']);
  assert.equal(graph.nodes.filter(n => n.id.startsWith('command:')).length, 0);
  assert.equal(graph.edges.filter(e => e.type === 'invokes').length, 0);
  assert.equal(graph.diagnostics.filter(d => String(d.target ?? '').startsWith('command:') || /tauri|command/.test(d.type ?? d.code)).length, 0);
});

test('tauri is detected from Cargo.toml and links invoke() to the Rust command', t => {
  const { root } = repo(t, {
    'src/api.ts': 'export const load = () => invoke("read_state");\n',
    'src-tauri/Cargo.toml': '[dependencies]\ntauri = { version = "2" }\n',
    'src-tauri/src/lib.rs': '#[tauri::command]\nfn read_state() {}\nfn setup() { tauri::generate_handler![read_state]; }\n',
  });
  const graph = buildGraph(root);
  assert.ok(graph.coverage.adapters.includes('tauri'));
  assert.ok(graph.edges.some(e => e.source === 'file:src/api.ts' && e.target === 'command:read_state'));
});

test('zero-config skips oversize and binary inputs with diagnostics instead of failing', t => {
  const { root } = repo(t, { 'src/a.ts': 'export {};\n', 'src/huge.json': 'x'.repeat(2097153), 'src/bin.json': 'a\0b' });
  const graph = buildGraph(root);
  assert.deepEqual(graph.diagnostics.map(d => d.code).filter(c => c.startsWith('skipped')).sort(), ['skipped-binary', 'skipped-large-file']);
  assert.ok(!graph.nodes.some(n => n.path === 'src/huge.json'));
});

test('clear errors outside git and before the first commit; --out overrides the location', t => {
  const { root } = repo(t, { 'src/a.ts': 'export {};\n' }, { commitIt: false });
  assert.throws(() => buildGraph(root), /no commits yet/);
  const plain = mkdtempSync(join(tmpdir(), 'km-plain-')); t.after(() => rmSync(plain, { recursive: true, force: true }));
  assert.throws(() => buildGraph(plain), /Not a git repository/);
  commit(root);
  const out = join(plain, 'graph.json');
  const result = JSON.parse(execFileSync(process.execPath, [cli, 'build', '--root', root, '--out', out], { encoding: 'utf8' }));
  assert.equal(result.output, out);
  assert.equal(result.mode, 'zero-config');
  assert.ok(existsSync(out));
});

test('detectAdapters is pure and stable', () => {
  const files = new Map([['b.md', ''], ['a.rs', ''], ['tauri.conf.json', '{}'], ['x.mjs', '']]);
  assert.deepEqual(detectAdapters(files), ['typescript', 'rust', 'tauri', 'documentation']);
  assert.deepEqual(detectAdapters(new Map()), []);
});
