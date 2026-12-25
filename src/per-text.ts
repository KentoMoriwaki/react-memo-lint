import type { Context } from "@oxlint/plugins";

/**
 * Share one result between the rules of a file. Keyed by the current text, so
 * an editor's unsaved changes are analyzed again.
 */
export function perText<T>(compute: (filename: string, text: string, context: Context) => T) {
  const cache = new Map<string, { text: string; result: T }>();
  return (context: Context) => {
    const { filename, sourceCode } = context;
    const { text } = sourceCode;
    const entry = cache.get(filename);
    if (entry?.text === text) return entry.result;
    const result = compute(filename, text, context);
    cache.delete(filename);
    cache.set(filename, { text, result });
    if (cache.size > 10) cache.delete(cache.keys().next().value!);
    return result;
  };
}
