import { csharpProvider } from '../../../../dist/core/ingestion/languages/csharp.js';
import { extractParsedFile } from '../../../../dist/core/ingestion/scope-extractor-bridge.js';

/** These fixtures put each method and its constructor calls on a single line. */
export function capturedConstructors(source: string, file: string) {
  const parsed = extractParsedFile(csharpProvider, source, file);
  if (!parsed) throw new Error(`Could not parse ${file}`);
  const lines = source.split('\n');
  return (method: string, callee?: string) => {
    const line = lines.findIndex((text) => text.includes(` ${method}(`)) + 1;
    const site = parsed.referenceSites.find(
      (ref) =>
        ref.callForm === 'constructor' &&
        ref.atRange.startLine === line &&
        (callee === undefined || ref.name === callee),
    );
    if (!site) throw new Error(`Missing constructor in ${file} at ${method}`);
    return site;
  };
}
