import path from 'node:path';

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

// This is a conservative lexical reader, not a TypeScript compiler. Templates
// (including interpolation) are opaque: fixture source must never become code.
function tokensOf(source) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const take = () => { const c = source[i++]; if (c === '\n') line++; return c; };
  function quoted(quote) {
    take();
    let value = '';
    while (i < source.length) {
      const c = take();
      if (c === quote) return value;
      if (c === '\\') {
        const escaped = take();
        // Decode ordinary escaped quotes/slashes, but do not guess unicode or
        // other computed module/command spellings.
        value += ['\\', '"', "'", '/'].includes(escaped) ? escaped : '\\' + escaped;
      } else value += c;
    }
    return null;
  }
  function template() {
    take();
    let depth = 0;
    while (i < source.length) {
      const c = source[i];
      if (c === '\\') { take(); take(); }
      else if (c === '`') { if (depth === 0) { take(); return; } template(); }
      else if (c === '$' && source[i + 1] === '{') { take(); take(); depth++; }
      else if (depth && (c === '"' || c === "'")) quoted(c);
      else if (depth && c === '{') { take(); depth++; }
      else if (depth && c === '}') { take(); depth--; }
      else if (depth && c === '/' && source[i + 1] === '*') blockComment();
      else if (depth && c === '/' && source[i + 1] === '/') lineComment();
      else take();
    }
  }
  function lineComment() { while (i < source.length && source[i] !== '\n') take(); }
  function blockComment() {
    take(); take();
    while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) take();
    if (i < source.length) { take(); take(); }
  }
  function regexLiteral() {
    take();
    let inClass = false;
    while (i < source.length && source[i] !== '\n') {
      const c = take();
      if (c === '\\') take();
      else if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) { while (/[a-z]/i.test(source[i] ?? '') && i < source.length) take(); return; }
    }
  }
  while (i < source.length) {
    const c = source[i];
    if (/\s/.test(c)) { take(); continue; }
    if (c === '/' && source[i + 1] === '/') { lineComment(); continue; }
    if (c === '/' && source[i + 1] === '*') { blockComment(); continue; }
    const startLine = line;
    if (c === '"' || c === "'") { tokens.push({ kind: 'string', value: quoted(c), line: startLine }); continue; }
    if (c === '`') { template(); tokens.push({ kind: 'opaque', value: '`', line: startLine }); continue; }
    const previous = tokens.at(-1)?.value;
    if (c === '/' && (!previous || ['=', '(', '[', ',', ':', ';', '!', '&&', '||', '?', '{', 'return', '=>'].includes(previous))) {
      regexLiteral(); tokens.push({ kind: 'opaque', value: '/', line: startLine }); continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let value = take();
      while (i < source.length && /[\w$]/.test(source[i])) value += take();
      tokens.push({ kind: 'word', value, line: startLine });
    } else {
      let value = take();
      if (['=>', '&&', '||', '?.'].includes(value + source[i])) value += take();
      tokens.push({ kind: 'punctuation', value, line: startLine });
    }
  }
  return tokens;
}

function resolvePath(base, files) {
  if (!base || base === '..' || base.startsWith('../') || path.posix.isAbsolute(base)) return null;
  const extension = path.posix.extname(base);
  const replacements = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx', '.ts'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
  // TypeScript's emitted .js imports point back to source when present.
  const candidates = [
    ...(replacements[extension] ?? []).map(ext => base.slice(0, -extension.length) + ext),
    base,
    ...EXTENSIONS.map(ext => base + ext),
    ...EXTENSIONS.map(ext => `${base}/index${ext}`),
  ];
  return candidates.find(candidate => files.has(candidate)) ?? null;
}
function resolveModule(file, specifier, files) {
  const clean = specifier.split(/[?#]/, 1)[0];
  return resolvePath(path.posix.normalize(path.posix.join(path.posix.dirname(file), clean)), files);
}

// tsconfig/jsconfig are JSONC: strip comments and trailing commas outside strings.
function parseJsonc(text) {
  let out = '', i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') { const start = i++; while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1; out += text.slice(start, ++i); }
    else if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; }
    else if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2); i = i < 0 ? text.length : i + 2; }
    else out += text[i++];
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}
const CONFIG_NAME = /(^|\/)(?:tsconfig|jsconfig)(?:\.[\w-]+)?\.json$/;
// Per directory: tsconfig.json, then jsconfig.json, then variants such as
// tsconfig.app.json (Vite keeps `paths` there), app first, then alphabetical.
const configRank = file => { const name = path.posix.basename(file); return [name === 'tsconfig.json' ? 0 : name === 'jsconfig.json' ? 1 : name === 'tsconfig.app.json' ? 2 : 3, name]; };
/** Reads `compilerOptions.paths`/`baseUrl` from every tracked tsconfig.json or
 * jsconfig.json, following local `extends` chains. Package extends are skipped:
 * nothing outside the selected files is read. */
