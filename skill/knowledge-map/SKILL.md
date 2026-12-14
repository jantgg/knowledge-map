---
name: knowledge-map
description: Find files, commands and their consumers in a repository with a static dependency map (TypeScript/JavaScript incl. tsconfig aliases, Python, Rust, Tauri, Markdown) before editing code that crosses modules. Read-only; does not write into the repository.
---

# Repository dependency map

Run from any folder inside the checkout. `knowledge-map` is this package's CLI (`npx @jantgg/knowledge-map` if it is not installed).

## Build and check

```bash
knowledge-map build      # builds the graph
knowledge-map validate   # fails if the code or HEAD changed since the build
knowledge-map where      # where the graph is and in which mode
knowledge-map bench      # what the map covers here (read-only)
```

Without a config in the repo, the graph goes to `~/.cache/knowledge-map/<hash>/graph.json` and the repository is not modified. If `.knowledge-map/config.json` exists (installed mode), that config is used and the graph goes to `.knowledge-map/cache/graph.json`, which Git ignores.

Do not run `knowledge-map init` unless the user asks for it: it is the only command that writes into the repository (it creates `.knowledge-map/`).

Before citing results after editing, switching branches or pulling commits, run `build` and `validate` again.

## Query

```bash
knowledge-map impact "src/api.ts" --depth 1 --limit all --paths --code     # direct importers (code only)
knowledge-map impact "src/api.ts" --depth all --limit all --paths --code   # all code that depends on it, at any depth
knowledge-map query "src/api.ts" --limit 12                         # find a node by ID, name or path
knowledge-map path "src/app/page.tsx" "src/api.ts" --code           # why does one file depend on the other?
knowledge-map impact --changed --code                               # before committing: what your edits affect and which tests to run
knowledge-map impact --changed --base main --code                   # same, for everything on this branch
```

- `impact` follows consumers: every edge points from consumer to dependency. `--depth all` walks to the fixed point.
- `--code` ignores Markdown links, so docs that mention a file do not appear as its dependents. Drop it when you also want the docs to update.
- `--paths` prints only the answer, `{reached, truncated, byDistance, paths: {hop: [files]}}`, which costs far fewer tokens than the full nodes and edges.
- `reached` is the complete count even when `truncated` is true. With `--limit all` nothing is dropped below 5000 nodes, so you do not need to recompute the closure yourself.
- `query` searches by ID, name or path (exact first, then partial).
- `path` returns the shortest import chain with the line of each import, in whichever direction exists.
- `impact --changed` rebuilds the graph in memory, so it needs no `build` first. It returns `changed`, `affected` (code) and `tests`; run those tests after editing.

Always open the cited code to confirm the answer.

## Limits

A conservative lexical reader:
- **What it reads:** files, relative and tsconfig-aliased TS/JS imports, Python `import`/`from` imports, Rust `mod`/`use`, `invoke("x")` ↔ `#[tauri::command]` and local Markdown links.
- **What it is not:** a call graph. Workspace packages, `require()`, computed or `importlib` imports, macros and `cfg` may be missing.
- **Other languages** (Go, SQL, shell…) appear as files at most; `bench` lists them.

A missing edge does not prove there is no impact.
