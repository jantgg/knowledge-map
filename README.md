# knowledge-map

A static, file-level dependency map of a Git repository, built for coding agents: "who imports this file?", "what breaks if I change this command?", answered from a JSON graph instead of repeated `grep`s.

- **Zero dependencies**, Node ≥ 22. Installs nothing and does not touch `package.json`.
- **Writes nothing into your repository by default.** The graph goes to a cache directory outside the checkout.
- **Never executes repository code**: no scripts, hooks, npm, Cargo or compilers. It only reads the files `git ls-files` selects.
- No global config changes, auto-updates, watchers or hooks.
- Output is a small, stable JSON contract (v1, see below).

> Status: **early, but used on real repos**. Supports TypeScript/JavaScript, Python, Rust, Tauri and Markdown. Other languages appear as files, without relations; run `bench` to see what the map covers in your repo.

## Install

Requirements: **Node.js 22 or newer** and **Git**. Nothing else; the package has no dependencies.

**1. Get the CLI.** Either run it on demand with `npx` (nothing installed):

```bash
npx @jantgg/knowledge-map bench
```

or install it once and use the `knowledge-map` command everywhere:

```bash
npm install -g @jantgg/knowledge-map
knowledge-map bench
```

**2. Give it to your agent (optional).** The package ships a skill that tells Claude Code when and how to use the map. Copy it for all your projects:

```bash
mkdir -p ~/.claude/skills/knowledge-map
curl -fsSL https://raw.githubusercontent.com/jantgg/knowledge-map/main/skill/knowledge-map/SKILL.md -o ~/.claude/skills/knowledge-map/SKILL.md
```

or, if you installed it globally, `cp -r "$(npm root -g)/@jantgg/knowledge-map/skill/knowledge-map" ~/.claude/skills/`. For a single project, put it in that repo's `.claude/skills/` instead. Other agents can read the same file as plain instructions.

**3. Use it** from any folder inside a Git checkout:

```bash
knowledge-map bench                       # what would the map understand here? (writes nothing)
knowledge-map build                       # build the graph (into ~/.cache, not your repo)
knowledge-map impact "src/api.ts" --depth all --limit all --paths --code   # everything that depends on it
knowledge-map impact --changed --code     # before committing: what your edits affect and which tests to run
```

With `npx`, write `npx @jantgg/knowledge-map` instead of `knowledge-map`.

**Uninstall:** `npm uninstall -g @jantgg/knowledge-map`, delete `~/.claude/skills/knowledge-map`, and delete the cache at `~/.cache/knowledge-map/`. Nothing else was written anywhere.

## Why this and not graphify?

