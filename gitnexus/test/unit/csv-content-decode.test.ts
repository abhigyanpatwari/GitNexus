import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { buildTestGraph } from '../helpers/test-graph.js';
import { streamAllCSVsToDisk } from '../../src/core/lbug/csv-generator.js';

describe('streamAllCSVsToDisk content decoding', () => {
  let tmp: string;
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('stores Shift-JIS source content without mojibake', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'csv-sjis-'));
    const repoDir = path.join(tmp, 'repo');
    await fs.mkdir(repoDir);
    // 日本語 in Shift-JIS
    const sjis = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]);
    await fs.writeFile(
      path.join(repoDir, 'a.c'),
      Buffer.concat([Buffer.from('void '), sjis, Buffer.from('() {}\n')]),
    );
    const graph = buildTestGraph([
      { id: 'file:a.c', label: 'File', name: 'a.c', filePath: 'a.c' },
      { id: 'func:f', label: 'Function', name: 'f', filePath: 'a.c', startLine: 0, endLine: 0 },
    ]);

    const result = await streamAllCSVsToDisk(graph, repoDir, path.join(tmp, 'csv'));

    for (const label of ['File', 'Function'] as const) {
      const csv = await fs.readFile(result.nodeFiles.get(label)!.csvPath, 'utf-8');
      expect(csv).toContain('日本語');
      expect(csv).not.toContain('�');
    }
  });
});
