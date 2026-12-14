// Adapter names are part of config/coverage. `tauri` is not a separate reader:
// it switches the TypeScript and Rust readers into invoke()/#[tauri::command] mode.
export const ADAPTERS = ['typescript', 'rust', 'tauri', 'documentation', 'python'];

const TS = /\.(?:[cm]?[jt]sx?)$/;

/** Zero-config detection from the selected files only; no IO, no package
 * manager, no execution. Order is stable so coverage stays deterministic. */
export function detectAdapters(files) {
  const paths = [...files.keys()];
  const found = new Set();
  if (paths.some(p => TS.test(p))) found.add('typescript');
  if (paths.some(p => p.endsWith('.rs'))) found.add('rust');
  const cargoUsesTauri = paths.some(p => /(^|\/)Cargo\.toml$/.test(p) && /^\s*tauri\s*=/m.test(files.get(p)));
  if (found.has('rust') && (cargoUsesTauri || paths.some(p => /(^|\/)tauri\.conf\.json5?$/.test(p)))) found.add('tauri');
  if (paths.some(p => p.endsWith('.md'))) found.add('documentation');
  if (paths.some(p => p.endsWith('.py'))) found.add('python');
  return ADAPTERS.filter(a => found.has(a));
}