function aliasConfigs(files, diagnostics) {
  const cache = new Map();
  function load(file, seen = []) {
    if (cache.has(file)) return cache.get(file);
    if (seen.includes(file) || seen.length > 8) return null;
    let raw;
    try { raw = parseJsonc(files.get(file)); } catch { diagnostics.push({ code: 'unreadable-tsconfig', path: file, message: 'tsconfig is not valid JSON(C); its aliases are ignored' }); cache.set(file, null); return null; }
    const dir = path.posix.dirname(file);
    let inherited = {};
    for (const parent of [raw?.extends].flat().filter(e => typeof e === 'string' && /^\.\.?\//.test(e))) {
      let target = path.posix.normalize(path.posix.join(dir, parent));
      if (!target.endsWith('.json')) target += '.json';
      const base = files.has(target) ? load(target, [...seen, file]) : null;
      if (base) inherited = { ...inherited, ...base };
    }
    const options = raw?.compilerOptions ?? {}, own = {};
    // Relative options resolve against the config that declares them.
    if (typeof options.baseUrl === 'string') own.baseUrl = path.posix.normalize(path.posix.join(dir, options.baseUrl));
    if (options.paths && typeof options.paths === 'object') { own.paths = options.paths; own.pathsDir = dir; }
    const result = { ...inherited, ...own };
    cache.set(file, result);
    return result;
  }
  const configs = new Map();
  const ordered = [...files.keys()].filter(f => CONFIG_NAME.test(f)).sort((a, b) => {
    const [ra, na] = configRank(a), [rb, nb] = configRank(b);
    return a.slice(0, a.length - na.length) < b.slice(0, b.length - nb.length) ? -1 : a.slice(0, a.length - na.length) > b.slice(0, b.length - nb.length) ? 1 : ra - rb || (na < nb ? -1 : na > nb ? 1 : 0);
  });
  for (const file of ordered) {
    const config = load(file);
    const dir = path.posix.dirname(file);
    // The first config in rank order that declares aliases owns the directory.
    if (config && (config.paths || config.baseUrl) && !configs.has(dir)) configs.set(dir, config);
  }
  return configs;
}
function nearestConfig(file, configs) {
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    if (configs.has(dir)) return configs.get(dir);
    if (dir === '.' || dir === '/' || dir === '') return null;
  }
}
/** TypeScript's rule: the matching pattern with the longest prefix wins; each
 * of its targets is tried in order. Returns undefined when no alias applies. */
