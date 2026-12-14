# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/). The graph format has its own version (`schemaVersion`, currently 1), which only changes when a field changes.

## [0.1.0] - 2026-12-14

First public release.

### Commands
- `build`, `validate`, `where` and `detect`.
- `query <text>` finds nodes by ID, name or path.
- `impact <path>` lists every file that depends on a path. It takes `--depth 0..3|all` and `--limit 1..80|all`, always reports the full `reached` count, prints compact `--paths` output, and with `--code` ignores Markdown links.
- `impact --changed [--base <ref>]` reports what your uncommitted changes (or the changes on your branch) affect. It splits the result into code and tests, rebuilds the graph in memory, and counts renamed and deleted files.
- `path <from> <to>` prints the shortest import chain between two files, with the line of each import.
- `bench` is a read-only report: build time, import resolution, unknown aliases, isolated files, uncovered languages, credential-looking tracked files and headroom against the limits.
- `init` is an opt-in installed mode that writes `.knowledge-map/config.json` and a local `.gitignore`.

### Languages
- **TypeScript and JavaScript:** relative imports, re-exports and literal `import()`. Aliases come from `paths` and `baseUrl` in `tsconfig.json`, `jsconfig.json` or variants such as `tsconfig.app.json`.
- **Python:** absolute and relative imports, with source roots detected per file.
- **Rust:** `mod`, `#[path]` and internal `use`.
- **Tauri:** links `invoke("x")` calls to `#[tauri::command]` handlers.
- **Markdown:** local links, which work with existing docs as they are.

### Privacy and safety
- No network, no telemetry, no LLM and no execution of repository code.
- By default nothing is written into the repository; the graph goes to `~/.cache/knowledge-map/`.
- Credential-looking files are never read: `.env*`, `.npmrc`, private keys, and data files such as `secrets.json`.

[0.1.0]: https://github.com/jantgg/knowledge-map/releases/tag/v0.1.0
