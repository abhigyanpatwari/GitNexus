/**
 * Regression suite for #2874: Ruby member node IDs must preserve their
 * enclosing namespace/module/outer-type scope instead of collapsing to the
 * unqualified tail type name.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  describe,
  expect,
  it,
  findDanglingEdges,
  getRelationships,
} from '../../../support/fixtures.js';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { writeFixtureRepo } from '../../../../../test/helpers/resolution-graph.js';

const tempDirs: string[] = [];

function createTempRepo(prefix: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gitnexus-${prefix}-`));
  tempDirs.push(dir);
  writeFixtureRepo(dir, files);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Ruby member scope IDs (#2874)', () => {
  it('keeps Ruby module, top-level, compact A::B, and attr_accessor members distinct', async () => {
    const repo = createTempRepo('ruby-member-id', {
      'box.rb': `
module N
  class Box
    attr_accessor :val
    def save
      helper
    end

    def helper
    end
  end
end

class Box
  attr_accessor :val
  def save
  end
end

class N::Compact
  attr_accessor :flag
  def run
  end
end
`,
    });

    const result = await runPipelineFromRepo(repo, () => {}, { skipGraphPhases: true });
    const methodIds = new Set<string>();
    const propertyIds = new Set<string>();
    result.graph.forEachNode((node) => {
      if (node.label === 'Method') methodIds.add(node.id);
      if (node.label === 'Property') propertyIds.add(node.id);
    });

    expect(methodIds.has('Method:box.rb:N.Box.save#0')).toBe(true);
    expect(methodIds.has('Method:box.rb:N.Box.helper#0')).toBe(true);
    expect(methodIds.has('Method:box.rb:Box.save#0')).toBe(true);
    expect(methodIds.has('Method:box.rb:N.Compact.run#0')).toBe(true);

    expect(propertyIds.has('Property:box.rb:N.Box.val')).toBe(true);
    expect(propertyIds.has('Property:box.rb:Box.val')).toBe(true);
    expect(propertyIds.has('Property:box.rb:N.Compact.flag')).toBe(true);

    expect(findDanglingEdges(result, ['HAS_METHOD', 'HAS_PROPERTY'])).toEqual([]);

    const callsFromSave = getRelationships(result, 'CALLS').filter(
      (c) => c.rel.sourceId === 'Method:box.rb:N.Box.save#0',
    );
    expect(callsFromSave.some((c) => c.rel.targetId === 'Method:box.rb:N.Box.helper#0')).toBe(true);
  }, 60000);
});
