import path from 'node:path';
import { HttpRouteExtractor } from '../../../../dist/core/group/extractors/http-route-extractor.js';
import type { CypherExecutor } from '../../../../dist/core/group/contract-extractor.js';

// Exercise the packaged extractor so the conformance run covers the code shipped by the CLI.
export function extractHttpContracts(repoPath: string, execute: CypherExecutor | null = null) {
  return new HttpRouteExtractor().extract(execute, repoPath, {
    id: 'test-repo',
    path: 'test/backend',
    repoPath,
    storagePath: path.join(repoPath, '.gitnexus'),
  });
}
