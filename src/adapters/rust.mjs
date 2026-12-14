import path from 'node:path';

// This is a lexical dependency adapter, not a Rust compiler or a call graph.
// Only files supplied by the caller can become dependencies. No IO is performed.
// `tauri: false` skips #[tauri::command] and generate_handler! scanning, so a
// plain Rust project never gets command nodes or Tauri diagnostics.
const posix = path.posix;
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function tokenize(text) {
  const tokens = [];
  let i = 0;
  let line = 1;
  function advance(end) {
    for (; i < end; i++) if (text[i] === '\n') line++;
  }
  while (i < text.length) {
    if (/\s/.test(text[i])) { advance(i + 1); continue; }
    if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i + 2);
      advance(end < 0 ? text.length : end);
      continue;
    }
    if (text.startsWith('/*', i)) {
      let end = i + 2;
      let depth = 1;
      while (end < text.length && depth) {
        if (text.startsWith('/*', end)) { depth++; end += 2; }
        else if (text.startsWith('*/', end)) { depth--; end += 2; }
        else end++;
      }
      advance(end);
      continue;
    }
    const raw = /^(?:br|cr|r)(#{0,255})"/.exec(text.slice(i));
    if (raw) {
      const begin = i + raw[0].length;
      const end = text.indexOf(`"${raw[1]}`, begin);
      tokens.push({ value: '', kind: 'literal', line });
      advance(end < 0 ? text.length : end + raw[1].length + 1);
      continue;
    }
    const quoted = text[i] === '"' || ((text[i] === 'b' || text[i] === 'c') && text[i + 1] === '"');
    if (quoted) {
      const start = i;
      let end = i + (text[i] === '"' ? 1 : 2);
      while (end < text.length) {
        if (text[end] === '\\') { end += 2; continue; }
        if (text[end++] === '"') break;
      }
      const literal = text.slice(start, end);
      let value = '';
      // Literal #[path] attributes are deliberately limited to plain paths.
      if (/^"[^"\\]*"$/.test(literal)) value = literal.slice(1, -1);
      tokens.push({ value: '', literalPath: value, kind: 'literal', line });
      advance(Math.min(end, text.length));
      continue;
    }
    // Distinguish character literals from lifetimes ('a, 'static, '_).
    const character = /^(?:b)?'(?:\\(?:u\{[0-9A-Fa-f_]+\}|x[0-9A-Fa-f]{2}|[^\n])|[^'\\\n])'/u.exec(text.slice(i));
    if (character) { tokens.push({ value: '', kind: 'literal', line }); advance(i + character[0].length); continue; }
    const word = /^(?:r#)?[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
    if (word) {
      tokens.push({ value: word[0].replace(/^r#/, ''), kind: 'identifier', line });
      advance(i + word[0].length);
      continue;
    }
    const value = text.startsWith('::', i) ? '::' : text[i];
    tokens.push({ value, kind: 'punctuation', line });
    advance(i + value.length);
  }
  const stack = [];
  for (let t = 0; t < tokens.length; t++) {
    const v = tokens[t].value;
    if (['{', '[', '('].includes(v)) stack.push(t);
    else if (['}', ']', ')'].includes(v)) {
      const start = stack.pop();
      if (start !== undefined && ({ '{': '}', '[': ']', '(': ')' })[tokens[start].value] === v) {
        tokens[start].end = t;
      }
    }
  }
  return tokens;
}

function splitGroups(tokens, prefix = []) {
  const paths = [];
  let current = [...prefix];
  let hasLeaf = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.value === '{') {
      // Slices preserve absolute token indices, so find this group's local end.
      let depth = 1;
      let j = i + 1;
      for (; j < tokens.length && depth; j++) {
        if (tokens[j].value === '{') depth++;
        if (tokens[j].value === '}') depth--;
      }
      if (depth) return paths;
      paths.push(...splitGroups(tokens.slice(i + 1, j - 1), current));
      current = [...prefix];
      hasLeaf = false;
      i = j - 1;
    } else if (token.value === ',') {
      if (hasLeaf) paths.push(current);
      current = [...prefix];
      hasLeaf = false;
    } else if (token.value === 'as') {
      // Preserve the alias separately for handler registration lookup.
      const alias = tokens[++i]?.value;
      if (current.length && alias) current.alias = alias;
    } else if (token.kind === 'identifier' || token.value === '*') {
      if (token.value !== 'self' || current.length === 0) current.push(token.value);
      hasLeaf = true;
    }
  }
  if (hasLeaf) paths.push(current);
  return paths;
}

