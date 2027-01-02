import { describe, it, expect } from '../../../support/fixtures.js';
import { callTargetsFor, callEdgeIdsFor, nodeIdsContaining } from '../../../support/worker.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { assertThisMethodCallSources } from '../../../../../test/helpers/this-method-call-sources.js';
describe('closure bindings resolve in the remaining languages (#2693)', () => {
  it('keeps literal data fields separate from callable fields', async () => {
    const source = `class Form {
  [1] = 2;
  ["title"] = load();
  ["submit"] = () => save();
  [getKey()] = 3;
}`;
    expect(await nodeIdsContaining('form.js', source, ':Form.')).toEqual([
      'Method:form.js:Form.submit',
      'Property:form.js:Form.1',
      'Property:form.js:Form.title',
    ]);
  });

  it('keeps a generator and a parenthesized arrow as both call sources and targets', async () => {
    await assertCachedCalls(
      {
        'form.js': `function save() {}
class Form {
  ["submit"] = (() => save());
  changes = function* () { yield save(); };
  send() { this.submit(); this.changes(); }
}`,
      },
      [
        'Method:form.js:Form.send#0 -> Method:form.js:Form.submit',
        'Method:form.js:Form.send#0 -> Method:form.js:Form.changes',
        'Method:form.js:Form.changes -> Function:form.js:save',
        'Method:form.js:Form.submit -> Function:form.js:save',
      ],
    );
  }, 120_000);

  it('JavaScript: a class-field arrow is a callable member', async () => {
    const targets = await callTargetsFor(
      'C.js',
      'export class C {\n  handler = (x) => x;\n  caller() { return this.handler(1); }\n}\n',
    );

    expect(targets).toEqual(['Method:C.js:C.handler']);
  });

  it('JavaScript: a class-field arrow accepts arguments it does not list', async () => {
    const targets = await callTargetsFor(
      'C.js',
      'export class C {\n  handler = () => 1;\n  caller(event) { return this.handler(event); }\n}\n',
    );

    expect(targets).toEqual(['Method:C.js:C.handler']);
  });

  it('JavaScript: a `var` closure binding is a Function, like const/let', async () => {
    // `var` is a different grammar node than const/let, so it kept a Variable
    // label — and the CALLS edge that resolved through the declaration route
    // pointed at a NON-callable node.
    const targets = await callTargetsFor(
      'c.js',
      'var handler = (x) => x;\n\nexport function caller() { return handler(1); }\n',
    );

    expect(targets).toEqual(['Function:c.js:handler']);
  });

  it('JavaScript: an exported `var` generator expression resolves too', async () => {
    // Covers the two axes the rules multiply over — declaration keyword and
    // export wrapper — in the language where `var` is idiomatic.
    const targets = await callTargetsFor(
      'gen.js',
      'export var g = function* (x) {\n  yield x;\n};\n\nexport function caller() {\n  return g(1);\n}\n',
    );

    expect(targets).toEqual(['Function:gen.js:g']);
  });
});
describe('a closure binding as a call SOURCE (#2699 part B)', () => {
  it('JavaScript: a free arrow binding IS the caller anchor', async () => {
    // The counter-case: an aligned @scope.function makes the closure the anchor.
    const targets = await callEdgeIdsFor(
      'c.js',
      'export function target(x) { return x; }\nvar handler = (x) => target(x);\n',
    );

    expect(targets).toEqual(['rel:CALLS:Function:c.js:handler->Function:c.js:target']);
  });

  it('JavaScript: a class-field arrow IS the caller anchor', async () => {
    const edges = await callEdgeIdsFor(
      'C.js',
      'export function target() {}\n' +
        'export class C {\n  onClick = () => { target(); };\n  #load = async () => { target(); };\n}\n',
    );

    expect(edges).toEqual([
      'rel:CALLS:Method:C.js:C.#load->Function:C.js:target',
      'rel:CALLS:Method:C.js:C.onClick->Function:C.js:target',
    ]);
  });
});

describe('call sources for functions assigned to this', () => {
  it('attributes deferred instance methods and direct constructor calls in .js', async () => {
    await assertThisMethodCallSources('widget.js', assertCachedCalls);
  }, 120_000);

  it('distinguishes a nested assignment with the same property name', async () => {
    const assignment = 'function Widget() {                                 this.layout =';
    await assertCachedCalls(
      {
        'widget.js': `function outerCall() {}
function innerCall() {}
${assignment}
  function () { this.layout = () => innerCall(); outerCall(); };
}
`,
      },
      [
        `Method:widget.js:Widget.layout@2:${assignment.indexOf('this.layout')} -> Function:widget.js:outerCall`,
        'Method:widget.js:Widget.fn@3:2.layout@3:16 -> Function:widget.js:innerCall',
      ],
    );
  }, 120_000);

  it('keeps nested functions and callbacks as separate call sources', async () => {
    const nested = 'Function:widget.js:Widget.constructor.fn@6:18.nested@8:6#0';
    const method = 'Method:widget.js:Widget.constructor.layout@6:4';
    await assertCachedCalls(
      {
        'widget.js': `function direct() {}
function insideNested() {}
function insideCallback() {}
function register(callback) {}
class Widget {
  constructor() {
    this.layout = () => {
      direct();
      function nested() { insideNested(); }
      nested();
      register(() => insideCallback());
    };
  }
}
`,
      },
      [
        `${nested} -> Function:widget.js:insideNested`,
        'Function:widget.js:Widget.constructor.fn@6:18.fn@10:15 -> Function:widget.js:insideCallback',
        `${method} -> Function:widget.js:direct`,
        `${method} -> ${nested}`,
        `${method} -> Function:widget.js:register`,
      ],
    );
  }, 120_000);
});
