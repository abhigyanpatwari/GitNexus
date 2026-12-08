import path from 'node:path';

/**
 * An import resolver over in-memory sources, for tests that join the facts of
 * several files. Relative specifiers only, as a file, a `.ts`/`.js` file or a
 * directory index; anything else resolves to nothing, as a package does.
 */
export const resolverFor =
  (sources: Record<string, string>) =>
  (fromFile: string, specifier: string): string[] => {
    if (!specifier.startsWith('.')) return [];
    const base = path.posix.join(path.posix.dirname(fromFile), specifier);
    return Object.keys(sources).filter((file) =>
      [base, `${base}.ts`, `${base}.js`, `${base}/index.ts`].includes(file),
    );
  };
