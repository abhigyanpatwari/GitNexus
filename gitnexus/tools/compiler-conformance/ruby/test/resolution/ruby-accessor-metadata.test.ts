import { describe, expect, it } from '../../../support/fixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { createWorkerPool } from '../../../../../dist/core/ingestion/workers/worker-pool.js';
import type { ParseWorkerResult } from '../../../../../dist/core/ingestion/workers/parse-worker.js';
import { bundledParseWorker } from '../../../bundled-worker.mjs';

describe('field declaration metadata through the parse worker', () => {
  it('keeps readonly metadata when an accessor argument is on a later line', async () => {
    const pool = createWorkerPool(bundledParseWorker, 1);
    try {
      const results = await pool.dispatch<{ path: string; content: string }, ParseWorkerResult>([
        {
          path: 'reader.rb',
          content: 'class Reader\n  attr_reader(\n    :foo\n  )\n  attr_reader :foo\nend\n',
        },
      ]);
      const properties = results
        .flatMap((result) => result.nodes)
        .filter((node) => node.label === 'Property');
      expect(
        properties.map((node) => ({
          name: node.properties.name,
          line: node.properties.startLine,
          readonly: node.properties.isReadonly,
        })),
      ).toEqual([
        { name: 'foo', line: 2, readonly: true },
        { name: 'foo', line: 4, readonly: true },
      ]);
    } finally {
      await pool.terminate();
    }
  }, 120000);
});

describe('Ruby accessor mutability on the logical property', () => {
  it('combines readers and writers independently of declaration order', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ruby-accessor-mutability-'));
    try {
      await fs.writeFile(
        path.join(root, 'accessors.rb'),
        [
          'class ReaderThenWriter',
          '  attr_reader :foo',
          '  attr_writer :foo',
          'end',
          'class WriterThenReader',
          '  attr_writer :foo',
          '  attr_reader :foo',
          'end',
          'class ReadersOnly',
          '  attr_reader :foo',
          '  attr_reader :foo',
          'end',
          'class MultiName',
          '  attr_reader :foo, :bar',
          '  attr_writer :bar',
          'end',
        ].join('\n'),
      );
      const result = await runPipelineFromRepo(root, () => {}, {
        parseWorkerUrl: bundledParseWorker,
        workerPoolSize: 1,
      });
      const properties = [...result.graph.iterNodes()].filter((node) => node.label === 'Property');
      const readonly = (owner: string, name = 'foo') => {
        const property = properties.find(
          (node) => node.id === `Property:accessors.rb:${owner}.${name}`,
        );
        expect(property).toBeDefined();
        return property?.properties.isReadonly;
      };
      expect(readonly('ReaderThenWriter')).toBe(false);
      expect(readonly('WriterThenReader')).toBe(false);
      expect(readonly('ReadersOnly')).toBe(true);
      expect(readonly('MultiName')).toBe(true);
      expect(readonly('MultiName', 'bar')).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 120000);
});
