import assert from 'node:assert/strict';
import test from 'node:test';
import { collectRust } from '../src/adapters/rust.mjs';

const collect = entries => collectRust({ files: new Map(Object.entries(entries)) });
const relations = graph => graph.edges.map(({ source, target, type }) => [source, target, type]);

test('resolves explicit, nested and literal-path modules with consumer → dependency direction', () => {
  const graph = collect({
    'src/lib.rs': 'mod ordinary;\n#[path = "other.rs"] pub(crate) mod renamed;\nmod nested { pub mod child; }',
    'src/ordinary.rs': 'mod leaf;',
    'src/ordinary/leaf.rs': '',
    'src/other.rs': '',
    'src/nested/child.rs': '',
  });
  assert.deepEqual(relations(graph), [
    ['file:src/lib.rs', 'file:src/nested/child.rs', 'rust_mod'],
    ['file:src/lib.rs', 'file:src/ordinary.rs', 'rust_mod'],
    ['file:src/lib.rs', 'file:src/other.rs', 'rust_mod'],
    ['file:src/ordinary.rs', 'file:src/ordinary/leaf.rs', 'rust_mod'],
  ]);
  assert.equal(graph.edges.find(edge => edge.target === 'file:src/other.rs').line, 2);
  assert.deepEqual(graph.diagnostics, []);
});

test('multiline grouped crate/self/super imports, glob, aliases and module reexports', () => {
  const graph = collect({
    'src/lib.rs': 'mod a; mod b; mod c;\npub use crate::{\n a::{self, Thing as Alias},\n b::{self as bee, Nested},\n};',
    'src/a.rs': 'pub struct Thing;\npub use super::{b::Nested, c::*};\nuse self::Thing;',
    'src/b/mod.rs': 'pub struct Nested;\nuse crate::a::Thing;\nmod child;',
    'src/b/child.rs': 'use super::Nested;\nuse super::super::c::*;',
    'src/c.rs': 'use std::{fs, path::Path};\nuse serde::Serialize;\nuse unknown_external::Thing;',
  });
  assert.deepEqual(graph.diagnostics, []);
  const imports = graph.edges.filter(edge => edge.type === 'rust_use');
  assert.ok(imports.some(edge => edge.source === 'file:src/a.rs' && edge.target === 'file:src/b/mod.rs'));
  assert.ok(imports.some(edge => edge.source === 'file:src/b/child.rs' && edge.target === 'file:src/c.rs'));
  assert.ok(imports.some(edge => edge.source === 'file:src/b/child.rs' && edge.target === 'file:src/b/mod.rs'));
  assert.ok(imports.some(edge => edge.source === 'file:src/lib.rs' && edge.target === 'file:src/a.rs'));
  assert.equal(imports.filter(edge => edge.source === 'file:src/c.rs').length, 0);
});

test('commands require both the attribute and registration; qualified pub async fn is located precisely', () => {
  const graph = collect({
    'src/lib.rs': 'mod api;\n#[tauri::command]\nfn local() {}\n#[tauri::command]\nfn unregistered() {}\nfn plain() {}\npub fn run() {\n tauri::Builder::default().invoke_handler(tauri::generate_handler![\n local, api::load, plain,\n ]);\n}',
    'src/api.rs': '#[tauri::command(rename_all = "camelCase")]\npub(crate) async unsafe fn load() {}',
  });
  assert.deepEqual(graph.nodes.map(node => node.id), ['command:load', 'command:local']);
  const load = graph.nodes[0];
  assert.equal(load.path, 'src/api.rs');
  assert.equal(load.line, 2);
  assert.deepEqual(load.source, { path: 'src/api.rs', line: 2 });
  assert.deepEqual(load.registration, { path: 'src/lib.rs', line: 9 });
  assert.equal(load.provenance, 'rust:tauri-command');
  assert.ok(relations(graph).some(edge => JSON.stringify(edge) === JSON.stringify(['command:load', 'file:src/api.rs', 'implemented_by'])));
  assert.ok(graph.edges.some(edge => edge.source === 'file:src/lib.rs' && edge.target === 'command:load' && edge.line === 9));
  assert.deepEqual(graph.diagnostics.map(item => item.specifier), ['plain']);
});

