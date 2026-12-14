import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGraph, writeGraph, readGraph, validateGraph, validateStructure, selectGraph, freshness, collectSources, findPath, secretLike, isTestFile, GRAPH_PATH } from '../src/core.mjs';
const cli = fileURLToPath(new URL('../bin/knowledge-map.mjs',import.meta.url));
const fixtureGit=(root,args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args],{cwd:root,encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}});
const write=(root,path,value)=>{mkdirSync(dirname(join(root,path)),{recursive:true});writeFileSync(join(root,path),value)};
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'km-fixture-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  fixtureGit(root,['init','-q']);
  write(root,'.gitignore','.knowledge-map/cache/\n');
  write(root,'.knowledge-map/config.json',JSON.stringify({schemaVersion:1,root:'.',include:['src/**','src-tauri/src/**','.knowledge-map/**'],exclude:[],extensions:['.ts','.rs','.json'],adapters:['typescript','rust','tauri','documentation']}));
  write(root,'src/root.ts','import { nested } from "./nested";\nexport const call = () => invoke("read_state");\n');
  write(root,'src/nested.ts','export const nested = 1;\n');
  write(root,'src-tauri/src/lib.rs','mod domain;\n#[tauri::command]\nfn read_state() {}\n#[tauri::command]\nfn unrelated_action() {}\nfn setup() { tauri::generate_handler![read_state, unrelated_action]; }\n');
  write(root,'src-tauri/src/domain.rs','pub fn execute() {}\n');
  fixtureGit(root,['add','.']);
  fixtureGit(root,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']);
  return root;
}
test('end-to-end cross-language map is deterministic and matches the v1 contract',t=>{
  const root=fixture(t),opts={generatedAt:'2026-11-19T00:00:00.000Z'},graph=buildGraph(root,opts);
  assert.deepEqual(buildGraph(root,opts),graph);
  assert.ok(graph.nodes.some(n=>n.id==='command:read_state'));
  assert.ok(graph.edges.some(e=>e.source==='file:src/root.ts'&&e.target==='command:read_state'));
  assert.ok(graph.edges.some(e=>e.source==='file:src-tauri/src/lib.rs'&&e.target==='file:src-tauri/src/domain.rs'));
  const impact = selectGraph(graph, 'read_state', { impact: true, depth: 2 });
  assert.ok(impact.nodes.some(n=>n.id==='file:src/root.ts'));
  assert.ok(!impact.nodes.some(n=>n.id==='command:unrelated_action'));
  writeGraph(root,graph);assert.deepEqual(readGraph(root),graph);assert.equal(validateGraph(root).freshness,'current');
  assert.equal(fixtureGit(root,['status','--porcelain']),'');
});
test('hashes catch edits, new files, deletions and HEAD changes without rewriting graph',t=>{
  const root=fixture(t),graph=buildGraph(root);writeGraph(root,graph);
  const original=readFileSync(join(root,GRAPH_PATH),'utf8');
  write(root,'src/nested.ts','export const nested = 2;\n');assert.equal(freshness(root,graph),'stale');assert.throws(()=>validateGraph(root),/stale/);
  write(root,'src/nested.ts','export const nested = 1;\n');assert.equal(freshness(root,graph),'current');
  write(root,'src/new.ts','export const added = 1');assert.equal(freshness(root,graph),'stale');rmSync(join(root,'src/new.ts'));
  rmSync(join(root,'src/nested.ts'));assert.equal(freshness(root,graph),'stale');assert.throws(()=>readGraph(root));
  write(root,'src/nested.ts','export const nested = 1;\n');
  fixtureGit(root,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','new head']);assert.equal(freshness(root,graph),'stale');
  assert.equal(readFileSync(join(root,GRAPH_PATH),'utf8'),original);
});
test('unrelated local outputs do not poison selected-input freshness; secrets never enter graph',t=>{
  const root=fixture(t),graph=buildGraph(root);
  write(root,'notes/personal.txt','private');write(root,'src/.env','secret');write(root,'src/.env.local','secret');
  assert.equal(freshness(root,graph),'current');assert.ok(![...collectSources(root).files.keys()].some(p=>p.includes('.env')));
});
test('rejects symlink inputs, escaped output and future schema without writing outside root',t=>{
  const root=fixture(t),outside=mkdtempSync(join(tmpdir(),'km-outside-'));t.after(()=>rmSync(outside,{recursive:true,force:true}));
  write(outside,'secret.ts','secret');symlinkSync(join(outside,'secret.ts'),join(root,'src/link.ts'));
  assert.throws(()=>buildGraph(root),/Symlink/);rmSync(join(root,'src/link.ts'));
  const graph=buildGraph(root);symlinkSync(outside,join(root,'.knowledge-map/cache'));assert.throws(()=>writeGraph(root,graph),/Unsafe/);assert.equal(existsSync(join(outside,'graph.json')),false);
  assert.throws(()=>validateStructure(root,{...graph,schemaVersion:2}),/version/);
});
test('fails closed on IDs, missing files, dangling edges and configured size limits',t=>{
  const root=fixture(t),graph=buildGraph(root);
  assert.throws(()=>validateStructure(root,{...graph,nodes:[...graph.nodes,graph.nodes[0]]}),/duplicate/);
  assert.throws(()=>validateStructure(root,{...graph,edges:[{source:'missing',target:graph.nodes[0].id,type:'imports'}]}),/Dangling/);
  assert.throws(()=>validateStructure(root,{...graph,nodes:[{...graph.nodes[0],path:'../escape',source:{path:'../escape'}}]}),/Unsafe/);
  const config=JSON.parse(readFileSync(join(root,'.knowledge-map/config.json')));config.limits={maxFileBytes:12};write(root,'.knowledge-map/config.json',JSON.stringify(config));assert.throws(()=>buildGraph(root),/size limit/);
});
test('query prioritizes exact path, impact follows consumers breadth-first through cycles, never dependencies',()=>{
  const nodes=['target','consumer','caller','unrelated','dependency'].map(id=>({id,path:`src/${id}.ts`,label:id}));
  const edges=[{source:'consumer',target:'target'},{source:'caller',target:'consumer'},{source:'target',target:'caller'},{source:'target',target:'dependency'}];
  const graph={nodes,edges};
  assert.deepEqual(selectGraph(graph,'src/target.ts',{impact:true,depth:1}).nodes.map(n=>n.id),['target','consumer']);
  assert.deepEqual(selectGraph(graph,'target',{impact:true,depth:3}).nodes.map(n=>n.id),['target','consumer','caller']);
  const small=selectGraph(graph,'target',{impact:true,limit:2});assert.equal(small.truncated,true);assert.equal(small.nodes[0].id,'target');
  assert.deepEqual(selectGraph(graph,'no-match').nodes,[]);assert.throws(()=>selectGraph(graph,'',{limit:81}));assert.throws(()=>selectGraph(graph,'',{depth:4}));
});
test('CLI builds, queries and refuses stale validation; does not invoke repository scripts',t=>{
  const root=fixture(t);
  write(root,'package.json',JSON.stringify({scripts:{postinstall:'exit 1'}}));
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,...args,'--root',root],{encoding:'utf8'}));
  assert.equal(run('build').built,true);assert.equal(run('query','read_state','--limit','5').freshness,'current');
  assert.ok(run('impact','src/nested.ts').nodes.some(n=>n.id==='file:src/root.ts'));
  write(root,'src/new.ts','');assert.throws(()=>run('validate'),/stale/);
  assert.throws(()=>run('query','--unknown'),/Unknown option/);
});

