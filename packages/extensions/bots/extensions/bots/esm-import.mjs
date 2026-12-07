// Native ESM dynamic-import seam loaded via Node's createRequire() so jiti/vm-evaluated
// TypeScript extensions can run real `import(url)` with `?t=<mtimeMs>` cache-busting without
// hitting ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING or vm experimental warnings.
export function nativeEsmImport(url) {
  return import(url);
}
