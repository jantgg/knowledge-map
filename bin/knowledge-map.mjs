#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { buildGraph, writeGraph, readGraph, validateGraph, freshness, selectGraph, findRoot, configFor, outputFor, collectSources, initConfig, benchmark, findPath, changedFiles, isTestFile, DEFAULT_CONFIG } from '../src/core.mjs';

const USAGE = 'Usage: knowledge-map build|validate|where|detect|bench|init|query <text>|impact <path or command>|impact --changed [--base <ref>]|path <from> <to> [--limit 1..80|all] [--depth 0..3|all] [--paths] [--code] [--root <checkout>] [--out <graph.json>]';
// Files print as their path; commands and other nodes as their ID.
const label = node => node.path && node.id === `file:${node.path}` ? node.path : node.id;
const count = (arg, value) => value === 'all' ? Infinity : Number(value);

export function run(args = process.argv.slice(2)) {
  const command = args.shift();
  let root, out, base, limit = 40, depth = 3, paths = false, code = false, changed = false;
  const words = [], given = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--paths') { paths = true; given.add(arg); continue; }
    if (arg === '--code') { code = true; given.add(arg); continue; }
    if (arg === '--changed') { changed = true; given.add(arg); continue; }
    if (['--root', '--limit', '--depth', '--out', '--base'].includes(arg)) {
      given.add(arg);
      const value = args[++i]; if (value === undefined) throw Error(`Missing value for ${arg}`);
      if (arg === '--root') root = resolve(value);
      if (arg === '--out') out = resolve(value);
      if (arg === '--base') base = value;
      if (arg === '--limit') limit = count(arg, value);
      if (arg === '--depth') depth = count(arg, value);
    } else if (arg.startsWith('--')) throw Error(`Unknown option ${arg}`);
    else words.push(arg);
  }
  root ??= findRoot();
  const options = { out };
  if (command === 'build' && !words.length) {
    const graph = buildGraph(root), file = writeGraph(root, graph, options);
    return { built: true, mode: configFor(realpathSync(root)).mode, output: file, ...validateGraph(root, graph), adapters: graph.coverage.adapters, diagnostics: graph.coverage.diagnostics };
  }
  if (command === 'validate' && !words.length) return validateGraph(root, readGraph(root, options), { output: outputFor(root, options).file });
  if (command === 'where' && !words.length) { const o = outputFor(root, options); return { mode: configFor(o.root).mode, output: o.file, inRepo: o.inRepo }; }
  // Read-only: shows the config zero-config mode would use. Writes nothing.
  if (command === 'detect' && !words.length) { const s = collectSources(root); return { mode: s.config.mode, config: { ...(s.config.mode === 'installed' ? {} : DEFAULT_CONFIG), adapters: s.config.resolvedAdapters }, files: s.files.size, skipped: s.skipped.length }; }
  // Read-only: builds in memory and reports what the map understands.
  if (command === 'bench' && !words.length && [...given].every(o => o === '--root')) return benchmark(root);
  // The only command that writes inside the repo: creates the installed-mode config.
  if (command === 'init' && !words.length && [...given].every(o => o === '--root')) return initConfig(root);
  if (command === 'path' && words.length === 2 && [...given].every(o => ['--root', '--out', '--code'].includes(o))) {
    const graph = readGraph(root, options);
    return { ...findPath(graph, words[0], words[1], { code }), freshness: freshness(root, graph) };
  }
  // impact --changed: what depends on the files changed in the working tree
  // (or since the merge base with --base), split into code and tests.
  if (command === 'impact' && changed && !words.length && !given.has('--limit')) {
    // Built in memory: a renamed or deleted file would make a cached graph stale. Writes nothing.
    // Deleted files stay as empty placeholders, so whatever still imports them is reached.
    const diff = changedFiles(root, base), graph = buildGraph(root, { absent: diff.deleted });
    const ids = new Set(graph.nodes.map(n => n.id)), seeds = new Set(diff.files.map(f => `file:${f}`).filter(id => ids.has(id)));
    const result = seeds.size ? selectGraph(graph, '', { impact: true, depth: given.has('--depth') ? depth : Infinity, limit: Infinity, code, seeds }) : { nodes: [], distances: {}, reached: 0, byDistance: {} };
    const affected = [...new Set(result.nodes.filter(n => result.distances[n.id] > 0).map(label))];
    return {
      base: diff.base, changed: diff.files.filter(f => seeds.has(`file:${f}`)), deleted: diff.deleted, notInGraph: diff.files.filter(f => !seeds.has(`file:${f}`)),
      reached: result.reached, byDistance: result.byDistance,
      affected: affected.filter(p => !isTestFile(p)), tests: [...new Set([...diff.files.filter(f => seeds.has(`file:${f}`) && !diff.deleted.includes(f)), ...affected].filter(isTestFile))].sort(),
      freshness: 'current',
    };
  }
  if ((command === 'query' || command === 'impact') && !changed && !given.has('--base')) {
    const graph = readGraph(root, options);
    const result = selectGraph(graph, words.join(' '), { impact: command === 'impact', limit, depth, code });
    // --paths: just the answer (paths grouped by hop), far fewer tokens than nodes + edges.
    if (paths) {
      const byHop = {};
      for (const node of result.nodes) (byHop[result.distances[node.id]] ??= []).push(label(node));
      return { reached: result.reached, truncated: result.truncated, byDistance: result.byDistance, paths: byHop, freshness: freshness(root, graph) };
    }
    return { ...result, freshness: freshness(root, graph), coverage: graph.coverage };
  }
  throw Error(USAGE);
}
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  try { console.log(JSON.stringify(run(), null, 2)); } catch (error) { console.error(`knowledge-map: ${error.message}`); process.exitCode = 1; }
}