test('exact ID outranks labels and a file label outranks commands sharing its source path',()=>{
  const file={id:'file:src/lib.rs',label:'src/lib.rs',path:'src/lib.rs'};
  const commands=Array.from({length:90},(_,i)=>({id:`command:c${i}`,label:`c${i}`,path:'src/lib.rs'}));
  const graph={nodes:[...commands,file],edges:[]};
  assert.deepEqual(selectGraph(graph,'src/lib.rs',{limit:5}).nodes,[file]);
  assert.equal(selectGraph(graph,'src/lib.rs',{limit:5}).truncated,false);
  assert.deepEqual(selectGraph({nodes:[{id:'other',label:'needle'},{id:'needle',label:'Exact ID'}],edges:[]},'needle').nodes.map(n=>n.id),['needle']);
});
test('writer enforces the reader byte limit on the actual pretty-printed artifact',t=>{
  const root=fixture(t),graph=buildGraph(root);
  // The compact model fits, but indentation makes the on-disk representation exceed 8 MiB.
  graph.padding='x'.repeat(8*1024*1024-Buffer.byteLength(JSON.stringify(graph))-40);
  assert.ok(Buffer.byteLength(JSON.stringify(graph))<8*1024*1024);
  assert.throws(()=>writeGraph(root,graph),/Serialized graph exceeds 8 MiB/);
  assert.equal(existsSync(join(root,GRAPH_PATH)),false);
});

