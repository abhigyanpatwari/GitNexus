import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
const cli = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));

// Run acquisition alone in a fresh process too. Use the same query and
// supplemental reads, but retain first-seen order across sources.
async function acquire(repo, query) {
  const { LocalBackend } = await import('../../dist/mcp/local/local-backend.js');
  const { supplement } = await import('../../dist/cli/expanded-query.js');
  const { stockPointers, rankFiles } = await import('../../dist/cli/expanded-files.js');
  const backend = new LocalBackend();
  try {
    await backend.init();
    const selected = await backend.selectToolRepository(repo);
    const result = await backend.callTool('query', {
      repo: selected.repoPath,
      search_query: query,
    });
    const extra = await supplement(selected, query);
    if (!extra || result.error || result.partial) throw new Error('Incomplete query');
    const { processes, process_symbols, definitions, ...metadata } = result;
    const files = rankFiles(query, { stock: stockPointers(result), ...extra }, 5, false);
    process.stdout.write(JSON.stringify({ ...metadata, files }) + '\n');
  } finally {
    await backend.disconnect();
  }
}

function measure(args) {
  const start = performance.now();
  const line = execFileSync(process.execPath, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
    .trim()
    .split('\n')
    .at(-1);
  const ms = performance.now() - start;
  const result = JSON.parse(line);
  if (result.partial || result.error) throw new Error(line);
  const pointers = result.files ?? [...result.process_symbols, ...result.definitions];
  const paths = [...new Set(pointers.map((row) => row.filePath).filter(Boolean))].slice(0, 5);
  return { paths, ms, bytes: Buffer.byteLength(line), pointers };
}

function replay(name, query, reference) {
  const repo = 'bench-' + name;
  const args = [cli, 'query', query, '--repo', repo];
  const stock = measure(args);
  const start = performance.now();
  const text = stock.paths
    .map((path) => {
      const row = stock.pointers.find((r) => r.filePath === path);
      return path + (row.startLine ? ':' + row.startLine : '') + (row.name ? ' ' + row.name : '');
    })
    .join('\n');
  const display = {
    paths: stock.paths,
    ms: stock.ms + performance.now() - start,
    bytes: Buffer.byteLength(text),
  };
  const acquisition = measure([fileURLToPath(import.meta.url), '--acquire', repo, query]);
  const ranked = measure([...args, '--expand-files']);
  const one = measure([...args, '--expand-files', '-l', '1']);
  if (one.paths[0] !== ranked.paths[0]) throw new Error('Display limit changed ranking');
  for (const [mode, row] of Object.entries({ stock, display, acquisition, ranked, one })) {
    console.log(
      JSON.stringify({
        name,
        query,
        mode,
        rank: row.paths.indexOf(reference) + 1,
        ms: Math.round(row.ms),
        bytes: row.bytes,
        paths: row.paths,
      }),
    );
  }
}

if (process.argv[2] === '--acquire') await acquire(...process.argv.slice(3));
else for (const fixture of cases) for (const pair of fixture.cases) replay(fixture.name, ...pair);
