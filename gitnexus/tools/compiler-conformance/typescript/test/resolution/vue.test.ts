import path from 'node:path';
import {
  beforeAll,
  describe,
  expect,
  FIXTURES,
  getNodesByLabel,
  getRelationships,
  it,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';

describe('Vue SFC support', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'vue-basic'), () => {});
  }, 60000);

  it('extracts the function imported from types.ts', () => {
    expect(getNodesByLabel(result, 'Function')).toContain('formatUser');
  });

  it('extracts Interface nodes from .ts files used by .vue', () => {
    const interfaces = getNodesByLabel(result, 'Interface');
    expect(interfaces).toContain('User');
  });

  it('resolves imports from .vue to .ts files', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const vueToTs = imports.filter(
      (e) => e.sourceFilePath.endsWith('App.vue') && e.targetFilePath.endsWith('types.ts'),
    );
    expect(vueToTs.length).toBeGreaterThanOrEqual(1);
  });

  it('resolves CALLS edges from .vue to .ts functions', () => {
    const calls = getRelationships(result, 'CALLS');
    const vueToTs = calls.filter(
      (e) => e.sourceFilePath.endsWith('App.vue') && e.target === 'formatUser',
    );
    expect(vueToTs.length).toBeGreaterThanOrEqual(1);
  });
});