test('impact accepts all for depth/limit, counts the whole traversal and prints compact paths', t => {
  const chain = { schemaVersion: 1, nodes: ['a', 'b', 'c', 'd', 'e'].map(n => ({ id: `file:${n}.ts`, label: `${n}.ts`, path: `${n}.ts` })), edges: [['b', 'a'], ['c', 'b'], ['d', 'c'], ['e', 'd']].map(([s, d]) => ({ source: `file:${s}.ts`, target: `file:${d}.ts`, type: 'imports' })) };
  const capped = selectGraph(chain, 'a.ts', { impact: true, depth: 3, limit: 2 });
  assert.equal(capped.reached, 4); assert.equal(capped.truncated, true); assert.deepEqual(capped.byDistance, { 0: 1, 1: 1, 2: 1, 3: 1 });
  const all = selectGraph(chain, 'a.ts', { impact: true, depth: Infinity, limit: Infinity });
  assert.equal(all.reached, 5); assert.equal(all.truncated, false); assert.equal(all.distances['file:e.ts'], 4);
  assert.throws(() => selectGraph(chain, 'a', { depth: 4 }), /depth is 0–3 or all/);
});

test('impact --code ignores Markdown links when walking consumers', () => {
  const g = { schemaVersion: 1, nodes: ['a.ts', 'b.ts', 'doc.md'].map(p => ({ id: `file:${p}`, label: p, path: p })), edges: [
    { source: 'file:b.ts', target: 'file:a.ts', type: 'imports' }, { source: 'file:doc.md', target: 'file:a.ts', type: 'documents' }] };
  assert.equal(selectGraph(g, 'a.ts', { impact: true, depth: Infinity, limit: Infinity }).reached, 3);
  assert.deepEqual(selectGraph(g, 'a.ts', { impact: true, depth: Infinity, limit: Infinity, code: true }).nodes.map(n => n.id), ['file:a.ts', 'file:b.ts']);
});