test('colocated handlers retain registration evidence without becoming consumers of one another', () => {
  const graph = collect({
    'src/lib.rs': '#[tauri::command]\nfn cancel_execution() {}\n#[tauri::command]\nfn load_state() {}\nfn run() { tauri::generate_handler![\n cancel_execution,\n load_state,\n]; }',
  });
  assert.deepEqual(graph.nodes.map(({ id, registration }) => ({ id, registration })), [
    { id: 'command:cancel_execution', registration: { path: 'src/lib.rs', line: 6 } },
    { id: 'command:load_state', registration: { path: 'src/lib.rs', line: 7 } },
  ]);
  assert.deepEqual(relations(graph), [
    ['command:cancel_execution', 'file:src/lib.rs', 'implemented_by'],
    ['command:load_state', 'file:src/lib.rs', 'implemented_by'],
  ]);
  const consumers = new Set(['command:cancel_execution']);
  for (let depth = 0; depth < 2; depth++) {
    const incoming = graph.edges.filter(edge => consumers.has(edge.target)).map(edge => edge.source);
    for (const id of incoming) consumers.add(id);
  }
  assert.deepEqual([...consumers], ['command:cancel_execution']);
  assert.deepEqual(graph.diagnostics, []);
});

test('reexported handlers resolve without manufacturing call relationships', () => {
  const graph = collect({
    'src/lib.rs': 'mod api;\nuse crate::api::fetch;\nfn run() { generate_handler![fetch]; }',
    'src/api.rs': '#[tauri::command]\npub const fn fetch() {}',
  });
  assert.deepEqual(graph.nodes.map(node => node.id), ['command:fetch']);
  assert.deepEqual(graph.diagnostics, []);
  assert.ok(graph.edges.every(edge => ['rust_mod', 'rust_use', 'implemented_by', 'registers_command'].includes(edge.type)));
});

test('comments, chars, normal/byte/raw strings and arbitrary macro bodies are not declarations', () => {
  const graph = collect({
    'src/lib.rs': `// mod fake; #[tauri::command] fn bogus() {}
/* outer /* mod hidden; */ use crate::absent; */
const NORMAL: &str = "mod normal; \\\" #[tauri::command] fn false_one() {}";
const RAW: &str = r###"mod raw; use crate::missing; #[tauri::command] fn raw_fn() {}"###;
const BYTE: &[u8] = br#"mod bytes; generate_handler![bogus];"#;
const CHARACTER: char = '{';
macro_rules! define { () => { mod macro_mod; #[tauri::command] fn bogus() {} } }
some_macro! { mod macro_two; generate_handler![bogus]; }
#[tauri::command]
pub fn actual<'a>(x: &'a str) { let _ = "generate_handler![bogus]"; }
fn run() { fake! { generate_handler![bogus]; } generate_handler![actual]; }
`,
  });
  assert.deepEqual(graph.nodes.map(node => node.id), ['command:actual']);
  assert.deepEqual(graph.diagnostics, []);
});

test('unresolved internal module/imports are explicit; external crates are omitted', () => {
  const graph = collect({
    'src/lib.rs': 'mod missing;\nuse crate::missing::Type;\nuse super::invalid;\nuse external::Type;\n#[path = "outside.rs"] mod also_missing;',
  });
  assert.deepEqual(graph.edges, []);
  assert.deepEqual(graph.diagnostics.map(item => item.type).sort(), ['rust_unresolved_module', 'rust_unresolved_module', 'rust_unresolved_use', 'rust_unresolved_use']);
  assert.ok(graph.diagnostics.every(item => item.path === 'src/lib.rs' && item.line > 0));
});

