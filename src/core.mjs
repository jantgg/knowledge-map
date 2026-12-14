import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { builtinModules } from 'node:module';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ADAPTERS, detectAdapters } from './adapters/index.mjs';
import { collectTypeScript } from './adapters/typescript.mjs';
import { collectRust } from './adapters/rust.mjs';
import { collectPython } from './adapters/python.mjs';

const ADAPTERS_IMPL = { typescript: collectTypeScript, rust: collectRust, python: collectPython };

// Portable graph contract v1. Field names, diagnostics keys and limits are
// frozen; do not "tidy" them without a schema bump.
// Installed mode lives in .knowledge-map/: a versioned config.json and a
// git-ignored cache/ (init writes .knowledge-map/.gitignore, never the root one).
export const CONFIG_PATH = '.knowledge-map/config.json';
export const GRAPH_PATH = '.knowledge-map/cache/graph.json';
const LOCAL_GITIGNORE = '.knowledge-map/.gitignore';
const MAX_GRAPH_BYTES = 8 * 1024 * 1024;
const MAX_LIMITS = { maxFileBytes: 2097152, maxInputBytes: 33554432, maxNodes: 5000, maxEdges: 20000 };
export const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: 1,
  root: '.',
  include: ['**'],
  exclude: ['.knowledge-map/cache/**', '**/node_modules/**', '**/target/**', '**/dist/**', '**/build/**', '**/.git/**', '**/tmp/**', '**/vendor/**', '**/__pycache__/**', '**/.venv/**', '**/venv/**', '**/site-packages/**', '**/.tox/**', '**/*.log', '**/.env*', '**/*.lock', '**/*.tsbuildinfo', '**/*.min.js'],
  extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.rs', '.py', '.css', '.md', '.json', '.toml'],
});
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const hash = content => createHash('sha256').update(content).digest('hex');
const fail = message => { throw new Error(message); };
function git(root, ...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 10000, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const stderr = String(error.stderr ?? '');
    if (/not a git repository/i.test(stderr)) fail(`Not a git repository: ${root}`);
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') fail('The repository has no commits yet; commit once so the graph can record its source SHA');
    throw error;
  }
}
export function findRoot(cwd = process.cwd()) { return git(cwd, 'rev-parse', '--show-toplevel').trim(); }
export function safeRelative(path) {
  return typeof path === 'string' && path.length > 0 && Buffer.byteLength(path) <= 1000 && !isAbsolute(path) && !/[\\\0]/.test(path) && path.split('/').every(p => p && p !== '.' && p !== '..' && p !== '.git');
}
function inside(root, path) { const rel = relative(root, path); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)); }
function exists(path) { try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
function safeFile(root, path) {
  if (!safeRelative(path)) fail(`Unsafe source path: ${path}`);
  let current = root;
  for (const part of path.split('/')) {
    current = resolve(current, part);
    if (lstatSync(current).isSymbolicLink()) fail(`Symlink source is unsupported: ${path}`);
  }
  if (!inside(root, realpathSync(current)) || !lstatSync(current).isFile()) fail(`Source is not a repository file: ${path}`);
  return current;
}
// Files that usually hold credentials are never read, whatever the config says:
// their content would only be hashed, but a map has no reason to touch them.
const SECRET_NAMES = new Set(['.npmrc', '.pypirc', '.netrc', '.pgpass', '.htpasswd', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']);
const SECRET_EXT = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore']);
const DATA_EXT = new Set(['', '.json', '.toml', '.yaml', '.yml', '.ini', '.txt', '.cfg', '.conf']);
export function secretLike(path) {
  const parts = path.split('/'), name = parts.at(-1).toLowerCase();
  if (parts.some(p => p === '.env' || p.startsWith('.env.'))) return true;
  if (SECRET_NAMES.has(name) || SECRET_EXT.has(extname(name))) return true;
  return DATA_EXT.has(extname(name)) && /(^|[._-])(secrets?|credentials?|service[-_]?account|client[-_]secret)([._-]|$)|firebase-adminsdk/.test(name);
}
function glob(pattern) {
  if (typeof pattern !== 'string' || !pattern || isAbsolute(pattern) || pattern.includes('..') || /[\\\0]/.test(pattern)) fail('Invalid include/exclude pattern');
  let expr = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') { i++; if (pattern[i + 1] === '/') { i++; expr += '(?:.*/)?'; } else expr += '.*'; }
    else if (c === '*') expr += '[^/]*';
    else if (c === '?') expr += '[^/]';
    else expr += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(expr + '$');
}

/** Installed mode reads the versioned config; zero-config mode uses defaults
 * and detects adapters from the tracked file list. */
function installedLayout(root) {
  return exists(join(root, CONFIG_PATH)) ? { configPath: CONFIG_PATH, graphPath: GRAPH_PATH } : null;
}
export function configFor(root) {
  const layout = installedLayout(root), installed = Boolean(layout);
  const config = installed ? JSON.parse(readFileSync(safeFile(root, layout.configPath), 'utf8')) : { ...DEFAULT_CONFIG };
  if (config.schemaVersion !== 1 || config.root !== '.' || !Array.isArray(config.include) || !config.include.length || !Array.isArray(config.exclude) || !Array.isArray(config.extensions)) fail('Unsupported knowledge-map config');
  if (config.adapters !== undefined && (!Array.isArray(config.adapters) || config.adapters.some(a => !ADAPTERS.includes(a)))) fail(`Unknown adapter; supported: ${ADAPTERS.join(', ')}`);
  const limits = { ...MAX_LIMITS, ...config.limits };
  for (const [key, max] of Object.entries(MAX_LIMITS)) if (!Number.isInteger(limits[key]) || limits[key] <= 0 || limits[key] > max) fail(`Invalid limit ${key}`);
  return { ...config, limits, mode: installed ? 'installed' : 'zero-config', ...layout };
}
/** `absent`: deleted paths kept as empty placeholders, so that files still
 * importing them resolve to them (used by `impact --changed`, never written). */
export function collectSources(inputRoot, { absent = [] } = {}) {
  const root = realpathSync(inputRoot), config = configFor(root), includes = config.include.map(glob), excludes = config.exclude.map(glob);
  const names = [...new Set([...git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean), ...absent])].sort(compare);
  const placeholders = new Set(absent);
  const files = new Map(), sourceFiles = [], skipped = []; let bytes = 0;
  for (const path of names) {
    if (!safeRelative(path) || secretLike(path) || path.split('/').some(p => p === '.git') || !includes.some(re => re.test(path)) || excludes.some(re => re.test(path))) continue;
    if (!config.extensions.includes(extname(path)) && path !== '.gitignore') continue;
    if (placeholders.has(path)) { if (!exists(join(root, path))) files.set(path, ''); continue; }
    let file;
    try { file = safeFile(root, path); } catch (error) {
      if (error.code === 'ENOENT') continue;
      // Zero-config scans the whole repo; one stray symlink should not block it.
      if (config.mode === 'zero-config' && /Symlink/.test(error.message)) { skipped.push({ code: 'skipped-symlink', path, message: 'Symlinked input skipped' }); continue; }
      throw error;
    }
    const size = lstatSync(file).size;
    if (config.mode === 'zero-config' && size > config.limits.maxFileBytes) { skipped.push({ code: 'skipped-large-file', path, message: `Input larger than ${config.limits.maxFileBytes} bytes skipped` }); continue; }
    if (size > config.limits.maxFileBytes || bytes + size > config.limits.maxInputBytes) fail(`Input size limit exceeded at ${path}`);
    const raw = readFileSync(file);
    if (raw.includes(0)) { if (config.mode === 'zero-config') { skipped.push({ code: 'skipped-binary', path, message: 'Binary input skipped' }); continue; } fail(`Binary input is not supported: ${path}`); }
    bytes += size; files.set(path, raw.toString('utf8')); sourceFiles.push({ path, sha256: hash(raw) });
  }
  const sourceSha = git(root, 'rev-parse', 'HEAD').trim();
  // Configs without `adapters` detect them from the files, like zero-config.
  const adapters = config.adapters ?? detectAdapters(files);
  return { root, config: { ...config, adapters: config.adapters, resolvedAdapters: adapters }, files, sourceFiles, skipped, sourceSha, sourceFingerprint: hash(JSON.stringify(sourceFiles)) };
}
function documentationEdges(files) {
  const edges = [];
  for (const [path, text] of files) {
    if (!path.endsWith('.md')) continue;
    let fenced = false;
    text.split('\n').forEach((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; return; }
      if (fenced) return;
      for (const match of line.matchAll(/\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) {
        const target = match[1].replace(/^<|>$/g, '').split('#')[0];
        if (!target || /^(?:[a-z]+:|\/)/i.test(target)) continue;
        let decoded; try { decoded = decodeURIComponent(target); } catch { continue; }
        const normalized = relative('.', resolve('.', dirname(path), decoded)).split(sep).join('/');
        if (files.has(normalized)) edges.push({ source: `file:${path}`, target: `file:${normalized}`, type: 'documents', path, line: i + 1, provenance: 'markdown:local-link' });
      }
    });
  }
  return edges;
}
export function buildGraph(inputRoot, { generatedAt = new Date().toISOString(), absent = [] } = {}) {
  const snapshot = collectSources(inputRoot, { absent }), { files, config } = snapshot, adapters = config.resolvedAdapters;
  const nodes = [...files.keys()].map(path => ({ id: `file:${path}`, label: path, type: path.endsWith('.md') ? 'document' : 'file', path, source: { path, line: 1 }, provenance: 'repository:content-sha256' }));
  const tauri = adapters.includes('tauri'), results = [];
  // Tauri is a mode of the TS and Rust readers (invoke() calls, #[tauri::command]).
  if (adapters.includes('typescript')) results.push(ADAPTERS_IMPL.typescript({ files, tauri }));
  if (adapters.includes('rust') || tauri) results.push(ADAPTERS_IMPL.rust({ files, tauri }));
  if (adapters.includes('python')) results.push(ADAPTERS_IMPL.python({ files }));
  const diagnostics = [...snapshot.skipped, ...results.flatMap(r => r.diagnostics ?? [])];
  const rawEdges = [...(adapters.includes('documentation') ? documentationEdges(files) : []), ...results.flatMap(r => r.edges)];
  nodes.push(...results.flatMap(r => r.nodes));
  const byId = new Map();
  for (const node of nodes) { if (byId.has(node.id)) fail(`Duplicate node ID: ${node.id}`); byId.set(node.id, node); }
  const uniqueEdges = new Map();
  for (const edge of rawEdges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) { diagnostics.push({ code: 'unresolved-edge', path: edge.path, source: edge.source, target: edge.target, message: 'Unresolved static relation omitted' }); continue; }
    const key = [edge.source, edge.target, edge.type, edge.line ?? ''].join('\0');
    if (!uniqueEdges.has(key)) uniqueEdges.set(key, edge);
  }
  const scope = tauri ? 'Static file/module dependencies and registered Tauri commands; not a semantic call graph.' : 'Static file/module dependencies; not a semantic call graph.';
  const graph = { schemaVersion: 1, generatedAt, sourceSha: snapshot.sourceSha, sourceFingerprint: snapshot.sourceFingerprint, sourceFiles: snapshot.sourceFiles, coverage: { adapters, scope, files: files.size, diagnostics: diagnostics.length }, nodes: [...byId.values()].sort((a,b) => compare(a.id,b.id)), edges: [...uniqueEdges.values()].sort((a,b) => compare(JSON.stringify(a),JSON.stringify(b))), diagnostics: diagnostics.sort((a,b) => compare(JSON.stringify(a),JSON.stringify(b))) };
  validateStructure(snapshot.root, graph, config.limits, { absent: new Set(absent) });
  return graph;
}
export function validateStructure(inputRoot, graph, limits = { maxNodes: 5000, maxEdges: 20000 }, { absent = new Set() } = {}) {
  const root = realpathSync(inputRoot);
  if (graph?.schemaVersion !== 1 || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) fail('Unsupported graph structure/version');
  if (graph.nodes.length > limits.maxNodes || graph.edges.length > limits.maxEdges || Buffer.byteLength(JSON.stringify(graph)) > MAX_GRAPH_BYTES) fail('Graph exceeds portable v1 limits (8 MiB, 5000 nodes, 20000 edges)');
  const ids = new Set();
  for (const node of graph.nodes) {
    if (typeof node.id !== 'string' || !node.id.trim() || Buffer.byteLength(node.id) > 200 || ids.has(node.id)) fail('Invalid or duplicate node ID');
    if (typeof node.label !== 'string' || !node.label.trim() || Buffer.byteLength(node.label) > 300 || typeof node.provenance !== 'string' || !node.provenance.trim()) fail(`Missing node evidence: ${node.id}`);
    const path = node.source?.path ?? node.path;
    if (absent.has(path) && safeRelative(path)) { /* deleted placeholder, in-memory only */ } else try { safeFile(root, path); } catch (error) { if (error.code === 'ENOENT') fail(`Graph is stale: ${path} no longer exists; run build`); throw error; }
    if (node.source?.line !== undefined && (!Number.isInteger(node.source.line) || node.source.line < 1 || node.source.line >= 10000000)) fail(`Invalid source line: ${node.id}`);
    ids.add(node.id);
  }
  for (const edge of graph.edges) if (!ids.has(edge.source) || !ids.has(edge.target) || typeof edge.type !== 'string' || !edge.type) fail('Dangling or invalid relation');
  return true;
}
export function freshness(inputRoot, graph) {
  try {
    const now = collectSources(inputRoot);
    if (!/^[a-f0-9]{40,64}$/.test(graph.sourceSha ?? '') || typeof graph.sourceFingerprint !== 'string') return 'unverified';
    return now.sourceSha === graph.sourceSha && now.sourceFingerprint === graph.sourceFingerprint ? 'current' : 'stale';
  } catch { return 'unverified'; }
}

/** Where the graph lives. Installed mode keeps it in the repo, in a git-ignored
 * folder. Zero-config mode never writes inside the repository: it uses a cache
 * directory keyed by the checkout's real path. `out` overrides both. */
export function outputFor(inputRoot, { out } = {}) {
  const root = realpathSync(inputRoot);
  if (out) return { root, file: resolve(out), inRepo: inside(root, resolve(out)) };
  const { graphPath } = configFor(root);
  if (graphPath) return { root, file: resolve(root, graphPath), inRepo: true, relative: graphPath };
  const cache = process.env.KNOWLEDGE_MAP_CACHE || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'knowledge-map');
  const file = join(resolve(cache), hash(root).slice(0, 16), 'graph.json');
  if (inside(root, file)) fail('Cache directory must be outside the repository in zero-config mode');
  return { root, file, inRepo: false };
}
// In-repo: create each segment and refuse symlinks or escapes.
function checkedRepoDir(root, relativeDir, label) {
  let current = root;
  for (const part of relativeDir.split('/')) {
    current = resolve(current, part);
    try { mkdirSync(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (lstatSync(current).isSymbolicLink() || !lstatSync(current).isDirectory() || !inside(root, realpathSync(current))) fail(`Unsafe ${label} directory`);
  }
  return current;
}
function checkedOutputDir(output) {
  if (output.relative) return checkedRepoDir(output.root, dirname(output.relative), 'graph output');
  const directory = dirname(output.file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory()) fail('Unsafe graph output directory');
  return directory;
}
export function readGraph(root, options = {}) {
  const output = outputFor(root, options);
  if (!exists(output.file)) fail(`No graph at ${output.file}; run build first`);
  if (lstatSync(output.file).isSymbolicLink() || !lstatSync(output.file).isFile()) fail('Unsafe graph file');
  if (lstatSync(output.file).size > MAX_GRAPH_BYTES) fail('Graph exceeds 8 MiB');
  const graph = JSON.parse(readFileSync(output.file, 'utf8')); validateStructure(root, graph); return graph;
}
export function validateGraph(root, graph = readGraph(root), options = {}) {
  validateStructure(root, graph);
  const state = freshness(root, graph);
  if (state !== 'current') fail(`Graph is ${state}; run knowledge-map build before using it`);
  return { valid: true, freshness: state, nodes: graph.nodes.length, edges: graph.edges.length, sourceSha: graph.sourceSha, ...(options.output ? { output: options.output } : {}) };
}
export function writeGraph(inputRoot, graph, options = {}) {
  const output = outputFor(inputRoot, options); validateStructure(output.root, graph);
  const directory = checkedOutputDir(output);
  const content = JSON.stringify(graph, null, 2) + '\n';
  if (Buffer.byteLength(content) > MAX_GRAPH_BYTES) fail('Serialized graph exceeds 8 MiB');
  try { if (lstatSync(output.file).isSymbolicLink()) fail('Unsafe graph output symlink'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temp = resolve(directory, `.graph-${randomUUID()}.tmp`);
  try { writeFileSync(temp, content, { flag: 'wx', mode: 0o600 }); renameSync(temp, output.file); }
  finally { try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  return output.file;
}
// Extensions whose relations an adapter reads; other selected files are nodes only.
const READS = { typescript: /\.(?:[cm]?[jt]sx?)$/, rust: /\.rs$/, documentation: /\.md$/, python: /\.py$/ };
const countBy = (items, key) => Object.fromEntries(Object.entries(items.reduce((acc, item) => { const k = key(item); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {})).sort((a, b) => b[1] - a[1] || compare(a[0], b[0])));
/** Read-only quality report: builds in memory (nothing is written anywhere) and
 * says how much of the repository the map actually understands. */
export function benchmark(inputRoot, { runs = 3 } = {}) {
  const times = [];
  let graph;
  const root = realpathSync(inputRoot), config = configFor(root);
  const tracked = git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean);
  try {
    for (let i = 0; i < runs; i++) { const start = performance.now(); graph = buildGraph(inputRoot); times.push(performance.now() - start); }
  } catch (error) {
    // The report matters most when the build fails (e.g. a repo above the v1 limits).
    return { mode: config.mode, error: error.message, files: { tracked: tracked.length }, hints: [/limits/.test(error.message) ? 'Repository exceeds the v1 graph limits; use installed mode (init) and narrow include/exclude' : 'Build failed; see error'] };
  }
  times.sort((a, b) => a - b);
  const adapters = graph.coverage.adapters;
  const excludes = config.exclude.map(glob), selected = new Set(graph.sourceFiles.map(f => f.path));
  const ext = path => extname(path) || '(none)';
  const reads = path => adapters.some(a => READS[a]?.test(path));
  // Module-level relations an adapter tried to resolve (TS imports, Rust mod/use).
  const imports = graph.edges.filter(e => ['imports', 'rust_mod', 'rust_use'].includes(e.type)).length;
  const unresolved = graph.diagnostics.filter(d => ['unresolved-relative-import', 'unresolved-alias-import', 'unresolved-absolute-import', 'ambiguous-import', 'rust_unresolved_module', 'rust_unresolved_use'].includes(d.code ?? d.type)).length;
  const connected = new Set(graph.edges.flatMap(e => [e.source, e.target]));
  // Empty __init__.py files only mark packages; they are not isolated code.
  const EMPTY = hash(''), emptyInits = new Set(graph.sourceFiles.filter(f => f.sha256 === EMPTY && f.path.endsWith('__init__.py')).map(f => f.path));
  const codeNodes = graph.nodes.filter(n => n.path && reads(n.path) && !n.path.endsWith('.md') && !emptyInits.has(n.path));
  const pct = (a, b) => b ? Math.round(1000 * a / b) / 10 : null;
  // Non-relative TS/JS imports nothing resolved: declared dependencies, Node
  // builtins, root-absolute URLs (/assets/x.svg, served from public/) and
  // scheme specifiers (node:, virtual:, https:) are expected; the rest are unknown aliases or workspace packages.
  let unresolvedBare = {}, workspacePackages = [];
  const snapshot = adapters.includes('typescript') || adapters.includes('python') ? collectSources(root) : null;
  if (adapters.includes('typescript')) {
    const declared = new Set();
    for (const [path, text] of snapshot.files) {
      if (!/(^|\/)package\.json$/.test(path)) continue;
      try {
        const pkg = JSON.parse(text);
        if (typeof pkg.name === 'string') workspacePackages.push(pkg.name);
        for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const name of Object.keys(pkg[field] ?? {})) declared.add(name);
      } catch {}
    }
    const packageOf = spec => spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    const unknown = ADAPTERS_IMPL.typescript({ files: snapshot.files, tauri: false, reportBare: true }).bareSpecifiers
      // Installed but undeclared (transitive) packages are packages, not aliases.
      .filter(spec => !existsSync(join(root, 'node_modules', packageOf(spec), 'package.json')))
      .filter(spec => !/^(?:\/|[a-z][\w+.-]*:)/i.test(spec) && !builtinModules.includes(packageOf(spec)) && !(declared.has(packageOf(spec)) && !workspacePackages.includes(packageOf(spec))));
    unresolvedBare = countBy(unknown, spec => /^[@~#]\//.test(spec) ? spec.slice(0, 2) + '*' : packageOf(spec));
    workspacePackages = workspacePackages.filter(name => unresolvedBare[name]);
  }
  // Python: an absolute import that resolves nowhere although a module or
  // package of that name is tracked usually means a missing source root.
  if (adapters.includes('python')) {
    const suspects = ADAPTERS_IMPL.python({ files: snapshot.files, reportBare: true }).bareSpecifiers;
    unresolvedBare = { ...unresolvedBare, ...countBy(suspects, spec => `py:${spec.split('.')[0]}`) };
  }
  // Templates such as .env.example are skipped too, but are not worth a warning.
  const secretFiles = tracked.filter(p => secretLike(p) && !/[._-](example|sample|template|dist)$/i.test(p));
  const report = {
    mode: config.mode, adapters,
    buildMs: { median: Math.round(times[Math.floor(times.length / 2)]), runs },
    files: { tracked: tracked.length, selected: selected.size, relationsRead: [...selected].filter(reads).length },
    graph: { nodes: graph.nodes.length, edges: graph.edges.length, edgesByType: countBy(graph.edges, e => e.type), edgesByProvenance: countBy(graph.edges, e => e.provenance) },
    imports: { resolved: imports, unresolved, resolvedPct: pct(imports, imports + unresolved) },
    isolatedCodeFiles: { count: codeNodes.filter(n => !connected.has(n.id)).length, pct: pct(codeNodes.filter(n => !connected.has(n.id)).length, codeNodes.length) },
    diagnostics: countBy(graph.diagnostics, d => d.code ?? d.type),
    // Bare imports that are neither declared dependencies nor builtins.
    unresolvedBareImports: unresolvedBare,
    // Not selected by extension (and not excluded): invisible to the map.
    notMapped: countBy(tracked.filter(p => !selected.has(p) && !excludes.some(re => re.test(p)) && !config.extensions.includes(extname(p)) && p !== '.gitignore'), ext),
    // Selected as nodes, but no adapter reads their relations.
    nodesOnly: countBy([...selected].filter(p => !reads(p)), ext),
    // Tracked files that look like credentials: never read, listed so you can remove them from git.
    privacy: { secretLikeSkipped: secretFiles.length, paths: secretFiles.slice(0, 20) },
    limits: { nodesPct: pct(graph.nodes.length, config.limits.maxNodes), edgesPct: pct(graph.edges.length, config.limits.maxEdges), graphBytesPct: pct(Buffer.byteLength(JSON.stringify(graph, null, 2)), MAX_GRAPH_BYTES) },
  };
  const hints = [];
  if (report.imports.resolvedPct !== null && report.imports.resolvedPct < 95) hints.push(`${unresolved} internal imports are unresolved; see diagnostics (generated or untracked files, workspace packages, cfg/macros)`);
  const bareCount = Object.values(unresolvedBare).reduce((a, b) => a + b, 0);
  if (bareCount) hints.push(`${bareCount} non-relative imports resolve to no file and no declared dependency (${Object.keys(unresolvedBare).slice(0, 5).join(', ')}): likely tsconfig aliases, workspace packages or Python source roots the map does not follow`);
  // Assets have no relations to read; only source-like files deserve a hint.
  const ASSET = /^\.(?:png|jpe?g|gif|webp|avif|ico|svg|bmp|tiff?|ttf|otf|woff2?|eot|mp[34]|wav|ogg|webm|mov|pdf|zip|gz|tgz|jar|wasm|lockb|txt|csv)$/i;
  const unmapped = Object.entries(report.notMapped).filter(([e, n]) => n >= 5 && e !== '(none)' && !ASSET.test(e));
  if (unmapped.length) hints.push(`No adapter for ${unmapped.map(([e, n]) => `${e} (${n})`).join(', ')}: those files are invisible to the map`);
  if (Math.max(report.limits.nodesPct, report.limits.edgesPct, report.limits.graphBytesPct) > 80) hints.push('Graph is above 80% of a v1 limit; narrow include/exclude in installed mode');
  if (!adapters.length) hints.push('No supported language detected; the map would only list files');
  if (report.privacy.secretLikeSkipped) hints.push(`${report.privacy.secretLikeSkipped} tracked files look like credentials (${report.privacy.paths.slice(0, 3).join(', ')}); the map never reads them, but they are in git`);
  return { ...report, hints };
}

/** Opt-in to installed mode: writes only .knowledge-map/config.json and
 * .knowledge-map/.gitignore (which ignores cache/). The config freezes what
 * zero-config would use today (defaults + detected adapters, explicit so a
 * later version adding adapters does not change an installed repo silently). Inputs that zero-config merely
 * skips would abort an installed build, so they are excluded by literal path.
 * Never edits the root .gitignore, never overwrites and never builds the graph. */
export function initConfig(inputRoot) {
  const root = realpathSync(inputRoot);
  const layout = installedLayout(root);
  if (layout) fail(`${layout.configPath} already exists; edit it or remove it to re-run init`);
  if (exists(join(root, LOCAL_GITIGNORE))) fail(`${LOCAL_GITIGNORE} already exists; remove it to re-run init`);
  const snapshot = collectSources(root), skippedPaths = snapshot.skipped.map(s => s.path);
  const literal = skippedPaths.filter(p => /[*?\\]|\.\./.test(p));
  if (literal.length) fail(`Cannot exclude these skipped inputs by literal pattern; add an exclude by hand: ${literal.join(', ')}`);
  const config = { ...DEFAULT_CONFIG, exclude: [...DEFAULT_CONFIG.exclude, ...skippedPaths], adapters: snapshot.config.resolvedAdapters };
  const dirExisted = exists(join(root, dirname(CONFIG_PATH)));
  const directory = checkedRepoDir(root, dirname(CONFIG_PATH), 'config');
  const written = [];
  try {
    // 'wx' fails instead of overwriting if a file appeared meanwhile.
    for (const [file, content] of [[LOCAL_GITIGNORE, '/cache/\n'], [CONFIG_PATH, JSON.stringify(config, null, 2) + '\n']]) {
      writeFileSync(join(directory, basename(file)), content, { flag: 'wx', mode: 0o644 }); written.push(file);
    }
    collectSources(root);
  } catch (error) {
    for (const file of written) try { unlinkSync(join(root, file)); } catch {}
    if (!dirExisted) try { rmdirSync(directory); } catch {}
    throw error;
  }
  let graphIgnored;
  try { git(root, 'check-ignore', '-q', GRAPH_PATH); graphIgnored = true; } catch (error) { if (error.status !== 1) throw error; graphIgnored = false; }
  return {
    initialized: true, mode: 'installed', created: written, adapters: config.adapters, excludedSkipped: skippedPaths, graphOutput: GRAPH_PATH, graphIgnored,
    next: 'Commit .knowledge-map/config.json and .knowledge-map/.gitignore, then run knowledge-map build',
    benchmark: (() => { try { return benchmark(root, { runs: 1 }); } catch (error) { return { error: error.message }; } })(),
  };
}
const MAX_ALL = 5000;
/** `depth`/`limit` accept Infinity ("all"); the limit is then capped at the v1
 * node limit. Counts (`reached`, `byDistance`) always cover the whole traversal,
 * so a truncated answer says how much it left out. */
function matchNodes(graph, needle) {
  const value = needle.trim().toLowerCase();
  const fields = node => [node.id, node.label, node.path ?? '', node.source?.path ?? ''].map(s => s.toLowerCase());
  // A file path must not be displaced by every command sharing that source.
  const rank = node => { const index = fields(node).findIndex(s => s === value); return index < 0 ? 4 : Math.min(index, 2); };
  const best = value ? Math.min(4, ...graph.nodes.map(rank)) : 4;
  return best < 4 ? graph.nodes.filter(node => rank(node) === best) : graph.nodes.filter(node => !value || fields(node).some(s => s.includes(value)));
}
export function selectGraph(graph, needle, { impact = false, depth = 3, limit = 40, code = false, seeds = null } = {}) {
  const okDepth = depth === Infinity || (Number.isInteger(depth) && depth >= 0 && depth <= 3);
  const okLimit = limit === Infinity || (Number.isInteger(limit) && limit >= 1 && limit <= 80);
  if (typeof needle !== 'string' || needle.length > 200 || !okLimit || !okDepth) fail('Query limit is 1–80 or all; depth is 0–3 or all; text max 200 chars');
  const cap = limit === Infinity ? MAX_ALL : limit;
  const matches = seeds ? graph.nodes.filter(node => seeds.has(node.id)) : matchNodes(graph, needle);
  const reverse = new Map();
  // `code`: follow only code relations; Markdown links (`documents`) would pull
  // every doc that mentions a file into a "what breaks" answer.
  if (impact) for (const edge of graph.edges) { if (code && edge.type === 'documents') continue; const list = reverse.get(edge.target) ?? []; list.push(edge.source); reverse.set(edge.target, list); }
  // Breadth-first over the whole reachable set; selection keeps the first `cap`.
  const distance = new Map(), order = [];
  for (const node of matches) if (!distance.has(node.id)) { distance.set(node.id, 0); order.push(node.id); }
  for (let i = 0; i < order.length; i++) {
    const id = order[i], d = distance.get(id);
    if (impact && d < depth) for (const consumer of reverse.get(id) ?? []) if (!distance.has(consumer)) { distance.set(consumer, d + 1); order.push(consumer); }
  }
  const selected = new Set(order.slice(0, cap));
  const byDistance = {};
  for (const id of order) byDistance[distance.get(id)] = (byDistance[distance.get(id)] ?? 0) + 1;
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const allEdges = graph.edges.filter(e => selected.has(e.source) && selected.has(e.target));
  return {
    nodes: [...selected].map(id => byId.get(id)), distances: Object.fromEntries([...selected].map(id => [id, distance.get(id)])), edges: allEdges.slice(0, 300),
    reached: order.length, byDistance, totalNodes: graph.nodes.length, totalEdges: graph.edges.length, matches: matches.length,
    truncated: order.length > cap || allEdges.length > 300, sourceSha: graph.sourceSha, generatedAt: graph.generatedAt,
  };
}

/** Shortest chain of relations from `from` to `to` (consumer → dependency).
 * When `from` does not depend on `to`, the reverse direction is tried. */
export function findPath(graph, from, to, { code = false } = {}) {
  for (const needle of [from, to]) if (typeof needle !== 'string' || !needle.trim() || needle.length > 200) fail('path needs two node IDs, names or paths (max 200 chars)');
  const a = matchNodes(graph, from), b = matchNodes(graph, to);
  const label = nodes => nodes.length === 1 ? (nodes[0].path && nodes[0].id === `file:${nodes[0].path}` ? nodes[0].path : nodes[0].id) : nodes.length;
  const base = { from: label(a), to: label(b), sourceSha: graph.sourceSha };
  if (!a.length || !b.length) return { ...base, found: false, reason: `No node matches ${!a.length ? JSON.stringify(from) : JSON.stringify(to)}` };
  const out = new Map();
  for (const edge of graph.edges) { if (code && edge.type === 'documents') continue; (out.get(edge.source) ?? out.set(edge.source, []).get(edge.source)).push(edge); }
  const search = (starts, goals) => {
    const goal = new Set(goals.map(n => n.id)), via = new Map(), queue = [];
    for (const n of starts) if (!via.has(n.id)) { via.set(n.id, null); queue.push(n.id); }
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      if (goal.has(id) && via.get(id)) {
        const chain = [];
        for (let e = via.get(id); e; e = via.get(e.source)) chain.unshift(e);
        return chain;
      }
      for (const edge of out.get(id) ?? []) if (!via.has(edge.target)) { via.set(edge.target, edge); queue.push(edge.target); }
    }
    return null;
  };
  const show = id => id.startsWith('file:') ? id.slice(5) : id;
  const forward = search(a, b), chain = forward ?? search(b, a);
  if (chain) return { ...base, found: true, direction: forward ? 'from-depends-on-to' : 'to-depends-on-from', hops: chain.length, chain: chain.map(e => ({ from: show(e.source), to: show(e.target), type: e.type, line: e.line })) };
  return { ...base, found: false, reason: 'Neither depends on the other through the mapped relations' };
}

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|rs)$/;
export const isTestFile = path => TEST_FILE.test(path);

/** Files changed against HEAD (or the merge base with `base`), plus untracked ones. */
export function changedFiles(inputRoot, base) {
  const root = realpathSync(inputRoot);
  let ref = 'HEAD';
  if (base !== undefined) {
    if (typeof base !== 'string' || !/^[\w./@^~{}-]+$/.test(base) || base.startsWith('-')) fail(`Invalid git ref: ${base}`);
    try { ref = git(root, 'merge-base', base, 'HEAD').trim(); } catch { fail(`Unknown ref or no common history with HEAD: ${base}`); }
  }
  const diff = git(root, 'diff', '--name-only', '-z', '--no-renames', ref, '--').split('\0');
  const untracked = git(root, 'ls-files', '-z', '--others', '--exclude-standard').split('\0');
  const files = [...new Set([...diff, ...untracked].filter(Boolean))].sort(compare);
  return { base: ref, files, deleted: files.filter(f => !exists(join(root, f))) };
}
