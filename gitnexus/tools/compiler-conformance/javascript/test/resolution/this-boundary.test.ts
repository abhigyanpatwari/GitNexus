import { describe, it, expect } from '../../../support/fixtures.js';
import { callEdges as callEdgesFor } from '../../../support/worker.js';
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
