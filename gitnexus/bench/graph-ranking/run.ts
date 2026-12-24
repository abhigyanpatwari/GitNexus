import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { executeParameterized, pinRepo } from '../../src/core/lbug/pool-adapter.js';
import { searchFTSFromLbug } from '../../src/core/search/bm25-index.js';
import { evaluate } from './rules.js';

const fixtures = JSON.parse(await readFile(new URL('./cases.json', import.meta.url), 'utf8'));
const backend = new LocalBackend();

async function readsUntilMatch(root: string, files: string[], reference: string) {
  let reads = 0;
  for (const file of files) {
    const resolved = await realpath(path.resolve(root, file));
    const relative = path.relative(root, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('File outside snapshot');
    await readFile(resolved);
    reads++;
    if (file === reference) break;
  }
  return reads;
}

async function replay(
  name: string,
  entries: string[],
  query: string,
  reference: string,
  branch?: string,
) {
  const selected = await backend.selectToolRepository('bench-' + name, branch);
  const start = performance.now();
  const result = await backend.callTool('query', {
    repo: selected.repoPath,
    branch,
    search_query: query,
  });
  if (result.error || result.partial) throw new Error('Incomplete stock query');
  const db = selected.lbugPath;
  const release = pinRepo(db);
  try {
    const hits = await searchFTSFromLbug(query, 50, db);
    if (!hits.ftsAvailable || hits.nonBenignErrors?.length || hits.missingIndexes?.length)
      throw new Error('Incomplete FTS window');
    const lexical = hits.results.map((row) => row.filePath);
    const stock = [...result.process_symbols, ...result.definitions]
      .map((row) => row.filePath)
      .filter(Boolean);
    const direct = [...new Set([...stock, ...lexical])];
    const retrieval = performance.now() - start;
    for (const mode of ['direct', 'base', 'imports', 'both']) {
      const flags = {
        base: mode === 'base' || mode === 'both',
        imports: mode === 'imports' || mode === 'both',
      };
      const before = performance.now();
      const files = await evaluate(
        db,
        { query, entries, lexical, direct },
        flags,
        executeParameterized,
      );
      const ms = Number((retrieval + performance.now() - before).toFixed(2));
      const reads = await readsUntilMatch(selected.repoPath, files, reference);
      console.log(
        JSON.stringify({ name, query, mode, rank: files.indexOf(reference) + 1, ms, reads, files }),
      );
    }
  } finally {
    release();
  }
}

try {
  await backend.init();
  for (const fixture of fixtures) {
    for (const [query, reference] of fixture.cases) {
      await replay(fixture.name, fixture.entries, query, reference, fixture.branch);
    }
  }
} finally {
  await backend.disconnect();
}
