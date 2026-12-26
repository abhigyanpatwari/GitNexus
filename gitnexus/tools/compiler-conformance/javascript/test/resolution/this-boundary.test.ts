import { assertCachedCalls } from '../../../support/cached-calls.js';
import { describe, it, expect } from '../../../support/fixtures.js';
import { analyzeMembers, callEdges as callEdgesFor } from '../../../support/worker.js';
describe('an arrow inherits `this`; every other function form binds it', () => {
  it('JavaScript: the same boundary, via the JavaScript grammar', async () => {
    // JS and TS have separate query files; a marker added to one only would
    // pass the TypeScript case above and silently leave JavaScript broken.
    expect(
      await callEdgesFor(
        'h.js',
        [
          'class H {',
          '  m() {}',
          '  viaArrow() { const good = () => { this.m(); }; return good; }',
          '  viaFn() { const bad = function () { this.m(); }; return bad; }',
          '  direct() { this.m(); }',
          '}',
          'module.exports = { H };',
        ].join('\n'),
      ),
    ).toEqual([
      'Function:h.js:H.viaArrow.good@2:15 -> Method:h.js:H.m#0',
      'Method:h.js:H.direct#0 -> Method:h.js:H.m#0',
    ]);
  });
});

it('an invalid first receiver blocks later tags and the enclosing class', async () => {
  expect(
    await callEdgesFor(
      'h.js',
      [
        'export class Base { done() {} }',
        'export class Host {',
        '  done() {}',
        '  /** @this. @this {Base} */',
        '  dot() { this.done(); }',
        '  /** @this? @this {Base} */',
        '  question() { this.done(); }',
        '  /** @this: @this {Base} */',
        '  colon() { this.done(); }',
        '  /** @this `Base` Base */',
        '  code() { this.done(); }',
        '  /** @this {@link Host} Base */',
        '  link() { this.done(); }',
        '  /** @this- @this {Base} */',
        '  separateTag() { this.done(); }',
        '}',
      ].join('\n'),
    ),
  ).toEqual(['Method:h.js:Host.separateTag#0 -> Method:h.js:Base.done#0']);
});

it('requires a visible receiver and the requested side of the class', async () => {
  expect(
    await callEdgesFor(
      'h.js',
      [
        'export class Base { done() {} }',
        'export class Other { static done() {} }',
        'class Reads { static get done() { return 42; } }',
        'class Hidden {',
        '  /** @private */',
        '  static done() {}',
        '}',
        'export class Host {',
        '  done() {}',
        '  static done() {}',
        '  /** @this {typeof Base} */',
        '  instanceOnly() { this.done(); }',
        '  /** @this {typeof missing.Other} */',
        '  static missingClass() { this.done(); }',
        '  /** @this {missing.Base} */',
        '  missingInstance() { this.done(); }',
        '  /** @this {typeof Other} @param {number} Other */',
        '  parameter(Other) { this.done(); }',
        '  /** @this {typeof Other} */',
        '  hoisted() { function Other() {} this.done(); }',
        '  /** @this {typeof Other} */',
        '  invalidCall() { this.done(1); }',
        '  /** @this {typeof Reads} */',
        '  getter() { this.done(); }',
        '  /** @this {typeof Hidden} */',
        '  privateMethod() { this.done(); }',
        '  /** @this {typeof Host} */',
        '  static sameName() { function Host() {} this.done(); }',
        '  /** @this {typeof Other} */',
        '  valid() { this.done(); }',
        '}',
      ].join('\n'),
    ),
  ).toEqual(['Method:h.js:Host.valid#0 -> Method:h.js:Other.done#0']);
});

