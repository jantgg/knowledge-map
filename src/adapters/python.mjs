import path from 'node:path';

// Conservative lexical reader for Python imports. It never runs Python and
// never reads outside the supplied files. Covered: `import a.b as c, d`,
// `from .x import (a, b)`, relative levels, multi-line and `\` continuations,
// `;`-separated statements and one-line compound statements (`if x: import y`).
// Not covered: importlib/__import__, sys.path manipulation, .pth/editable installs.

const COMPOUND = new Set(['if', 'elif', 'else', 'try', 'except', 'finally', 'with', 'for', 'while', 'def', 'class', 'async']);
const STRING_PREFIX = /^(?:[rRbBuUfF]|[rR][bBfF]|[bBfF][rR])$/;

/** Splits source into logical lines of tokens (words, punctuation, opaque
 * strings), honouring comments, strings, brackets and `\` continuations. */
function logicalLines(source) {
  const lines = [];
  let current = [], depth = 0, i = 0, line = 1;
  const end = () => { if (current.length) lines.push(current); current = []; };
  function skipString(quote) {
    const triple = source.startsWith(quote.repeat(3), i);
    const close = triple ? quote.repeat(3) : quote;
    i += close.length;
    while (i < source.length) {
      const c = source[i];
      if (c === '\\') { if (source[i + 1] === '\n') line++; i += 2; continue; }
      if (source.startsWith(close, i)) { i += close.length; return; }
      if (c === '\n') { line++; if (!triple) { return; } }
      i++;
    }
  }
  while (i < source.length) {
    const c = source[i];
    if (c === '\n') { line++; i++; if (depth === 0) end(); continue; }
    if (c === '\\' && source[i + 1] === '\n') { line++; i += 2; continue; }
    if (c === '\\' && source[i + 1] === '\r' && source[i + 2] === '\n') { line++; i += 3; continue; }
    if (c === '#') { while (i < source.length && source[i] !== '\n') i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") { const start = line; skipString(c); current.push({ kind: 'string', value: '', line: start }); continue; }
    if (/[A-Za-z_\u0080-￿]/.test(c)) {
      let value = '';
      while (i < source.length && /[\w\u0080-￿]/.test(source[i])) value += source[i++];
      if ((source[i] === '"' || source[i] === "'") && STRING_PREFIX.test(value)) { const start = line; skipString(source[i]); current.push({ kind: 'string', value: '', line: start }); continue; }
      current.push({ kind: 'word', value, line });
      continue;
    }
    if (/[0-9]/.test(c)) { let value = ''; while (i < source.length && /[\w.]/.test(source[i])) value += source[i++]; current.push({ kind: 'number', value, line }); continue; }
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c)) depth = Math.max(0, depth - 1);
    current.push({ kind: 'punctuation', value: c, line });
    i++;
  }
  end();
  return lines;
}

/** Statements split on top-level `;` and after the `:` of a one-line compound
 * statement, so `if x: import y` and `a = 1; import b` are both seen. */
function statements(tokens) {
  const out = [];
  let start = 0, depth = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const t = tokens[i];
    if (t && t.kind === 'punctuation' && '([{'.includes(t.value)) depth++;
    if (t && t.kind === 'punctuation' && ')]}'.includes(t.value)) depth--;
    const compoundColon = t?.value === ':' && depth === 0 && COMPOUND.has(tokens[start]?.value);
    if (!t || (depth === 0 && t.value === ';') || compoundColon) {
      if (!compoundColon || ['import', 'from'].includes(tokens[i + 1]?.value)) { out.push(tokens.slice(start, i)); start = i + 1; }
    }
  }
  return out;
}
function dotted(tokens, i) {
  const parts = [];
  while (tokens[i]?.kind === 'word') { parts.push(tokens[i].value); if (tokens[i + 1]?.value !== '.') return { parts, next: i + 1 }; i += 2; }
  return { parts, next: i };
}

/** Pure extraction of import statements: [{line, level, module: [...], names: [...]}].
 * `import a.b` yields {level: 0, module: ['a','b'], names: null}. */
export function pythonImports(source) {
  const found = [];
  for (const statement of logicalLines(source).flatMap(statements)) {
    const head = statement[0];
    if (head?.kind !== 'word') continue;
    if (head.value === 'import') {
      let i = 1;
      while (i < statement.length) {
        const { parts, next } = dotted(statement, i);
        if (!parts.length) break;
        found.push({ line: head.line, level: 0, module: parts, names: null });
        i = next;
        if (statement[i]?.value === 'as') i += 2;
        if (statement[i]?.value !== ',') break;
        i++;
      }
    } else if (head.value === 'from') {
      let i = 1, level = 0;
      while (statement[i]?.value === '.') { level++; i++; }
      const { parts, next } = statement[i]?.value === 'import' ? { parts: [], next: i } : dotted(statement, i);
      i = next;
      if (statement[i]?.value !== 'import' || (!level && !parts.length)) continue;
      const names = [];
      for (i++; i < statement.length; i++) {
        const t = statement[i];
        if (t.kind === 'word' && t.value !== 'as' && statement[i - 1]?.value !== 'as') names.push(t.value);
        if (t.value === '*') names.push('*');
      }
      found.push({ line: head.line, level, module: parts, names });
    }
  }
  return found;
}