test('ambiguous command names and module candidates are diagnosed instead of guessed', () => {
  const graph = collect({
    'src/lib.rs': 'mod a; mod b; mod ambiguous;\nfn run() { generate_handler![a::load, b::load]; }',
    'src/a.rs': '#[tauri::command] fn load() {}',
    'src/b.rs': '#[tauri::command] fn load() {}',
    'src/ambiguous.rs': '',
    'src/ambiguous/mod.rs': '',
  });
  assert.deepEqual(graph.nodes, []);
  assert.equal(graph.diagnostics.filter(item => item.type === 'rust_ambiguous_command').length, 2);
  assert.equal(graph.diagnostics.filter(item => item.type === 'rust_ambiguous_module').length, 1);
});

test('multiple crate roots remain separate and input order cannot affect the graph', () => {
  const entries = [
    ['a/src/lib.rs', 'mod api; fn run() { generate_handler![api::first]; }'],
    ['a/src/api.rs', '#[tauri::command] fn first() {}'],
    ['b/src/lib.rs', 'mod api; fn run() { generate_handler![api::second]; }'],
    ['b/src/api.rs', '#[tauri::command] fn second() {}'],
    ['readme.md', 'mod pretend;'],
  ];
  const files = new Map(entries);
  const graph = collectRust({ files });
  assert.deepEqual(graph, collectRust({ files: new Map(entries.toReversed()) }));
  assert.deepEqual([...files], entries);
  assert.deepEqual(graph.nodes.map(node => node.id), ['command:first', 'command:second']);
  assert.deepEqual(graph.diagnostics, []);
});

test('inner attributes and raw identifiers are supported without expanding handler macros', () => {
  const graph = collect({
    'src/lib.rs': '#![allow(dead_code)]\n#[tauri::command]\npub async fn r#type() {}\nfn run() { generate_handler![r#type, fake!(r#type)]; }',
  });
  assert.deepEqual(graph.nodes.map(node => node.id), ['command:type']);
  assert.equal(graph.diagnostics.length, 1);
  assert.equal(graph.diagnostics[0].type, 'rust_unsupported_handler');
});

test('cyclic module includes terminate and never invent dependencies outside supplied files', () => {
  const graph = collect({
    'src/lib.rs': '#[path = "lib.rs"] mod cycle;\n#[path = "/absolute.rs"] mod absolute;\n#[path = "../../outside.rs"] mod outside;',
  });
  assert.deepEqual(graph.edges, []);
  assert.equal(graph.diagnostics.filter(item => item.type === 'rust_module_cycle').length, 1);
  assert.equal(graph.diagnostics.filter(item => item.type === 'rust_unresolved_module').length, 2);
});

test('qualified command reexports, module aliases and glob imports resolve lexically', () => {
  const graph = collect({
    'src/lib.rs': 'mod api; mod implementation;\nuse crate::api as commands;\nuse crate::api::*;\nfn run() { generate_handler![commands::fetch, fetch]; }',
    'src/api.rs': 'pub use crate::implementation::fetch;',
    'src/implementation.rs': '#[tauri::command]\npub fn fetch() {}',
  });
  assert.deepEqual(graph.nodes.map(node => node.id), ['command:fetch']);
  assert.equal(graph.nodes[0].path, 'src/implementation.rs');
  assert.deepEqual(graph.diagnostics, []);
});

test('cfg-alternative command declarations are left unresolved without choosing a branch', () => {
  const graph = collect({
    'src/lib.rs': '#[cfg(one)] #[tauri::command] fn fetch() {}\n#[cfg(two)] #[tauri::command] fn fetch() {}\nfn run() { generate_handler![fetch]; }',
  });
  assert.deepEqual(graph.nodes, []);
  assert.equal(graph.diagnostics[0].type, 'rust_unresolved_command');
});

test('string literals containing individual delimiters cannot corrupt token groups', () => {
  const graph = collect({
    'src/lib.rs': 'const OPEN: &str = "{";\nconst CLOSE: &str = "]";\nconst STOP: &str = ";";\nmod api;\nfn run() { println!("}"); generate_handler![api::actual]; }',
    'src/api.rs': '#[tauri::command] fn actual() {}',
  });
  assert.deepEqual(graph.nodes.map(node => node.id), ['command:actual']);
  assert.deepEqual(graph.diagnostics, []);
});
