import { compareCodeUnits } from '../../../src/lib/utils.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { rangesOverlap } from 'gitnexus-shared';
import { expect, it } from 'vitest';
import { phpProvider } from '../../../src/core/ingestion/languages/php.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import { decodeReceiverChain } from '../../../src/core/ingestion/utils/receiver-chain-codec.js';
import {
  loadParsedFilesForPaths,
  persistParsedFileChunk,
} from '../../../src/storage/parsedfile-store.js';
import { createTempDirPool } from '../../helpers/temp-dir-pool.js';
import { FIXTURES, getRelationships, runPipelineFromRepo } from './helpers.js';

const stores = createTempDirPool('php-index-operands-');

it('rejects invalid native array offsets while preserving ArrayAccess calls', async () => {
  const result = await runPipelineFromRepo(path.join(FIXTURES, 'php-index-operands'), () => {});
  const callers = getRelationships(result, 'CALLS')
    .filter((edge) => edge.rel.targetId === 'Method:main.php:User.save#0')
    .map((edge) => edge.source)
    .sort(compareCodeUnits);
  expect(callers).toEqual([
    'replaceByCall',
    'replaceByConstructor',
    'replaceByNestedCall',
    'validCustom',
    'validKey',
    'validNested',
    'validReassigned',
  ]);
}, 60_000);

it('retains the native-array refusal across a parse shard, including a literal receiver', async () => {
  const file = 'main.php';
  const source = await readFile(path.join(FIXTURES, 'php-index-operands', file), 'utf8');
  const parsed = extractParsedFile(phpProvider, source, file);
  const storage = stores.dir();
  await persistParsedFileChunk(storage, 'offsets', [parsed]);
  const reloaded = (await loadParsedFilesForPaths(storage, new Set([file]))).get(file);

  const refused = reloaded.referenceSites.filter((site) => {
    if (site.kind !== 'call' || site.name !== 'save') return false;
    const chain = decodeReceiverChain(site.receiverChain);
    return chain?.steps.some((step) => step.kind === 'index' && step.operand?.kind === 'rejected');
  });
  const callers = reloaded.localDefs.filter((def) => {
    const range = def.declarationRange;
    return (
      def.type === 'Function' && range && refused.some((site) => rangesOverlap(range, site.atRange))
    );
  });
  expect(callers.map((def) => def.qualifiedName).sort(compareCodeUnits)).toEqual([
    'badArray',
    'badDirect',
    'badDisplay',
    'badFirst',
    'badInner',
    'badNested',
    'badObject',
    'badParam',
  ]);
});
