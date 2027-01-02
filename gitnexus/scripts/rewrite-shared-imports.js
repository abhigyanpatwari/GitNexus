import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { decode, encode } from '@jridgewell/sourcemap-codec';

const packageName = 'gitnexus-shared';
const sharedImport =
  /(?:\bfrom\s+|\bimport\(\s*)(["'])gitnexus-shared(\/scope-resolution\/[\w-]+\.js)?\1/g;

// Only the contents of the quoted specifier change. Adjust each generated
// column after it, preserving every TypeScript source position and name.
function rewriteMap(file, original, updated, starts) {
  const mapPath = file + '.map';
  const map = JSON.parse(readFileSync(mapPath, 'utf8'));
  const mappings = decode(map.mappings);
  // Work right to left so later offsets still refer to the original line.
  for (let index = starts.length; index > 0; index--) {
    const { start, length } = starts[index - 1];
    const prefix = original.slice(0, start);
    const line = prefix.split('\n').length - 1;
    const column = start - prefix.lastIndexOf('\n') - 1;
    for (const segment of mappings[line] ?? []) {
      if (segment[0] >= column + packageName.length) segment[0] += length - packageName.length;
      else if (segment[0] > column) segment[0] = column;
    }
  }
  map.mappings = encode(mappings);
  map.x_gitnexus_generated_sha256 = createHash('sha256').update(updated).digest('hex');
  writeFileSync(mapPath, JSON.stringify(map));
}

export function rewriteSharedImports(file, specifier, sourceMaps) {
  const original = readFileSync(file, 'utf8');
  const starts = [];
  const directory = specifier.slice(0, specifier.lastIndexOf('/'));
  const updated = original.replaceAll(sharedImport, (match, quote, subpath, offset) => {
    const start = match.indexOf(packageName);
    const target = subpath ? directory : specifier;
    starts.push({ start: offset + start, length: target.length });
    return match.slice(0, start) + target + (subpath ?? '') + quote;
  });
  if (!starts.length) return false;
  // The compiler links a map from the last line of each mapped output.
  const emitted = original.trimEnd();
  if (sourceMaps && emitted.startsWith('//# sourceMappingURL=', emitted.lastIndexOf('\n') + 1))
    rewriteMap(file, original, updated, starts);
  writeFileSync(file, updated);
  return true;
}

// A copied tsc map still describes sources relative to its original directory.
export function relocateSharedSourceMap(original, copy) {
  const map = JSON.parse(readFileSync(copy, 'utf8'));
  const sourceRoot = path.resolve(path.dirname(original), map.sourceRoot ?? '');
  map.sources = map.sources.map((name) =>
    path.relative(path.dirname(copy), path.resolve(sourceRoot, name)).split(path.sep).join('/'),
  );
  delete map.sourceRoot;
  writeFileSync(copy, JSON.stringify(map));
}
