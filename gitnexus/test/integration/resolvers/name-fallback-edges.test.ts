/**
 * End-to-end behaviour of the global-name fallback after WS1-A.
 *
 * Two things used to be true at once and both were wrong:
 *
 *  1. A call to a name that happens to be unique in the repository acquired a
 *     CALLS edge even when the language forbids the call outright — Go's
 *     unexported identifiers being the clearest case.
 *  2. Every such edge was emitted with `confidence: 0.85` and
 *     `reason: 'import-resolved'`, i.e. spelled exactly like an edge a real
 *     import produced, so no consumer could discount it.
 *
 * The Go compiler conformance suite checks the unexported identifier and the
 * local control. The Ruby and JavaScript arms here check the fallback reason
 * on languages that permit such guesses.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';
import {
  getRelationships,
  getResolutionOutcomes,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from './helpers.js';
import { GLOBAL_NAME_FALLBACK_REASON } from '../../../src/core/graph/edge-reasons.js';

const rmRepo = (dir: string | undefined): void => {
  if (dir !== undefined) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
};

describe('JS constructor-form unique-name guesses', () => {
  it('labels a JS `new UniqueWidget()` guess instead of import-resolved', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ws1-js-ctor-'));
    try {
      writeFixtureRepo(repoDir, {
        'package.json': '{ "name": "ctor-fallback", "private": true }\n',
        'b/widget.js': `export class UniqueWidget {}\n`,
        'a/consumer.js': `export function make() { return new UniqueWidget(); }\n`,
      });
      const result = await runPipelineFromRepo(repoDir, () => {});
      const edge = getRelationships(result, 'CALLS').find(
        (c) => c.source === 'make' && c.target === 'UniqueWidget',
      );
      expect(edge).toBeDefined();
      expect(edge!.rel.reason).toBe(GLOBAL_NAME_FALLBACK_REASON);
      expect(edge!.rel.confidence).toBe(0.5);
    } finally {
      rmRepo(repoDir);
    }
  }, 120000);
});

describe('Ruby: a surviving name guess is labeled as a guess', () => {
  let result: PipelineResult;
  let repoDir: string | undefined;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ws1-ruby-fallback-'));
    writeFixtureRepo(repoDir, {
      // A top-level method in one file, called from another with no `require` —
      // the autoload shape Ruby keeps the fallback for. The edge is a guess and
      // is allowed to exist, but it must say so.
      'app/a.rb': `def unique_helper_xyz
  41
end
`,
      'app/b.rb': `def call_it
  unique_helper_xyz()
end
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {});
  }, 120000);

  afterAll(() => rmRepo(repoDir));

  it('emits the edge with the guess reason and 0.5 confidence', () => {
    const edge = getRelationships(result, 'CALLS').find(
      (c) => c.source === 'call_it' && c.target === 'unique_helper_xyz',
    );
    expect(edge).toBeDefined();
    expect(edge!.rel.reason).toBe(GLOBAL_NAME_FALLBACK_REASON);
    expect(edge!.rel.confidence).toBe(0.5);
  });

  it('counts the guess so a reader can see how much of the graph is guessed', () => {
    const guesses = getResolutionOutcomes(result).filter(
      (o) => o.kind === 'fallback-guessed' && o.name === 'unique_helper_xyz',
    );
    expect(guesses.length).toBeGreaterThan(0);
    expect(guesses.every((o) => o.kind === 'fallback-guessed' && o.language === 'ruby')).toBe(true);
  });

  it('REGRESSION: no guessed edge is spelled like an import-resolved one', () => {
    // The specific lie this work removed. Asserted over the whole graph, not
    // just the one edge, so a future emitter cannot reintroduce it elsewhere.
    const mislabeled = getRelationships(result, 'CALLS').filter(
      (c) => c.rel.reason === 'import-resolved',
    );
    expect(mislabeled).toEqual([]);
  });
});
