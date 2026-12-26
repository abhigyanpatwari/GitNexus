import {
  describe,
  it,
  expect,
  writeFixtureRepo,
  runPipelineFromRepo,
  getRelationships,
} from '../../../support/fixtures.js';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';
import { GLOBAL_NAME_FALLBACK_REASON } from '../../../../../dist/core/graph/edge-reasons.js';

const rmRepo = (dir: string | undefined): void => {
  if (dir !== undefined) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
};

describe('JS constructor-form unique-name guesses', () => {
  for (const kind of ['module', 'script']) {
    it(
      'checks the scope of a workspace-unique ' + kind + ' constructor',
      async () => {
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ws1-js-ctor-'));
        try {
          writeFixtureRepo(repoDir, {
            'package.json': '{ "name": "ctor-fallback", "private": true }\n',
            'b/widget.js': (kind === 'module' ? 'export ' : '') + 'class UniqueWidget {}\n',
            'a/consumer.js': 'export function make() { return new UniqueWidget(); }\n',
          });
          const result = await runPipelineFromRepo(repoDir, () => {});
          const calls = getRelationships(result, 'CALLS');
          if (kind === 'module') {
            expect(calls).toEqual([]);
            return;
          }
          expect(calls).toHaveLength(1);
          const edge = calls.find((c) => c.source === 'make' && c.target === 'UniqueWidget');
          expect(edge).toBeDefined();
          expect(edge?.rel.reason).toBe(GLOBAL_NAME_FALLBACK_REASON);
          expect(edge?.rel.confidence).toBe(0.5);
        } finally {
          rmRepo(repoDir);
        }
      },
      120000,
    );
  }
});
