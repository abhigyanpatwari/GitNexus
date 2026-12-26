import { describe, it, expect } from '../../../support/fixtures.js';
import { analyzeLocalIdentity as analyze } from '../../../support/worker.js';
describe('a function-local callable does not collide with a file-level one', () => {
  it('owns an adjacent call in the enclosing JavaScript function', async () => {
    const { calls } = await analyze(
      'touch.js',
      'export function render() {function save() {}save()}',
    );
    expect(calls).toEqual(['Function:touch.js:render -> Function:touch.js:render.save@0:26']);
  });

  it.each(['js'])(
    'keeps a lexical for initializer distinct from its body and module in .%s',
    async (extension) => {
      const filename = `loop.${extension}`;
      const { calls, nodes } = await analyze(
        filename,
        [
          'function outerLeaf() { return 0; }',
          'function loopLeaf() { return 1; }',
          'function bodyLeaf() { return 2; }',
          'function save() { return outerLeaf(); }',
          'for (let save = () => loopLeaf(); save(); ) {',
          '  function inLoop() { return save(); }',
          '  {',
          '    const save = function () { return bodyLeaf(); };',
          '    function inBlock() { return save(); }',
          '  }',
          '  break;',
          '}',
          'for (var hoisted = () => 3; false; ) {}',
          'export function after() { return save() + hoisted(); }',
        ].join('\n'),
      );

      const fn = `Function:${filename}:`;
      const outer = `${fn}save`;
      const loop = `${fn}save@4:16`;
      const block = `${fn}save@7:17`;
      expect(nodes).toEqual([outer, loop, block]);
      expect(calls).toEqual([
        `File:${filename} -> ${loop}`,
        `${fn}after -> ${fn}hoisted`,
        `${fn}after -> ${outer}`,
        `${fn}inBlock -> ${block}`,
        `${fn}inLoop -> ${loop}`,
        `${outer} -> ${fn}outerLeaf`,
        `${loop} -> ${fn}loopLeaf`,
        `${block} -> ${fn}bodyLeaf`,
      ]);
    },
  );

  it('`var` still hoists past blocks to the function, per the spec', async () => {
    // The other half of block scoping: a `var` declared in a block belongs to
    // the FUNCTION environment record. If block scopes had captured `var` too,
    // this would silently become two bindings.
    const { calls } = await analyze(
      'v.js',
      [
        'function outer(a) {',
        '  if (a) { var pick = (x) => x * 2; }',
        '  return pick(1);',
        '}',
        'module.exports = { outer };',
      ].join('\n'),
    );

    expect(calls).toEqual(['Function:v.js:outer -> Function:v.js:outer.pick@1:11']);
  });
});