it('distinguishes qualified methods from accessors on either side', async () => {
  const { calls } = await analyzeMembers({
    'api.ts': [
      'function callback() {}',
      'export class Read {',
      '  static get done() { return callback; }',
      '  done() {}',
      '}',
      'export class Write {',
      '  static done() {}',
      '  set done(value: number) {}',
      '}',
      'export class Empty {}',
      'export class Count { static done(n: number) {} }',
    ].join('\n'),
    'app.js': [
      'import * as ns from "./api.js";',
      'function callback() {}',
      'class Local extends ns.Empty { static get done() { return callback; } }',
      'class Valid extends ns.Empty { static done() {} }',
      'class Host {',
      '  done() {}',
      '  /** @this {typeof ns.Read} */',
      '  getter() { this.done(); }',
      '  /** @this {ns.Write} */',
      '  setter() { this.done(1); }',
      '  /** @this {ns.Read} */',
      '  instance() { this.done(); }',
      '  /** @this {typeof ns.Write} */',
      '  staticMethod() { this.done(); }',
      '  /** @this {typeof Local} */',
      '  complexGetter() { this.done(); }',
      '  /** @this {typeof Valid} */',
      '  complexClass() { this.done(); }',
      '  /** @this {typeof ns.Count} */',
      '  wrongType() { this.done("invalid"); }',
      '  /** @this {typeof ns.Count} */',
      '  spreadEmpty() { this.done(...[]); }',
      '  /** @this {typeof ns.Count} */',
      '  correct() { this.done(1); }',
      '}',
    ].join('\n'),
  });
  expect(calls).toEqual([
    'Method:app.js:Host.complexClass#0 -> Method:app.js:Valid.done#0',
    'Method:app.js:Host.correct#0 -> Method:api.ts:Count.done#1',
    'Method:app.js:Host.instance#0 -> Method:api.ts:Read.done#0@4:2',
    'Method:app.js:Host.staticMethod#0 -> Method:api.ts:Write.done#0',
  ]);
});

it('keeps documented accessor visibility distinct from the callable value', async () => {
  await assertCachedCalls(
    {
      'h.js': `// @ts-check
export class Base {
  /** @private */
  get done() { return () => 1; }
  /** @protected */
  get other() { return () => 2; }
  /** @private */
  static get current() { return () => 4; }
  get visible() { return () => 3; }
  /** @private @param {number} x */
  set reset(x) {}
  /** @protected */
  inherited() {}
  /** @private */
  blocked() {}
  allow() {}
  /** @this {Base} */
  inside() { this.done(); this.other(); this.visible(); this.blocked(); this.allow(); }
}
export class Child extends Base {
  /** @this {Base} */
  child() { this.other(); this.inherited(); }
  /** @this {Child} */
  valid() { this.other(); this.inherited(); }
}
export class Host {
  /** @this {Base} */
  test() { this.done(); this.other(); this.visible(); this.reset(); this.blocked(); this.allow(); }
}`,
      'app.js': `import * as ns from './h.js'
export class Other {
  /** @this {ns.Base} */
  instance() { this.done(); this.other(); this.visible(); this.allow(); }
  /** @this {typeof ns.Base} */
  ctor() { this.current(); }
}`,
    },
    [
      'Method:h.js:Base.inside#0 -> Method:h.js:Base.allow#0',
      'Method:h.js:Base.inside#0 -> Method:h.js:Base.blocked#0',
      'Method:h.js:Child.valid#0 -> Method:h.js:Base.inherited#0',
      'Method:h.js:Host.test#0 -> Method:h.js:Base.allow#0',
      'Method:app.js:Other.instance#0 -> Method:h.js:Base.allow#0',
    ],
    ({ resolutionOutcomes }) => {
      const accessors = resolutionOutcomes
        ?.filter((entry) => entry.kind === 'suppressed')
        .filter((entry) => ['done', 'other', 'current', 'visible'].includes(entry.name))
        .map((entry) => [entry.callerId, entry.name, entry.reason].join(' '))
        .sort();
      expect(accessors).toEqual([
        'Method:app.js:Other.ctor#0 current overload-inapplicable',
        'Method:app.js:Other.instance#0 done overload-inapplicable',
        'Method:app.js:Other.instance#0 other overload-inapplicable',
        'Method:app.js:Other.instance#0 visible overload-unknown',
        'Method:h.js:Base.inside#0 done overload-unknown',
        'Method:h.js:Base.inside#0 other overload-unknown',
        'Method:h.js:Base.inside#0 visible overload-unknown',
        'Method:h.js:Child.child#0 other overload-inapplicable',
        'Method:h.js:Child.valid#0 other overload-unknown',
        'Method:h.js:Host.test#0 done overload-inapplicable',
        'Method:h.js:Host.test#0 other overload-inapplicable',
        'Method:h.js:Host.test#0 visible overload-unknown',
      ]);
    },
  );
});
