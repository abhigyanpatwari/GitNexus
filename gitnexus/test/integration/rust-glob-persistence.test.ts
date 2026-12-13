import path from 'node:path';
import { expect, it } from 'vitest';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import {
  closeLbug,
  executeQuery,
  initLbug,
  loadGraphToLbug,
} from '../../src/core/lbug/lbug-adapter.js';
import { writeFixtureRepo } from '../helpers/resolution-graph.js';
import { withTestLbugDB } from '../helpers/test-indexed-db.js';

// rustc 1.100.1 prints (2, 3). The two functions named pick share a file.
const sources = {
  'Cargo.toml': '[package]\nname = "persist"\nversion = "0.1.0"\nedition = "2021"\n',
  'src/items.rs': `pub mod other { pub fn pick() -> u8 { 1 } }
pub fn pick() -> u8 { 2 }
#[macro_export]
macro_rules! stamp { () => { 3u8 } }
`,
  'src/read.rs': `use crate::items::*;
pub fn witness() -> (u8, u8) { (pick(), crate::stamp!()) }
`,
  'src/main.rs': `mod items;
mod read;
fn main() {
    let value = read::witness();
    println!("{value:?}");
}
`,
};

withTestLbugDB(
  'rust-glob-persistence',
  (handle) => {
    it('reopens the published glob import, call and macro use with their exact endpoints', async () => {
      await closeLbug();
      await initLbug(handle.dbPath, { readOnly: true, skipFts: true });
      const rows = await executeQuery(`
      MATCH (src)-[r:CodeRelation]->(dst)
      WHERE src.id IN ['File:src/read.rs', 'Function:src/read.rs:witness']
        AND r.type IN ['CALLS', 'IMPORTS', 'USES']
      RETURN DISTINCT r.type AS kind, src.id AS source, dst.id AS target
      ORDER BY kind, source, target
    `);
      expect(rows).toEqual([
        {
          kind: 'CALLS',
          source: 'Function:src/read.rs:witness',
          target: 'Function:src/items.rs:pick',
        },
        { kind: 'IMPORTS', source: 'File:src/read.rs', target: 'File:src/items.rs' },
        {
          kind: 'USES',
          source: 'Function:src/read.rs:witness',
          target: 'Macro:src/items.rs:stamp',
        },
      ]);
    });
  },
  {
    beforeFTS: async (dbPath) => {
      const store = path.dirname(dbPath);
      const repo = path.join(store, 'source');
      writeFixtureRepo(repo, sources);
      const { graph } = await runPipelineFromRepo(repo, () => {}, {
        workerPoolSize: 1,
      });
      await loadGraphToLbug(graph, repo, store);
    },
  },
);