function resolveAlias(specifier, config, files) {
  const clean = specifier.split(/[?#]/, 1)[0];
  let best = null;
  for (const [pattern, targets] of Object.entries(config.paths ?? {})) {
    if (!Array.isArray(targets) || (pattern.match(/\*/g) ?? []).length > 1) continue;
    const star = pattern.indexOf('*');
    const prefix = star < 0 ? pattern : pattern.slice(0, star), suffix = star < 0 ? '' : pattern.slice(star + 1);
    const matches = star < 0 ? clean === pattern : clean.startsWith(prefix) && clean.endsWith(suffix) && clean.length >= prefix.length + suffix.length;
    if (matches && (!best || prefix.length > best.prefix.length)) best = { prefix, targets, captured: star < 0 ? '' : clean.slice(prefix.length, clean.length - suffix.length) };
  }
  if (best) {
    const base = config.baseUrl ?? config.pathsDir;
    for (const target of best.targets) {
      if (typeof target !== 'string') continue;
      const found = resolvePath(path.posix.normalize(path.posix.join(base, target.replace('*', best.captured))), files);
      if (found) return found;
    }
    // A catch-all "*" mapping falls back to packages, like TypeScript does.
    return best.prefix ? null : undefined;
  }
  // Bare specifiers under baseUrl; anything unresolved is a package, not an error.
  if (config.baseUrl) return resolvePath(path.posix.normalize(path.posix.join(config.baseUrl, clean)), files) ?? undefined;
  return undefined;
}

function callArgument(tokens, index) {
  let cursor = index + 1;
  if (tokens[cursor]?.value === '<') {
    let depth = 1;
    while (++cursor < tokens.length && depth) {
      if (tokens[cursor].value === '<') depth++;
      if (tokens[cursor].value === '>') depth--;
      if ([';', '='].includes(tokens[cursor].value)) return null;
    }
  }
  if (tokens[cursor]?.value !== '(' || tokens[cursor + 1]?.kind !== 'string') return null;
  if (![',', ')'].includes(tokens[cursor + 2]?.value)) return null;
  return tokens[cursor + 1];
}

/** Pure deterministic file-level extraction; external packages are omitted.
 * Relative specifiers and tsconfig/jsconfig `paths`/`baseUrl` aliases resolve;
 * no symbol/call-graph inference, workspace packages, template interpolation,
 * require(), import-equals or computed specifiers are attempted.
 * `tauri: false` ignores invoke("x") calls, which only mean something in Tauri.
 */
export function collectTypeScript({ files, tauri = true, reportBare = false }) {
  const edges = [];
  const diagnostics = [];
  const bare = []; // non-relative specifiers left unresolved: packages or unknown aliases (bench only)
  const configs = aliasConfigs(files, diagnostics);
  for (const file of [...files.keys()].sort()) {
    if (!SOURCE.test(file)) continue;
    const tokens = tokensOf(files.get(file));
    function dependency(token, line) {
      if (!token?.value) return;
      if (!/^\.\.?\//.test(token.value)) {
        const config = nearestConfig(file, configs);
        const target = config ? resolveAlias(token.value, config, files) : undefined;
        if (target === null) diagnostics.push({ code: 'unresolved-alias-import', path: file, line, specifier: token.value, message: `Cannot resolve tsconfig path alias ${token.value}` });
        else if (target) edges.push({ source: `file:${file}`, target: `file:${target}`, type: 'imports', provenance: 'typescript-paths', path: file, line });
        else bare.push(token.value);
        return;
      }
      const target = resolveModule(file, token.value, files);
      if (!target) {
        diagnostics.push({ code: 'unresolved-relative-import', path: file, line, specifier: token.value, message: `Cannot resolve relative module ${token.value}` });
        return;
      }
      edges.push({ source: `file:${file}`, target: `file:${target}`, type: 'imports', provenance: 'typescript-static', path: file, line });
    }
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.kind !== 'word' || ['.', '?.'].includes(tokens[i - 1]?.value)) continue;
      if (tauri && token.value === 'invoke' && !['function', 'new'].includes(tokens[i - 1]?.value)) {
        const argument = callArgument(tokens, i);
        if (argument?.value && /^[A-Za-z_][A-Za-z0-9_]*$/.test(argument.value)) {
          edges.push({ source: `file:${file}`, target: `command:${argument.value}`, type: 'invokes', provenance: 'typescript-static', path: file, line: token.line });
        }
      }
      if (token.value === 'import' && tokens[i + 1]?.value === '(') {
        dependency(callArgument(tokens, i), token.line);
      } else if (token.value === 'import' && tokens[i + 1]?.kind === 'string') {
        dependency(tokens[i + 1], token.line);
      } else if (['import', 'export'].includes(token.value)) {
        // Restrict scanning to declaration-shaped prefixes; export function or
        // an unrelated later identifier named `from` cannot introduce imports.
        let cursor = i + 1;
        if (tokens[cursor]?.value === 'type') cursor++;
        if (token.value === 'export' && !['{', '*'].includes(tokens[cursor]?.value)) continue;
        if (token.value === 'import' && !['word'].includes(tokens[cursor]?.kind) && tokens[cursor]?.value !== '{' && tokens[cursor]?.value !== '*') continue;
        for (; cursor < tokens.length; cursor++) {
          const value = tokens[cursor].value;
          if ([';', '=', 'import', 'export', '('].includes(value)) break;
          if (value === 'from' && tokens[cursor + 1]?.kind === 'string') {
            dependency(tokens[cursor + 1], token.line);
            break;
          }
        }
      }
    }
  }
  const unique = values => [...new Map(values.map(value => [JSON.stringify(value), value])).values()];
  return { nodes: [], edges: unique(edges), diagnostics: unique(diagnostics), ...(reportBare ? { bareSpecifiers: bare.sort() } : {}) };
}
