/**
 * #3913 — imported validators barrier only when the provider resolves a helper
 * whose body harvests a proven alphabet (directory index included). Proto-only
 * string compares never harvest an alphabet, so the finding stays.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../../src/core/ingestion/pipeline.js';
import { createTempDirPool } from '../../helpers/temp-dir-pool.js';

const directories = createTempDirPool('gn-barrier-imports-');

const app = `import { exec } from 'child_process';
import { isValidKey } from './guards';

export function run(req: any) {
  if (!isValidKey(req.body)) return;
  exec(req.body);
}
`;

const protoOnly = `export function isValidKey(key: string) {
  return key !== '__proto__' && key !== 'constructor';
}
`;

const genuine = `export function isValidKey(key: string) {
  return /^[a-z0-9._-]+(?![\\s\\S])/i.test(key);
}
`;

describe('barrier guards resolve imported helpers via the provider (#3913)', () => {
  it.each([
    // No alphabet → no barrier (not name-heuristic / not proto-exclusion).
    ['flat helper without alphabet', 'guards.ts', protoOnly, 1],
    ['directory-index helper without alphabet', 'guards/index.ts', protoOnly, 1],
    ['directory-index alphabet-proven validator', 'guards/index.ts', genuine, 0],
  ])('%s yields the expected TAINTED count', async (_label, helperPath, helper, count) => {
    const repo = directories.dir();
    fs.mkdirSync(path.join(repo, path.dirname(helperPath)), { recursive: true });
    fs.writeFileSync(path.join(repo, 'app.ts'), app);
    fs.writeFileSync(path.join(repo, helperPath), helper);
    const result = await runPipelineFromRepo(repo, () => {}, { pdg: true });
    const tainted = [...result.graph.iterRelationships()].filter((e) => e.type === 'TAINTED');
    expect(tainted).toHaveLength(count);
  });
});
