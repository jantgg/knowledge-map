import test from 'node:test';
import assert from 'node:assert/strict';
import { collectTypeScript } from '../src/adapters/typescript.mjs';

const collect = entries => collectTypeScript({ files: new Map(entries) });
const targets = result => result.edges.map(edge => edge.target);

test('resolves multiline static/type imports, reexports, assets and lazy imports with source lines', () => {
  const result = collect([
    ['src/page.tsx', [
      'import type {',
      '  State,',
      '} from "./model";',
      'import "./page.css";',
      'export { thing } from "./features";',
      'export type * from "./types.js";',
      'const view = lazy(() => import(',
      '  "./View"',
      '));',
      'import data from "./data.json";',
      'import React from "react";',
    ].join('\n')],
    ['src/model.ts', 'export type State = string;'],
    ['src/page.css', ''], ['src/features/index.ts', ''],
    ['src/types.ts', ''], ['src/View.tsx', ''], ['src/data.json', '{}'],
  ]);
  assert.deepEqual(result.nodes, []);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.edges.map(({ target, line, path, type, provenance }) => ({ target, line, path, type, provenance })), [
    ['src/model.ts', 1], ['src/page.css', 4], ['src/features/index.ts', 5],
    ['src/types.ts', 6], ['src/View.tsx', 7], ['src/data.json', 10],
  ].map(([file, line]) => ({ target: `file:${file}`, line, path: 'src/page.tsx', type: 'imports', provenance: 'typescript-static' })));
});

test('resolves parent paths, explicit extensions, emitted module extensions and asset queries', () => {
  const result = collect([
    ['src/views/main.mts', 'import "../model.ts"; import "../esm.mjs"; import "../cjs.cjs"; import "../style.css?inline"; import "../jsx.jsx";'],
    ['src/model.ts', ''], ['src/esm.mts', ''], ['src/cjs.cts', ''], ['src/style.css', ''], ['src/jsx.tsx', ''],
  ]);
  assert.deepEqual(targets(result), ['file:src/model.ts', 'file:src/esm.mts', 'file:src/cjs.cts', 'file:src/style.css', 'file:src/jsx.tsx']);
  assert.deepEqual(result.diagnostics, []);
});

test('literal invoke calls emit references to registered commands without creating nodes', () => {
  const result = collect([['src/tauri.ts', [
    'export function load() {',
    '  return invoke<Promise<{ nested: Array<string> }>>(',
    '    "load_project",',
    '    { id: 1 },',
    '  );',
    '}',
    "invoke('save_project');",
    'invoke(command); invoke("computed" + suffix); object.invoke("method");',
    'function invoke<T>(command: string) {}',
  ].join('\n')]]);
  assert.deepEqual(result.nodes, []);
  assert.deepEqual(result.edges, [
    { source: 'file:src/tauri.ts', target: 'command:load_project', type: 'invokes', provenance: 'typescript-static', path: 'src/tauri.ts', line: 2 },
    { source: 'file:src/tauri.ts', target: 'command:save_project', type: 'invokes', provenance: 'typescript-static', path: 'src/tauri.ts', line: 7 },
  ]);
});

test('comments, quoted source, escaped strings, templates and regex fixture text cannot create edges', () => {
  const source = [
    '// import "./missing"; invoke("comment");',
    '/* export * from "./missing";',
    'invoke("block"); */',
    'const quoted = \'invoke("string"); import "./missing"\';',
    'const escaped = "escaped \\\"; invoke(\\\"escaped\\\")";',
    'const fixture = `import "./missing"; invoke("template"); ${invoke("interpolation")}`;',
    'const nested = `fixture ${`invoke("nested")`} tail`;',
    'const regex = /invoke("regex")/g;',
    'const regex2 = /import "[./]missing"/;',
    'invoke("real");',
  ].join('\n');
  const result = collect([['src/tauri.ts', source]]);
  assert.deepEqual(targets(result), ['command:real']);
  assert.equal(result.edges[0].line, 10);
  assert.deepEqual(result.diagnostics, []);
});

test('unresolved relative modules and escapes are diagnosed without dangling edges or external noise', () => {
  const result = collect([['src/main.ts', 'import "./missing";\nexport * from "../../outside";\nimport "@tauri-apps/api/core";\nimport("./" + name);']]);
  assert.deepEqual(result.edges, []);
  assert.deepEqual(result.diagnostics.map(({ code, path, line, specifier }) => ({ code, path, line, specifier })), [
    { code: 'unresolved-relative-import', path: 'src/main.ts', line: 1, specifier: './missing' },
    { code: 'unresolved-relative-import', path: 'src/main.ts', line: 2, specifier: '../../outside' },
  ]);
});

test('ignores non-code files and properties named import/export/from/invoke', () => {
  const result = collect([
    ['src/data.json', '{ "fixture": "invoke(\\"fake\\")" }'],
    ['src/style.css', '/* import "./missing" */'],
    ['src/main.ts', 'object.import("./missing"); object?.invoke("fake"); export function from() { return "./missing"; } import.meta.env;'],
  ]);
  assert.deepEqual(result, { nodes: [], edges: [], diagnostics: [] });
});

