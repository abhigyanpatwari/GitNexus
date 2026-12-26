import { bundledParseWorker } from '../../../bundled-worker.mjs';
import { describe, expect, it } from '../../../support/fixtures.js';
import { createWorkerPool } from '../../../../../dist/core/ingestion/workers/worker-pool.js';
import type { ParseWorkerResult } from '../../../../../dist/core/ingestion/workers/parse-worker.js';

describe('worker enclosing scopes', () => {
  it('keeps request owners local to each file and omits unused legacy call records', async () => {
    const pool = createWorkerPool(bundledParseWorker, 1);
    try {
      // Equal syntax layouts exercise one worker across both files and jobs.
      for (const names of [
        ['first', 'other'],
        ['third', 'final'],
      ]) {
        const files = names.map((name) => ({
          path: `${name}.ts`,
          content: `export function ${name}(client: Client) {
            client.value = 1;
            client.save();
            fetch('/${name}');
          }`,
        }));
        const results = await pool.dispatch<(typeof files)[number], ParseWorkerResult>(files);
        const requests = results.flatMap((result) => result.fetchCalls);
        expect(requests.length).toBe(2);
        for (const name of names) {
          const inFile = requests.filter((call) => call.filePath === `${name}.ts`);
          expect(inFile.length).toBe(1);
          expect(inFile[0].enclosingId).toBe(`Function:${name}.ts:${name}`);
        }
        // These arrays are not consumed or replayed; resolution uses parsedFiles.
        expect(results.flatMap((result) => result.calls).length).toBe(0);
        expect(results.flatMap((result) => result.assignments).length).toBe(0);
        const parsed = results.flatMap((result) => result.parsedFiles);
        expect(parsed.map((file) => file.filePath).sort()).toEqual(
          names.map((name) => name + '.ts').sort(),
        );
        for (const { referenceSites } of parsed) {
          expect(referenceSites.filter((site) => site.name === 'save')).toMatchObject([
            { kind: 'call', explicitReceiver: { name: 'client' } },
          ]);
          expect(referenceSites.filter((site) => site.name === 'value')).toMatchObject([
            {
              kind: 'write',
              explicitReceiver: { name: 'client' },
              nameRange: { startLine: 2, startCol: 19, endLine: 2, endCol: 24 },
            },
          ]);
          const assignedValues = referenceSites.filter((site) => site.propertyKey === 'value');
          expect(assignedValues).toMatchObject([
            {
              kind: 'value-ref',
              name: '',
              propertyOwner: { name: 'client', unknownValue: true },
              atRange: { startLine: 2, startCol: 27, endLine: 2, endCol: 28 },
            },
          ]);
          expect('nameRange' in assignedValues[0]).toBe(false);
        }
      }
    } finally {
      await pool.terminate();
    }
  }, 30000);
});