test('credential-looking files are never read, but code about secrets is', t => {
  for (const p of ['.env', 'app/.env.production', '.npmrc', 'keys/server.pem', 'deploy/id_ed25519', 'config/secrets.json', 'gcp/service-account.json', 'ops/credentials.yaml', 'x/firebase-adminsdk-abc.json'])
    assert.equal(secretLike(p), true, p);
  for (const p of ['src/lib/secrets.ts', 'src/auth/credentials.py', 'package.json', 'docs/secrets.md', 'tsconfig.json'])
    assert.equal(secretLike(p), false, p);
  const root = mkdtempSync(join(tmpdir(), 'km-secret-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  fixtureGit(root, ['init', '-q']);
  write(root, 'config/secrets.json', '{"token":"x"}'); write(root, 'src/secrets.ts', 'export const read = 1;\n'); write(root, 'package.json', '{}');
  fixtureGit(root, ['add', '.']); fixtureGit(root, ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'x']);
  const files = [...collectSources(root).files.keys()];
  assert.deepEqual(files, ['package.json', 'src/secrets.ts']);
});

test('path finds the shortest import chain in either direction and honours --code', () => {
  const ids = ['page.tsx', 'service.ts', 'mapper.ts', 'other.ts', 'doc.md'];
  const g = { sourceSha: 'x', nodes: ids.map(p => ({ id: `file:${p}`, label: p, path: p })), edges: [
    ['page.tsx', 'service.ts', 3], ['service.ts', 'mapper.ts', 7], ['page.tsx', 'other.ts', 4], ['other.ts', 'service.ts', 1], ['doc.md', 'mapper.ts', 2],
  ].map(([s, d, line]) => ({ source: `file:${s}`, target: `file:${d}`, type: s.endsWith('.md') ? 'documents' : 'imports', line })) };
  const forward = findPath(g, 'page.tsx', 'mapper.ts');
  assert.equal(forward.direction, 'from-depends-on-to'); assert.equal(forward.hops, 2);
  assert.deepEqual(forward.chain.map(e => [e.from, e.to, e.line]), [['page.tsx', 'service.ts', 3], ['service.ts', 'mapper.ts', 7]]);
  assert.equal(findPath(g, 'mapper.ts', 'page.tsx').direction, 'to-depends-on-from');
  assert.equal(findPath(g, 'doc.md', 'mapper.ts').found, true);
  assert.equal(findPath(g, 'doc.md', 'mapper.ts', { code: true }).found, false);
  assert.match(findPath(g, 'nope.ts', 'mapper.ts').reason, /No node matches/);
});

test('impact --changed walks from changed and untracked files, rebuilt in memory, and splits tests', t => {
  const root = mkdtempSync(join(tmpdir(), 'km-changed-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  fixtureGit(root, ['init', '-q']);
  write(root, 'src/a.ts', 'export const a = 1;\n'); write(root, 'src/b.ts', 'import { a } from "./a";\n'); write(root, 'src/c.ts', 'import "./b";\n');
  write(root, 'tests/b.test.ts', 'import "../src/b";\n'); write(root, 'src/lone.ts', 'export {};\n');
  fixtureGit(root, ['add', '.']); fixtureGit(root, ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'x']);
  const env = { ...process.env, KNOWLEDGE_MAP_CACHE: join(root, '..', `${root.split('/').at(-1)}-cache`) };
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--root', root], { encoding: 'utf8', env }));
  assert.deepEqual(run('impact', '--changed').changed, []);
  write(root, 'src/a.ts', 'export const a = 2;\n'); write(root, 'src/new.ts', 'import "./c";\n');
  const r = run('impact', '--changed');
  assert.deepEqual(r.changed, ['src/a.ts', 'src/new.ts']);
  assert.deepEqual(r.affected.sort(), ['src/b.ts', 'src/c.ts']); // new.ts is itself changed
  assert.deepEqual(r.tests, ['tests/b.test.ts']);
  assert.equal(r.freshness, 'current');
  assert.throws(() => run('impact', '--changed', '--base', '--output=x'), /Invalid git ref/);
  assert.throws(() => run('impact', '--changed', '--base', 'no-such-branch'), /Unknown ref or no common history/);
  // A deleted file still reaches the untouched files that import it.
  fixtureGit(root, ['checkout', '-q', '--', 'src/a.ts']); rmSync(join(root, 'src/new.ts'));
  rmSync(join(root, 'src/b.ts'));
  const del = run('impact', '--changed');
  assert.deepEqual(del.deleted, ['src/b.ts']); assert.deepEqual(del.changed, ['src/b.ts']);
  assert.deepEqual(del.affected, ['src/c.ts']); assert.deepEqual(del.tests, ['tests/b.test.ts']);
  fixtureGit(root, ['checkout', '-q', '--', 'src/b.ts']);
  // --base: everything committed on this branch since it left the base.
  const main = fixtureGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  fixtureGit(root, ['checkout', '-qb', 'feature']); write(root, 'src/c.ts', 'import "./b";\nexport const c = 1;\n');
  fixtureGit(root, ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-qam', 'c']);
  assert.deepEqual(run('impact', '--changed').changed, []);
  const branch = run('impact', '--changed', '--base', main);
  assert.deepEqual(branch.changed, ['src/c.ts']); assert.notEqual(branch.base, 'HEAD');
  assert.equal(isTestFile('src/x.spec.tsx'), true); assert.equal(isTestFile('pkg/test_api.py'), true); assert.equal(isTestFile('src/contest.ts'), false);
});

test('impact --changed labels Tauri command nodes by ID, without duplicate paths', t => {
  const root = fixture(t);
  write(root, 'src-tauri/src/lib.rs', readFileSync(join(root, 'src-tauri/src/lib.rs'), 'utf8') + '// edit\n');
  const env = { ...process.env, KNOWLEDGE_MAP_CACHE: join(root, '..', `${root.split('/').at(-1)}-cache`) };
  const r = JSON.parse(execFileSync(process.execPath, [cli, 'impact', '--changed', '--root', root], { encoding: 'utf8', env }));
  assert.deepEqual(r.changed, ['src-tauri/src/lib.rs']);
  assert.equal(new Set(r.affected).size, r.affected.length);
  assert.ok(r.affected.includes('src/root.ts'), JSON.stringify(r.affected));
  assert.ok(r.affected.every(p => p.startsWith('command:') || !p.includes(':')), JSON.stringify(r.affected));
});
