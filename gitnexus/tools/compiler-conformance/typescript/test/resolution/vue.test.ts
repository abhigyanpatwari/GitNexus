import path from 'node:path';
import { assertCachedCalls } from '../../../support/cached-calls.js';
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

for (const lang of ['js', 'ts']) {
  const file = lang === 'ts' ? 'Ts.vue' : 'Js.vue';
  const from = 'Function:' + file + ':';

  it('resolves direct and copied wrapper calls in ' + file, async () => {
    const copy = lang === 'ts' ? 'copy: () => number' : 'copy';
    await assertCachedCalls(
      {
        'wrapper.ts': `export function memo(value: () => number) {
  return function wrapped() { return 1; };
}`,
        'lib.ts': `import { memo } from './wrapper';
function Original() { return 0; }
export default memo(Original);`,
        [file]: `<script lang="${lang}">
import imported from './lib';
const copy = imported;
export function direct() { return imported(); }
export function copied() { return copy(); }
export function shadow(${copy}) { return copy(); }
</script>`,
      },
      [
        'File:lib.ts -> Function:wrapper.ts:memo',
        from + 'copied -> Function:wrapper.ts:memo.wrapped@1:9',
        from + 'direct -> Function:wrapper.ts:memo.wrapped@1:9',
      ],
    );
  });

  it('follows factory results without leaking to a shadow in ' + file, async () => {
    const make = lang === 'ts' ? 'make: () => () => number' : 'make';
    await assertCachedCalls(
      {
        'factory.ts': `export function make() {
  return function created() { return 1; };
}`,
        [file]: `<script${lang === 'ts' ? ' lang="ts"' : ''}>
import { make } from './factory';
export function immediate() { return make()(); }
export function saved() { const callback = make(); return callback(); }
export function shadow(${make}) { return make()(); }
</script>`,
      },
      ['immediate', 'saved'].flatMap((caller) => [
        from + caller + ' -> Function:factory.ts:make',
        from + caller + ' -> Function:factory.ts:make.created@1:9',
      ]),
    );
  });
}