[graphify](https://github.com/Graphify-Labs/graphify) is the best-known knowledge-graph skill for coding agents, and it does much more: about 40 languages, functions and calls, clustering, an HTML view, and an LLM pass that turns docs, PDFs, images and video into concepts. knowledge-map does one narrow thing: **which file depends on which file**, exactly, with nothing leaving your machine and nothing written into your repo.

| | knowledge-map | graphify (v0.9, per its own docs) |
| --- | --- | --- |
| What it answers | "Who imports this file?", "what breaks if I change it?", "what do my uncommitted changes affect, and which tests should I run?", "why does A depend on B?", Tauri `invoke()` → Rust command | Files, symbols, calls, concepts, communities, paths between nodes |
| How the graph is built | Deterministic static reading of imports; no model involved | tree-sitter for code; an LLM pass for docs, PDFs, images and media unless you run `--code-only` |
| Sends repository content anywhere | **Never.** No network calls, no API keys, no telemetry | Code stays local; docs and media go to your assistant's model or a configured provider (Claude, OpenAI, Gemini, … or local Ollama) for the semantic pass |
| Install | One Node ≥ 22 script, **zero dependencies** | Python 3.11+ package with tree-sitter, NetworkX and optional extras |
| Writes into your repo | **Nothing** by default (cache outside the checkout). `init` is opt-in and writes two small files | `graphify-out/`, plus skill files, agent rules and search hooks when you install it for an agent |
| Changes agent behaviour automatically | No hooks; the agent calls it when the skill says so | Optional hooks before search tool calls and git hooks that rebuild on commit |
| Accuracy you can check | Verified edge by edge: identical to TypeScript's resolver on real repos, identical to CPython's `ast` on 1,446 files | Self-reported coverage benchmarks |
| Output | Small frozen JSON contract (v1), `--paths` answers in 3–6 KB | NetworkX node-link JSON, HTML report, MCP server |

**Pick knowledge-map** when you want impact answers you can trust and audit, on a private or client codebase, without new runtimes, hooks or LLM calls. **Pick graphify** when you want a broad, semantic map of code plus documents and media, and sending docs to a model is acceptable.

### Works with the Markdown you already have

You do not need to rewrite your docs, add front matter or adopt a wiki syntax. Ordinary relative links in your existing `.md` files (`[api](../src/api.ts)`, `[ADR](docs/adr/003.md)`) become `documents` edges. Then:
- `impact src/api.ts` lists the docs that mention the file next to the code that imports it, so an agent knows which docs to update.
- `--code` hides docs when you only want code.
- Docs are read like code: locally, as plain links. Their text is never summarized, embedded or sent anywhere.

### Privacy

- **No network.** The tool makes no HTTP requests, has no telemetry and needs no account or API key.
- **Credentials are never read.** `.env*`, `.npmrc`, `.netrc`, private keys (`*.pem`, `*.key`, `id_rsa`…) and data files named like `secrets.json`, `credentials.yaml` or `service-account.json` are skipped whatever the config says. Code that merely handles secrets (`src/lib/secrets.ts`) is still mapped. `bench` warns when such files are tracked by git.
- **No code execution.** It never runs repository code, package scripts, hooks, npm, Cargo, Python or compilers. It only reads files that `git ls-files` lists.
- **No LLM in the loop.** Nothing is summarized or embedded. The graph holds file paths, content hashes, edge types and line numbers (plus Tauri command names and unresolved import specifiers in diagnostics), never your source text.
- **Nothing in your repo by default.** The graph lives in `~/.cache/knowledge-map/` (or `$KNOWLEDGE_MAP_CACHE`). Delete that folder and no trace is left.
- **Auditable.** Zero dependencies and about 1,400 lines of plain JavaScript you can read in one sitting.

## Is it worth it?

**Short answer:** it is worth installing on medium and large TypeScript or Python repos where agents ask "what depends on this?" before changing shared code. On small repos it is harmless but adds nothing you can measure. It never replaces `grep` for renames or text search.

Everything below comes from two A/B pilots (24 agent runs, details at the end of this section) and from `bench` on real repos.

### What it costs

| Cost | Measured |
| --- | --- |
| Build the graph | 274 ms for 1,649 files and 4,327 edges; about 50 ms for 180 files |
| Answer a query | 0.15 s, including the full transitive closure (115 files, 6 hops) |
| Agent context for the skill | about 2.8 KB of instructions (roughly 700 tokens) per session |
| Answer size with `--paths` | 3 KB for 52 direct importers, 6 KB for 114 transitive dependents |
| Same answers as full JSON | 41 KB and 90 KB, so always use `--paths` in agents |
| Writes into your repo | Nothing, unless you run `init` |

### What it buys, measured

| Question an agent asks | Without the map | With the map | Verdict |
| --- | --- | --- | --- |
| Direct importers, small repo (25 files, 215-file repo) | 100% correct, 11.8 s | 100% correct, 11.3 s | ➖ No difference |
| Direct importers, large repo (52 files, 1,873-file repo) | 100% correct, 19.6 s | 100% correct, 15.6 s, about 3k fewer tokens | ✅ About 20% faster |
| Transitive dependents, small repo (50 files) | Agents wrote their own import-graph script | Same: agents did not trust the old capped output | ➖ No difference |
| Transitive dependents, large repo (114 files, 6 hops) | Agents wrote their own graph script, 38.6 s | One `--depth all` call plus a grep cross-check, 28.8 s, about 3k fewer tokens | ✅ About 25% faster |
| Rename a module and fix every import (13 and 28 files) | grep + sed, `tsc` passes | Agents ignored the map and used grep + sed | ❌ Use grep |
| Accuracy of the map itself | – | 25/25, 50/50, 52/52, 114/114 and 20/20 against TypeScript's own resolver; Python identical to CPython's `ast` on 1,446 files | ✅ Exact for what it covers |

Two caveats:
- Every run, with or without the map, was fully correct. Sonnet-class agents already find consumers well with `grep`. The gain is **time and turns**, not catching files the agent would otherwise miss.
- With two runs per arm these numbers are indications, not statistics. About 50k tokens of every run are fixed agent context, so token savings look small in proportion.

### When it pays off

| Situation | Worth it? | Why |
| --- | --- | --- |
| Thousands of files, questions about impact or transitive dependents | ✅ Yes | The alternative is a hand-written graph script or several grep rounds; the map answers in one call |
| Heavy use of `@/` aliases, barrels, re-exports or `import()` | ✅ Yes | Spelling-dependent grep gets harder; the map resolves them through `tsconfig` |
| Tauri apps (TS `invoke()` to Rust commands) | ✅ Likely | It links both languages, which grep cannot do in one step (not covered by the pilots) |
| Python packages with relative imports and several source roots | ✅ Likely | Same reasoning as aliases (resolution verified, agent speed not piloted) |
| Small repo (a few hundred files) | ➖ Neutral | grep is already cheap; the skill costs about 700 tokens per session |
| Renames, symbol usages, string search | ❌ No | It is file-level only; grep is exact and cheaper |
| HTTP calls, SQL, shell scripts, other languages | ❌ No | Not modelled; `bench` tells you what is covered |

Rule of thumb: run `bench`. If it resolves most internal imports and the repo has more than about 1,000 code files, give the skill to your agents. Otherwise skip it.

### Pilot details

Both pilots used Claude Sonnet subagents in disposable clones, 3 tasks × 2 arms × 2 runs. **A** had no map; **B** had the skill and a prebuilt graph. Ground truth was TypeScript's own module resolution, and `tsc` for the rename task.

**Pilot 1: a small Next.js + API monorepo** (215 files, `@/` aliases). It used the older `impact --depth 3 --limit 80` output.

| Task | Arm | Correct (recall / precision) | Tokens (avg) | Tool calls (avg) | Time (avg) | Used the map |
| --- | --- | --- | --- | --- | --- | --- |
| Direct importers of `lib/hooks.ts` (25, all via `@/`) | A | 100% / 100% | 61.0k | 3.5 | 11.8 s | – |
| | B | 100% / 100% | 62.0k | 2.0 | 11.3 s | 2/2 |
| Transitive dependents of `services/access.ts` (50) | A | 100% / 100% | 61.7k | 3.5 | 24.4 s | – |
| | B | 100% / 100% | 62.0k | 4.5 | 22.2 s | 0/2 (wrote own script) |
| Rename a hook used in 13 files, `tsc` must pass | A | 13/13 files, `tsc` OK | 57.2k | 3.0 | 13.4 s | – |
| | B | 13/13 files, `tsc` OK | 56.0k | 4.0 | 14.5 s | 0/2 (grep + sed) |

Agents distrusted the depth and result caps and rebuilt the graph themselves. That led to `--depth all`, `--limit all`, full counts, `--paths` and `--code`.

**Pilot 2: a large production Next.js app** (1,873 files, 1,649 mapped, `@/` aliases everywhere). It used the new `--depth all --limit all --paths --code` output.

| Task | Arm | Correct (recall / precision) | Tokens (avg) | Tool calls (avg) | Time (avg) | Used the map |
| --- | --- | --- | --- | --- | --- | --- |
| Direct importers of the central CMS mapper (52, incl. dynamic `import()`) | A | 100% / 100% | 58.8k | 1.5 | 19.6 s | – |
| | B | 100% / 100% | 55.3k | 3.0 | 15.6 s | 2/2 |
| Transitive dependents of a schema mapper (114, up to 6 hops) | A | 100% / 100% | 63.0k | 4.0 | 38.6 s | – (wrote own graph script) |
| | B | 100% / 100% | 60.1k | 4.5 | 28.8 s | 2/2 |
| Rename the cache config module (20 importers + 2 `vi.mock`), `tsc` must pass | A | 28/28 files, `tsc` OK | 56.0k | 3.0 | 29.6 s | – |
| | B | 28/28 files, `tsc` OK | 58.0k | 4.5 | 32.6 s | 0/2 (grep + sed) |

This time the agents trusted the full closure (`reached: 115`) and only cross-checked it with grep.

## Commands

| Command | What it does | Writes |
| --- | --- | --- |
| `build` | Builds the graph and reports nodes, edges, adapters and diagnostics | The graph only (cache, or `.knowledge-map/cache/` when installed) |
| `validate` | Fails if the code or `HEAD` changed since the last build | Nothing |
| `query <text>` | Finds nodes by ID, label or path (exact matches first) | Nothing |
| `impact <path or command>` | Walks consumers breadth-first, up to `--depth` (0–3 or `all`) hops. Always reports the full `reached` count; `--paths` prints just the files grouped by hop | Nothing |
| `impact --changed [--base <ref>]` | What depends on the files you changed: the working tree and untracked files against `HEAD`, or everything since the merge base with `<ref>`. The graph is rebuilt in memory, so renames and new files count, and deleted files still reach the files that import them. Returns `changed`, `affected` code and the `tests` to run (all depths unless `--depth` is given) | Nothing |
| `path <from> <to>` | Shortest chain of imports between two files, with the line of each import. Tries the reverse direction when `from` does not depend on `to` | Nothing |
| `where` | Prints the mode and where the graph lives | Nothing |
| `detect` | Prints the config and adapters that would be used | Nothing |
| `bench` | Quality report: build time, import resolution, non-relative imports that match no file and no declared dependency (unknown aliases, workspace packages), isolated files, languages no adapter can see, tracked files that look like credentials, headroom against the limits, hints | Nothing (builds in memory) |
| `init` | Opt-in to installed mode (see below) and prints the `bench` report | `.knowledge-map/config.json` and `.knowledge-map/.gitignore` |

Options: `--root <checkout>` (default: `git rev-parse --show-toplevel`), `--out <graph.json>`, `--limit 1..80|all`, `--depth 0..3|all`, `--paths` (just the files, grouped by hop), `--code` (impact and path ignore Markdown links), `--changed`, `--base <ref>`. All output is JSON.

## Modes

| Mode | When | Config | Graph location | Writes into the repo |
| --- | --- | --- | --- | --- |
| **zero-config** (default) | No config in the repo | Defaults + detected adapters | `$KNOWLEDGE_MAP_CACHE` or `${XDG_CACHE_HOME:-~/.cache}/knowledge-map/<sha256(realpath)[:16]>/graph.json` | **No** |
| **installed** | `.knowledge-map/config.json` exists (created by `init`) | The versioned config | `.knowledge-map/cache/graph.json` (ignored by `.knowledge-map/.gitignore`) | Only that derived graph |
| `--out` | Whenever it is passed | The mode's config | That path | Only if the path is inside |

In zero-config mode, symlinks, binary files and files over 2 MiB are skipped with a `skipped-*` diagnostic. In installed mode they are errors, so `init` excludes the ones it finds by literal path.

### `init`

Use it when a team wants a shared, versioned config, for example to narrow `include`/`exclude`. It writes:

- `.knowledge-map/config.json`: the defaults zero-config would use today, with the detected adapters written out explicitly.
- `.knowledge-map/.gitignore`: ignores `cache/`, so the root `.gitignore` is never touched.

The config freezes `adapters` and `extensions`; adapters added in later versions (such as `python`) must be added to it by hand. It refuses to overwrite an existing config and checks that the new config loads; if it does not, it removes what it wrote. It does not build the graph. Commit both files, then run `build`.

## Adapters

| Name | What it reads | Detected when |
| --- | --- | --- |
| `typescript` | Static imports, re-exports and literal `import()` in TS/JS: relative paths with extension and `index` resolution, plus `paths` and `baseUrl` aliases from `tsconfig.json`, `jsconfig.json` or variants such as `tsconfig.app.json` (nearest config per file, local `extends`, JSONC) | There are `.[cm]?[jt]sx?` files |
| `rust` | `mod`, `#[path]` and resolvable internal `use` | There are `.rs` files |
| `tauri` | `invoke("x")` → `command:x` → the `#[tauri::command]` registered in `generate_handler!` | `rust`, and `tauri =` in a `Cargo.toml` or a `tauri.conf.json` exists |
| `documentation` | Local Markdown links | There are `.md` files |
| `python` | `import a.b`, `from .x import y` (relative levels, multi-line, `\` continuations, `;`, one-line `if x: import y`, imports inside functions and `TYPE_CHECKING`). Each file's source root is its first ancestor without `__init__.py`. Lookup order: the file's own root, then ancestor folders outside any package (when the name is a package there), then the repo root and `src/`, then other roots only for package directories; several matches there are reported as `ambiguous-import`. `from pkg import sub` points at `pkg/sub.py` when it exists | There are `.py` files |

`tauri` is not a separate reader: it switches the TS and Rust readers into command mode. Without it, a stray `invoke()` produces no edges or diagnostics.

Not covered (yet): workspace package imports (`@scope/pkg` resolved via the package manager), `require()`, computed specifiers, Python `importlib`/`__import__`, `sys.path` tweaks and editable installs, and languages other than the above. Like Python itself, a module in the importing file's own root (or at the repo root or `src/`) shadows a stdlib module of the same name; loose modules in other folders never do. A missing edge does not prove there is no impact.

## Graph contract v1

`graph.json` contains:

- `schemaVersion: 1`, `generatedAt`, `sourceSha`, `sourceFingerprint`
- `sourceFiles[{path, sha256}]`
- `coverage{adapters, scope, files, diagnostics}`
- `nodes[{id, label, type, path, source{path,line}, provenance}]`
- `edges[{source (consumer), target (dependency), type, line, provenance}]`
- `diagnostics[]`

Limits are 8 MiB, 5000 nodes and 20000 edges. Field names are frozen for v1, including the mixed `code`/`type` keys in diagnostics (TS uses `code`, Rust uses `type`); changing them requires bumping `schemaVersion`.

## Agent skill

`skill/knowledge-map/SKILL.md` is a ready-made skill telling an agent when and how to use the CLI. Copy it into your agent's skills folder.

## Tested

- `npm test`: 63 tests covering the core, the TS/Python/Rust/Tauri readers, tsconfig aliases, zero-config, `init`, `bench`, `path`, `impact --changed` and credential skipping.
- Python reader vs CPython's own `ast`: identical import statements (line, level, module, names) on all 1446 files of the Python 3.9 standard library and its bundled packages. On the 682-file stdlib as a repo: 2771 edges, 100% of internal imports resolved, about 0.2 s.
- Real repos:
  - A Next.js + API monorepo with `@/` aliases (180 files): 552 edges, 97.6% of internal imports resolved, about 50 ms.
  - A Tauri app (about 1800 files): 99.8% resolved, about 0.5 s.
  - [full-stack-fastapi-template](https://github.com/fastapi/full-stack-fastapi-template) (FastAPI backend + React/TS frontend, 180 files): 375 imports, 100% resolved, about 45 ms. The 79 Python edges match an independent `ast`-based resolver: 75 of 75 checked, plus one file using Python 3.14 syntax that the 3.9 oracle cannot parse.

## Contributing

Issues and pull requests are welcome; every change is reviewed by the maintainer before it lands on `main`. Changes must keep the core promises: zero runtime dependencies, no network, no execution of repository code, and nothing written into the repository by default. Run `npm test` before opening a pull request. Security issues go through private reporting, see [SECURITY.md](SECURITY.md). Release notes live in [CHANGELOG.md](CHANGELOG.md).

## License

[AGPL-3.0-only](LICENSE). You can use it freely on any repository; the graphs it produces are yours. If you modify it and offer it to others, including over a network, you must share your changes under the same license.
