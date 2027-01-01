import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatCompactQuery } from '../../dist/cli/compact-query.js';
import { toDisplayLine } from '../../dist/mcp/local/line-display.js';

const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));

// Use the same backend and formatter, with first-seen order as the acquisition control.
async function acquire(query) {
  const { LocalBackend } = await import('../../dist/mcp/local/local-backend.js');
  const backend = new LocalBackend();
  try {
    await backend.init();
    const { root, result } = await backend.queryCompact({
      repo: process.cwd(),
      search_query: query,
    });
    const { compactCandidates, ...stock } = result;
    if (!compactCandidates || result.error || result.partial) throw new Error('Incomplete search');
    const { filePaths, mergedFilePaths, symbols, exactSymbols } = compactCandidates;
    const definitions = [
      ...(stock.definitions ?? []),
      ...[...filePaths, ...mergedFilePaths].map((filePath) => ({ filePath })),
      ...[...symbols, ...exactSymbols].map((hit) => ({
        ...hit,
        startLine: toDisplayLine(hit.startLine),
      })),
    ];
    // As in the CLI, write to fd 1 because the native backend can capture process.stdout.
    writeFileSync(1, formatCompactQuery({ ...stock, definitions }, root, 5) + '\n');
  } finally {
    await backend.disconnect();
  }
}

function measure(cwd, args) {
  const start = performance.now();
  const text = execFileSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trimEnd();
  return { text, ms: performance.now() - start };
}

function replay({ name, directory }, cwd, query, reference) {
  const args = [cli, 'query', query, '--repo', cwd];
  const stock = measure(cwd, args);
  const result = JSON.parse(stock.text);
  if (result.partial || result.error || result.compactCandidates) throw new Error(stock.text);
  const start = performance.now();
  const text = formatCompactQuery(result, cwd, 5, cwd);
  const display = { text, ms: stock.ms + performance.now() - start };
  const acquisition = measure(cwd, [fileURLToPath(import.meta.url), '--acquire', query]);
  const ranked = measure(cwd, [...args, '--compact']);
  const one = measure(cwd, [...args, '--compact', '-l', '1']);
  // These two frozen subtrees have no spaces in paths. Keep diagnostics in the
  // byte measurements but compare only the pointers rooted in each subtree.
  const pointers = (row) =>
    row.text
      .split(/\r?\n/)
      .map((line) => line.replaceAll('\\', '/'))
      .filter((line) => line.startsWith(directory + '/'));
  if (pointers(one).length !== 1 || pointers(one)[0] !== pointers(ranked)[0]) {
    throw new Error('Display limit changed the first pointer for ' + query);
  }
  const hits = [...result.process_symbols, ...result.definitions];
  const stockPaths = [...new Set(hits.map((hit) => hit.filePath).filter(Boolean))].slice(0, 5);
  for (const [mode, row] of Object.entries({ stock, display, acquisition, ranked, one })) {
    const paths =
      mode === 'stock'
        ? stockPaths
        : pointers(row).map((line) => line.split(' ')[0].replace(/:\d+$/, ''));
    if (mode === 'display' && JSON.stringify(paths) !== JSON.stringify(stockPaths)) {
      throw new Error('Display changed stock paths for ' + query);
    }
    if (!paths.length || paths.length > 5 || paths.length !== new Set(paths).size) {
      throw new Error('Unexpected file count in ' + mode + ' for ' + query);
    }
    console.log(
      JSON.stringify({
        name,
        query,
        mode,
        rank: paths.indexOf(reference) + 1,
        ms: Math.round(row.ms),
        bytes: Buffer.byteLength(row.text),
        paths,
      }),
    );
  }
}

if (process.argv[2] === '--acquire') {
  await acquire(process.argv[3]);
} else {
  const roots = process.argv.slice(2);
  if (roots.length !== cases.length) throw new Error('Pass the Express and Flask fixture roots');
  for (const [i, fixture] of cases.entries()) {
    for (const pair of fixture.cases) replay(fixture, path.resolve(roots[i]), ...pair);
  }
}