test('is deterministic for different Map insertion order, does not mutate inputs, preserves separate evidence lines', () => {
  const entries = [['src/b.ts', 'import "./a";\nimport "./a";'], ['src/a.ts', 'invoke("a");']];
  const files = new Map(entries);
  const before = [...files];
  const result = collectTypeScript({ files });
  assert.deepEqual(result, collect(entries.toReversed()));
  assert.deepEqual([...files], before);
  assert.deepEqual(result.edges.map(edge => edge.line), [1, 1, 2]);
});

test('prefers TS source for emitted .js paths and resolves real JS/index modules', () => {
  const result = collect([
    ['src/main.ts', 'import "./dual.js"; import "./only.js"; import "./directory";'],
    ['src/dual.ts', ''], ['src/dual.js', ''], ['src/only.js', ''], ['src/directory/index.mjs', ''],
  ]);
  assert.deepEqual(targets(result), ['file:src/dual.ts', 'file:src/only.js', 'file:src/directory/index.mjs']);
});


test('dotted extensionless module basenames still resolve as TypeScript sources', () => {
  const result = collect([
    ['src/main.ts', 'import "./conversation-scroll.test-utils"; import "./feature.v2";'],
    ['src/conversation-scroll.test-utils.ts', ''], ['src/feature.v2/index.ts', ''],
  ]);
  assert.deepEqual(targets(result), ['file:src/conversation-scroll.test-utils.ts', 'file:src/feature.v2/index.ts']);
  assert.deepEqual(result.diagnostics, []);
});

test('resolves tsconfig paths per nearest config, following local extends, with JSONC', () => {
  const result = collect([
    ['tsconfig.base.json', '{\n  // shared\n  "compilerOptions": { "paths": { "@shared/*": ["packages/shared/src/*"], }, },\n}'],
    ['apps/web/tsconfig.json', '{ "extends": "../../tsconfig.base.json", "compilerOptions": { "paths": { "@/*": ["./*"], "@/ui/*": ["./components/ui/*"] } } }'],
    ['apps/web/page.tsx', 'import { a } from "@/lib/a";\nimport { b } from "@/ui/button";\nimport x from "@/missing";\nimport React from "react";\n'],
    ['apps/web/lib/a.ts', 'export const a = 1;'],
    ['apps/web/components/ui/button.tsx', 'export const b = 1;'],
    ['apps/api/tsconfig.json', '{ "extends": "../../tsconfig.base.json" }'],
    ['apps/api/server.ts', 'import { s } from "@shared/util";\nimport "@/lib/a";\n'],
    ['packages/shared/src/util.ts', 'export const s = 1;'],
  ]);
  const edges = result.edges.map(e => `${e.source} -> ${e.target} ${e.provenance}`).sort();
  assert.deepEqual(edges, [
    'file:apps/api/server.ts -> file:packages/shared/src/util.ts typescript-paths',
    'file:apps/web/page.tsx -> file:apps/web/components/ui/button.tsx typescript-paths',
    'file:apps/web/page.tsx -> file:apps/web/lib/a.ts typescript-paths',
  ]);
  assert.deepEqual(result.diagnostics.map(d => `${d.code} ${d.path} ${d.specifier}`), ['unresolved-alias-import apps/web/page.tsx @/missing']);
});

test('a child baseUrl rebases inherited paths (as tsc does); baseUrl bare imports and "*" fall back to packages', () => {
  const result = collect([
    ['tsconfig.base.json', '{ "compilerOptions": { "paths": { "@shared/*": ["packages/shared/src/*"] } } }'],
    ['apps/api/tsconfig.json', '{ "extends": "../../tsconfig.base.json", "compilerOptions": { "baseUrl": "src" } }'],
    ['apps/api/src/server.ts', 'import { s } from "@shared/util";\nimport { db } from "lib/db";\nimport express from "express";\n'],
    ['apps/api/src/lib/db.ts', 'export const db = 1;'],
    ['packages/shared/src/util.ts', 'export const s = 1;'],
    ['web/jsconfig.json', '{ "compilerOptions": { "paths": { "*": ["./vendor/*"] } } }'],
    ['web/app.js', 'import lodash from "lodash";\n'],
    ['broken/tsconfig.json', '{ nope'],
  ]);
  assert.deepEqual(targets(result).sort(), ['file:apps/api/src/lib/db.ts']);
  assert.deepEqual(result.diagnostics.map(d => `${d.code} ${d.specifier ?? d.path}`).sort(), ['unreadable-tsconfig broken/tsconfig.json', 'unresolved-alias-import @shared/util']);
});

test('Vite-style tsconfig.app.json paths are used when tsconfig.json declares none', () => {
  const result = collect([
    ['tsconfig.json', '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }'],
    ['tsconfig.app.json', '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }'],
    ['tsconfig.node.json', '{ "compilerOptions": { "paths": { "@/*": ["./nope/*"] } } }'],
    ['src/main.tsx', 'import { App } from "@/App";\n'],
    ['src/App.tsx', 'export const App = 1;'],
  ]);
  assert.deepEqual(targets(result), ['file:src/App.tsx']);
});
