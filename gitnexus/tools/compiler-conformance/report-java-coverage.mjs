// Convert Java conformance V8 counters with the same AST mapper as Vitest.
// The per-source report supplements Vitest's line and branch inventory in CI.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeScriptCovs } from '@bcoe/v8-coverage';
import remap from 'ast-v8-to-istanbul';
import { parseAstAsync } from 'vitest/node';
import { gitExecutable } from '../../../.github/scripts/git-executable.cjs';

const [rawDirectory, output] = process.argv.slice(2);
const changed = execFileSync(
  gitExecutable,
  ['diff', '--name-only', '--relative', '--diff-filter=AMRT', '-z', 'HEAD^1', 'HEAD', '--', 'src'],
  { encoding: 'utf8' },
).split('\0');
const scripts = new Map();
for (const source of changed) {
  if (!source.endsWith('.ts') || source.endsWith('.d.ts')) continue;
  const compiled = path.resolve('dist', source.slice(4, -3) + '.js');
  scripts.set(pathToFileURL(compiled).href, { source, compiled, records: [] });
}

if (scripts.size) {
  for (const file of readdirSync(rawDirectory)) {
    if (!file.endsWith('.json')) continue;
    const { result } = JSON.parse(readFileSync(path.join(rawDirectory, file), 'utf8'));
    for (const script of result) scripts.get(script.url)?.records.push(script);
  }
}

// Modules are remapped independently; Promise.all keeps the report in diff order.
const entries = await Promise.all(
  Array.from(scripts.values(), async ({ source, compiled, records }) => {
    if (!records.length) return null;
    const code = readFileSync(compiled, 'utf8');
    // The package build writes this specifier after tsc emits the source maps.
    // Skip the whole module because rewritten offsets can point to a different
    // branch outcome on the same line.
    const sharedDirectory = path
      .relative(path.dirname(compiled), path.resolve('dist/_shared'))
      .split(path.sep)
      .join('/');
    if (code.includes(`'${sharedDirectory}/index.js'`)) return null;
    const sourceMap = JSON.parse(readFileSync(compiled + '.map', 'utf8'));
    const data = await remap({
      code,
      sourceMap,
      ast: await parseAstAsync(code),
      coverage: mergeScriptCovs(records),
    });
    const evidence = data[path.resolve(source)];
    if (!evidence) throw new Error(`Missing remapped Java coverage for ${source}`);
    const { statementMap, s, branchMap, b } = evidence;
    return [source, { statementMap, s, branchMap, b }];
  }),
);
const report = Object.fromEntries(entries.filter(Boolean));
mkdirSync(path.dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report) + '\n');