function macroAt(tokens, i) {
  if (tokens[i]?.kind !== 'identifier') return null;
  const parts = [tokens[i].value];
  let j = i + 1;
  while (tokens[j]?.value === '::' && tokens[j + 1]?.kind === 'identifier') {
    parts.push(tokens[j + 1].value);
    j += 2;
  }
  if (tokens[j]?.value !== '!' || tokens[j + 1]?.end === undefined) return null;
  return { parts, begin: j + 1, end: tokens[j + 1].end };
}

export function collectRust({ files, tauri = true }) {
  const nodes = [];
  const edges = [];
  const diagnostics = [];
  const rustFiles = new Map([...files].filter(([file]) => file.endsWith('.rs')).sort(([a], [b]) => compare(a, b)));
  const tokensByFile = new Map([...rustFiles].map(([file, text]) => [file, tokenize(text)]));
  const visitedFiles = new Set();
  const contexts = [];
  const handlers = [];
  const edgeKeys = new Set();
  function diagnostic(type, context, line, specifier, message) {
    diagnostics.push({ type, path: context.file, line, specifier, message });
  }
  function edge(source, target, type, line, provenance) {
    if (source === target) return;
    const key = JSON.stringify([source, target, type, line]);
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ source, target, type, line, provenance });
  }
  function scanHandlers(tokens, begin, end, context) {
    for (let i = begin; i < end; i++) {
      const macro = macroAt(tokens, i);
      if (!macro) continue;
      const name = macro.parts.join('::');
      if (tauri && (name === 'tauri::generate_handler' || name === 'generate_handler')) {
        const body = tokens.slice(macro.begin + 1, macro.end);
        let entry = [];
        for (const token of [...body, { value: ',' }]) {
          if (token.value !== ',') { entry.push(token); continue; }
          if (entry.length && entry.every((part, index) => index % 2 === 0 ? part.kind === 'identifier' : part.value === '::') && entry.length % 2 === 1) {
            handlers.push({ context, parts: entry.filter((_, index) => index % 2 === 0).map(part => part.value), line: entry[0].line });
          } else if (entry.length) {
            diagnostic('rust_unsupported_handler', context, entry[0].line, '', 'Handler entry is not a literal Rust path; macro expansion is not evaluated.');
          }
          entry = [];
        }
      }
      // Arbitrary macro token trees are not Rust item declarations.
      i = macro.end;
    }
  }
  function makeContext(file, names, parent, root, moduleDirectory, pathBase) {
    const context = { file, names, parent, root, moduleDirectory, pathBase, children: new Map(), symbols: new Set(), uses: [], commands: new Map() };
    context.root ??= context;
    contexts.push(context);
    return context;
  }
  function parseFile(context, ancestors = new Set()) {
    if (ancestors.has(context.file)) {
      diagnostic('rust_module_cycle', context, 1, context.file, 'Module inclusion cycle was not expanded.');
      return;
    }
    visitedFiles.add(context.file);
    parseItems(tokensByFile.get(context.file), 0, tokensByFile.get(context.file).length, context, new Set([...ancestors, context.file]));
  }
  function addChild(context, name, child, line) {
    if (context.children.has(name)) {
      context.children.set(name, null);
      diagnostic('rust_ambiguous_module', context, line, name, 'Multiple lexical declarations; cfg selection is not evaluated.');
    } else context.children.set(name, child);
  }
  function parseItems(tokens, begin, end, context, ancestors) {
    for (let i = begin; i < end;) {
      const attrs = [];
      if (tokens[i]?.value === '#' && tokens[i + 1]?.value === '!' && tokens[i + 2]?.value === '[' && tokens[i + 2].end !== undefined) {
        i = tokens[i + 2].end + 1;
        continue;
      }
      while (tokens[i]?.value === '#' && tokens[i + 1]?.value === '[' && tokens[i + 1].end !== undefined) {
        const finish = tokens[i + 1].end;
        attrs.push(tokens.slice(i + 2, finish));
        i = finish + 1;
      }
      if (i >= end) break;
      let item = i;
      if (tokens[item]?.value === 'pub') {
        item++;
        if (tokens[item]?.value === '(' && tokens[item].end !== undefined) item = tokens[item].end + 1;
      }
      while (['async', 'unsafe', 'const', 'default', 'extern'].includes(tokens[item]?.value)) {
        // const/static names are items; const fn is a function qualifier.
        if (tokens[item].value === 'const' && tokens[item + 1]?.value !== 'fn' && tokens[item + 1]?.value !== 'unsafe') break;
        item++;
        if (tokens[item]?.kind === 'literal') item++;
      }
      const kind = tokens[item]?.value;
      const name = tokens[item + 1]?.value;
      if (kind === 'mod' && identifier.test(name ?? '')) {
        const boundary = tokens[item + 2];
        if (boundary?.value === ';') {
          const pathAttr = attrs.find(attr => attr[0]?.value === 'path' && attr[1]?.value === '=');
          const explicit = pathAttr?.[2]?.kind === 'literal' ? pathAttr[2].literalPath : undefined;
          const candidates = pathAttr
            ? explicit && !posix.isAbsolute(explicit) ? [posix.normalize(posix.join(context.pathBase, explicit))] : []
            : [posix.join(context.moduleDirectory, `${name}.rs`), posix.join(context.moduleDirectory, name, 'mod.rs')];
          const matches = candidates.filter(file => rustFiles.has(file));
          if (matches.length !== 1) {
            diagnostic(matches.length ? 'rust_ambiguous_module' : 'rust_unresolved_module', context, tokens[item].line, explicit ?? name, 'Module target is not uniquely present in the supplied files.');
          } else {
            const file = matches[0];
            edge(`file:${context.file}`, `file:${file}`, 'rust_mod', tokens[item].line, 'rust:mod');
            const directory = posix.dirname(file);
            const moduleDirectory = posix.basename(file) === 'mod.rs' ? directory : posix.join(directory, posix.basename(file, '.rs'));
            const child = makeContext(file, [...context.names, name], context, context.root, moduleDirectory, directory);
            addChild(context, name, child, tokens[item].line);
            parseFile(child, ancestors);
          }
          i = item + 3;
          continue;
        }
        if (boundary?.value === '{' && boundary.end !== undefined) {
          if (attrs.some(attr => attr[0]?.value === 'path')) {
            diagnostic('rust_unsupported_module', context, tokens[item].line, name, 'Inline modules with path attributes are not expanded.');
            i = boundary.end + 1;
            continue;
          }
          const directory = posix.join(context.moduleDirectory, name);
          const child = makeContext(context.file, [...context.names, name], context, context.root, directory, directory);
          addChild(context, name, child, tokens[item].line);
          parseItems(tokens, item + 3, boundary.end, child, ancestors);
          i = boundary.end + 1;
          continue;
        }
      }
      if (kind === 'use') {
        let finish = item + 1;
        while (finish < end && tokens[finish].value !== ';') finish++;
        for (const parts of splitGroups(tokens.slice(item + 1, finish))) context.uses.push({ parts, line: tokens[item].line });
        i = finish + 1;
        continue;
      }
      if (kind === 'fn' && identifier.test(name ?? '')) {
        context.symbols.add(name);
        if (tauri && attrs.some(attr => attr[0]?.value === 'tauri' && attr[1]?.value === '::' && attr[2]?.value === 'command' && (attr.length === 3 || attr[3]?.value === '('))) {
          const command = { context, name, line: tokens[item].line };
          context.commands.set(name, context.commands.has(name) ? null : command);
        }
        let finish = item + 2;
        while (finish < end && !['{', ';'].includes(tokens[finish].value)) {
          finish = tokens[finish].end === undefined ? finish + 1 : tokens[finish].end + 1;
        }
        if (tokens[finish]?.value === '{' && tokens[finish].end !== undefined) {
          scanHandlers(tokens, finish + 1, tokens[finish].end, context);
          finish = tokens[finish].end;
        }
        i = finish + 1;
        continue;
      }
      if (['struct', 'enum', 'trait', 'type', 'const', 'static', 'union'].includes(kind) && identifier.test(name ?? '')) context.symbols.add(name);
      const macro = macroAt(tokens, item);
      if (macro) {
        scanHandlers(tokens, item, macro.end + 1, context);
        i = macro.end + 1;
        continue;
      }
      // Skip other items wholesale, including impls and macro_rules bodies.
      let finish = item;
      while (finish < end && ![';', '{'].includes(tokens[finish].value)) {
        finish = tokens[finish].end === undefined ? finish + 1 : tokens[finish].end + 1;
      }
      if (tokens[finish]?.value === '{' && tokens[finish].end !== undefined) finish = tokens[finish].end;
      i = finish + 1;
    }
  }
  function startRoot(file) {
    const directory = posix.dirname(file);
    const context = makeContext(file, [], null, null, directory, directory);
    parseFile(context);
  }
  // Each lib/main is a separate crate. Disconnected fixtures/files are roots of
  // their own, rather than guessing their namespace from a directory name.
  for (const file of rustFiles.keys()) if (['lib.rs', 'main.rs'].includes(posix.basename(file))) startRoot(file);
  for (const file of rustFiles.keys()) if (!visitedFiles.has(file)) startRoot(file);

  function resolve(context, parts) {
    let module;
    let i = 0;
    const explicit = ['crate', 'self', 'super'].includes(parts[0]);
    if (parts[0] === 'crate') { module = context.root; i++; }
    else if (parts[0] === 'self') { module = context; i++; }
    else if (parts[0] === 'super') {
      module = context;
      while (parts[i] === 'super') { module = module?.parent; i++; }
      if (!module) return { explicit };
    } else module = context.root;
    let found = false;
    for (; i < parts.length; i++) {
      const part = parts[i];
      if (part === '*') return { module, explicit, rest: [] };
      if (module.children.has(part)) {
        module = module.children.get(part);
        if (!module) return { explicit: true };
        found = true;
      } else {
        const imported = module.uses.some(use => (use.parts.alias ?? use.parts.at(-1)) === part);
        if (!found && !module.symbols.has(part) && !imported) return { explicit };
        return { module, explicit, rest: parts.slice(i) };
      }
    }
    return { module, explicit, rest: [] };
  }
  for (const context of contexts) {
    for (const use of context.uses) {
      const result = resolve(context, use.parts);
      if (result.module) {
        edge(`file:${context.file}`, `file:${result.module.file}`, 'rust_use', use.line, 'rust:use');
      } else if (result.explicit) {
        diagnostic('rust_unresolved_use', context, use.line, use.parts.join('::'), 'Internal import could not be resolved from lexical modules.');
      }
    }
  }
  const registered = new Map();
  function findCommand(context, parts, seen = new Set()) {
    const key = `${contexts.indexOf(context)}:${parts.join('::')}`;
    if (seen.has(key)) return null;
    seen.add(key);
    if (parts.length === 1 && context.commands.has(parts[0])) return context.commands.get(parts[0]);
    const imports = context.uses.filter(use => (use.parts.alias ?? use.parts.at(-1)) === parts[0]);
    if (imports.length === 1) {
      const imported = findCommand(context, [...imports[0].parts, ...parts.slice(1)], seen);
      if (imported) return imported;
    } else if (imports.length > 1) return null;
    const result = resolve(context, parts);
    if (result.module && result.rest?.length === 1) {
      if (result.module.commands.has(result.rest[0])) return result.module.commands.get(result.rest[0]);
      const reexported = findCommand(result.module, result.rest, seen);
      if (reexported) return reexported;
    }
    if (parts.length === 1) {
      const candidates = new Set(context.uses.filter(use => use.parts.at(-1) === '*').map(use => findCommand(context, [...use.parts.slice(0, -1), parts[0]], new Set(seen))).filter(Boolean));
      if (candidates.size === 1) return [...candidates][0];
    }
    return null;
  }
  for (const handler of handlers) {
    const command = findCommand(handler.context, handler.parts);
    if (!command) {
      diagnostic('rust_unresolved_command', handler.context, handler.line, handler.parts.join('::'), 'Registered handler has no unambiguous lexical #[tauri::command] implementation.');
      continue;
    }
    const entries = registered.get(command.name) ?? [];
    entries.push({ command, handler });
    registered.set(command.name, entries);
  }
  for (const [name, entries] of registered) {
    const implementations = new Set(entries.map(({ command }) => `${command.context.file}:${command.line}`));
    if (implementations.size !== 1) {
      for (const { handler } of entries) diagnostic('rust_ambiguous_command', handler.context, handler.line, name, 'Registered command name has multiple lexical implementations.');
      continue;
    }
    const { command, handler: firstRegistration } = entries[0];
    const file = command.context.file;
    nodes.push({ id: `command:${name}`, type: 'command', label: name, name, path: file, line: command.line, source: { path: file, line: command.line }, registration: { path: firstRegistration.context.file, line: firstRegistration.line }, provenance: 'rust:tauri-command' });
    edge(`command:${name}`, `file:${file}`, 'implemented_by', command.line, 'rust:tauri-command');
    for (const { handler } of entries) {
      // Same-file registration is already recorded on the node. Its reverse
      // edge would make every colocated handler appear to consume the others.
      if (handler.context.file !== file) edge(`file:${handler.context.file}`, `command:${name}`, 'registers_command', handler.line, 'rust:generate_handler');
    }
  }
  nodes.sort((a, b) => compare(a.id, b.id));
  edges.sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
  diagnostics.sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
  return { nodes, edges, diagnostics };
}