/** Resolution against the supplied files only. Each file's source root is the
 * first ancestor directory without __init__.py (where Python would put it on
 * sys.path); the repository root and src/ are always roots too. The importing
 * file's own root wins; otherwise a module found in exactly one other root is
 * used, and several candidates are reported instead of guessed. */
export function collectPython({ files, reportBare = false }) {
  const py = [...files.keys()].filter(p => p.endsWith('.py')).sort();
  const has = p => files.has(p);
  const dirs = new Set();
  for (const p of py) for (let d = path.posix.dirname(p); d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
  const join = (...parts) => parts.filter(Boolean).join('/');
  const rootOf = file => { let d = path.posix.dirname(file); while (d !== '.' && has(`${d}/__init__.py`)) d = path.posix.dirname(d); return d === '.' ? '' : d; };
  const roots = [...new Set(['', ...(dirs.has('src') ? ['src'] : []), ...py.map(rootOf)])].sort();
  const moduleFile = (base, parts) => { const p = join(base, ...parts); return has(`${p}.py`) ? `${p}.py` : has(`${p}/__init__.py`) ? `${p}/__init__.py` : null; };
  const present = (root, first) => has(`${join(root, first)}.py`) || dirs.has(join(root, first));
  // Deepest importable prefix: `import a.b.C` may name an attribute of a.b.
  const deepest = (base, parts) => { for (let k = parts.length; k > 0; k--) { const f = moduleFile(base, parts.slice(0, k)); if (f) return f; } return null; };
  // Dotted suffixes of every tracked module ("pkg.mod", "mod"), for bench's
  // "this looks local but no source root reaches it" signal.
  const localSuffixes = new Set(py.flatMap(p => { const parts = p.replace(/(?:\/__init__)?\.py$/, '').split('/'); return parts.map((_, k) => parts.slice(k).join('.')); }));

  // Where an absolute import may come from, most specific first:
  // 1. the importer's own root (modules or packages, like `python script.py`);
  // 2. ancestor folders outside any package, when the name is a package there
  //    (backend/app/... importing `app.models` without __init__.py files);
  // 3. the repository root and src/ (modules or packages);
  // 4. any other root, only when the name is a package directory there: a loose
  //    script elsewhere must not capture `import types` for the whole repo.
  function candidateRoots(file, own, first) {
    if (present(own, first)) return [own];
    for (let d = path.posix.dirname(own || '.'); own && d !== '.'; d = path.posix.dirname(d)) {
      if (!has(`${d}/__init__.py`) && dirs.has(join(d, first))) return [d];
    }
    const common = ['', 'src'].filter(r => r !== own && (r === '' || dirs.has('src')) && present(r, first));
    if (common.length) return common.slice(0, 1);
    return roots.filter(r => r !== own && r !== '' && r !== 'src' && dirs.has(join(r, first)));
  }
  const edges = [], diagnostics = [], bare = [];
  for (const file of py) {
    const own = rootOf(file);
    const edge = (target, line) => { if (target && target !== file) edges.push({ source: `file:${file}`, target: `file:${target}`, type: 'imports', provenance: 'python-static', path: file, line }); };
    for (const imp of pythonImports(files.get(file))) {
      const spec = '.'.repeat(imp.level) + imp.module.join('.');
      let base;
      if (imp.level) {
        let dir = path.posix.dirname(file);
        for (let up = 1; up < imp.level; up++) dir = dir === '.' ? '..' : path.posix.dirname(dir);
        if (dir === '..' || dir.startsWith('../')) { diagnostics.push({ code: 'unresolved-relative-import', path: file, line: imp.line, specifier: spec, message: `Relative import ${spec} escapes the repository` }); continue; }
        base = dir === '.' ? '' : dir;
      } else {
        const candidates = candidateRoots(file, own, imp.module[0]);
        if (!candidates.length) { if (reportBare && imp.module[0] !== '__main__' && localSuffixes.has(imp.module.join('.'))) bare.push(spec); continue; }
        if (candidates.length > 1) { diagnostics.push({ code: 'ambiguous-import', path: file, line: imp.line, specifier: spec, message: `Module ${spec} exists under several source roots: ${candidates.map(r => r || '.').join(', ')}` }); continue; }
        base = candidates[0];
      }
      const target = imp.module.length ? deepest(base, imp.module) : (has(join(base, '__init__.py')) ? join(base, '__init__.py') : null);
      // `from pkg import sub` points at the submodule when it is a file.
      const subs = (imp.names ?? []).filter(n => n !== '*').map(n => moduleFile(base, [...imp.module, n])).filter(Boolean);
      const exact = imp.module.length ? moduleFile(base, imp.module) : target;
      if (!target && !subs.length) {
        diagnostics.push({ code: imp.level ? 'unresolved-relative-import' : 'unresolved-absolute-import', path: file, line: imp.line, specifier: spec, message: `Cannot resolve Python module ${spec}` });
        continue;
      }
      for (const sub of subs) edge(sub, imp.line);
      const attributes = (imp.names ?? []).filter(n => n === '*' || !moduleFile(base, [...imp.module, n]));
      if (!subs.length || attributes.length || imp.names === null) edge(exact ?? target, imp.line);
    }
  }
  const unique = values => [...new Map(values.map(value => [JSON.stringify(value), value])).values()];
  return { nodes: [], edges: unique(edges), diagnostics: unique(diagnostics), ...(reportBare ? { bareSpecifiers: bare.sort() } : {}) };
}
