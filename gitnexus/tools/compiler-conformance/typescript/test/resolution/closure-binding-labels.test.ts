import {
  labelsFor,
  callTargetsFor,
  callEdgeIdsFor,
  nodeIdsContaining,
} from '../../../support/worker.js';
import { describe, expect, it } from '../../../support/fixtures.js';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { assertThisMethodCallSources } from '../../../../../test/helpers/this-method-call-sources.js';

it('attributes deferred instance methods and direct constructor calls in .ts', async () => {
  await assertThisMethodCallSources('widget.ts', assertCachedCalls);
}, 120_000);

describe('closure bindings emit a single Function node in every language', () => {
  it('TypeScript: a NON-closure class field stays a Property', async () => {
    // The closure rule must key on the initializer, not the field syntax —
    // otherwise every class field would become a callable member.
    expect(
      await labelsFor('src/plain.ts', 'export class A {\n  address = "x";\n}\n', 'address'),
    ).toEqual(['Property']);
  });
});
describe('the declaration route does not double-emit (#2693)', () => {
  it.each(['form.ts', 'form.tsx'])(
    '%s separates computed data and callable fields',
    async (file) => {
      const data = file.endsWith('.tsx') ? '<Button />' : 'load<number>()';
      const source = `class Form {
  ['title'] = ${data};
  ['submit'] = (() => 1) as Handler;
  [getKey()] = 2;
}`;
      expect(await nodeIdsContaining(file, source, ':Form.')).toEqual([
        `Method:${file}:Form.submit`,
        `Property:${file}:Form.title`,
      ]);
    },
  );

  it('TypeScript: one CALLS edge for one call site', async () => {
    expect(
      await callEdgeIdsFor(
        'app.ts',
        'const handler = (x: number) => x;\n\nexport function caller(): number {\n  return handler(1);\n}\n',
      ),
    ).toHaveLength(1);
  });
});
describe('closure bindings resolve in the remaining languages (#2693)', () => {
  it('TypeScript: a class-field arrow is a callable member, like Kotlin', async () => {
    // A CALLS edge must target a CALLABLE node. This field used to emit
    // Property, so the edge pointed at a non-callable — the same defect class
    // as the `var` case below. Kotlin already modelled its class-body closure
    // as Method + HAS_METHOD.
    //
    // This diverges from tsc (PropertyDeclaration) and SCIP (a `.` term), both
    // of which class an arrow-initialised field as a property. Deliberate: the
    // label means "is a call target" here, not "is a tsc symbol kind".
    const targets = await callTargetsFor(
      'Box.ts',
      'export class Box {\n  handler = (x: number) => x;\n  caller(): number { return this.handler(1); }\n}\n',
    );

    expect(targets).toEqual(['Method:Box.ts:Box.handler']);
  });

  it('TypeScript: a class-field arrow is called with the arity of its written type', async () => {
    const targets = await callTargetsFor(
      'Box.ts',
      'export class Box {\n  handler: (x: number) => void = () => {};\n  caller() { this.handler(1); }\n}\n',
    );

    expect(targets).toEqual(['Method:Box.ts:Box.handler']);
  });

  it('TypeScript: a generator EXPRESSION binding is a Function, like the other forms', async () => {
    // `function*` as an expression is its own grammar node, matched by none of
    // the closure-binding definition rules — so the binding emitted a `Const`
    // and `g(1)` resolved to nothing, since `buildGraphTargetIndex` only
    // admits a callable node. Same defect shape as the `var` case above.
    const targets = await callTargetsFor(
      'gen.ts',
      'const g = function* (x: number) {\n  yield x;\n};\n\nexport function caller() {\n  return g(1);\n}\n',
    );

    expect(targets).toEqual(['Function:gen.ts:g']);
  });

  it('TypeScript: a generator DECLARATION is unaffected', async () => {
    // The declaration form already resolved; it shares the emit path the new
    // expression rules were inserted beside, so it is the guard against the
    // insertion disturbing it.
    const targets = await callTargetsFor(
      'decl.ts',
      'function* g(x: number) {\n  yield x;\n}\n\nexport function caller() {\n  return g(1);\n}\n',
    );

    expect(targets).toEqual(['Function:decl.ts:g']);
  });
});
describe('a value binding is never aliased onto a same-named callable', () => {
  it('TypeScript: a local aliasing a parameter does not call the same-named top-level function', async () => {
    const targets = await callTargetsFor(
      'alias.ts',
      'export function handler(): number {\n  return 1;\n}\n\n' +
        'export function caller(cb: () => number): number {\n  const handler = cb;\n  return handler();\n}\n',
    );

    expect(targets).toEqual([]);
  });

  it('TypeScript: a local closure does not call a same-named class method', async () => {
    // `Svc` is never instantiated. The local arrow has its own Function node,
    // which is the only legitimate target.
    const targets = await callTargetsFor(
      'svc.ts',
      'export class Svc {\n  save(x: number): number {\n    return x;\n  }\n}\n\n' +
        'export function run(): number {\n  const save = (x: number): number => x * 2;\n  return save(1);\n}\n',
    );

    // `run.save` — the local carries its enclosing function, so it can no
    // longer be confused with a file-level `save` (#2699).
    expect(targets).toEqual(['Function:svc.ts:run.save@7:2']);
  });

  it('TypeScript: a shadowing local does not also call the shadowed function', async () => {
    // `caller` invokes `other` through the shadowing binding; the outer
    // `handler` is unreachable from it.
    const targets = await callTargetsFor(
      'shadow.ts',
      'export function handler(x: number): number {\n  return x;\n}\n' +
        'export function other(x: number): number {\n  return x * 2;\n}\n\n' +
        'export function caller(): number {\n  const handler = other;\n  return handler(1);\n}\n',
    );

    expect(targets).toEqual(['Function:shadow.ts:other']);
  });
});

describe('a closure-valued class field as a call SOURCE', () => {
  it('keeps the private field signature on the callable through cache replay', async () => {
    await assertCachedCalls(
      {
        'box.ts': `function submit() {}
class Box {
  #send: (value: number) => void =
    (() => submit());
  accept(xs: Box[]) { xs[0].#send(1); }
  reject(xs: Box[]) { xs[0].#send(1, 2); }
  missing(xs: Box[]) { xs[0].#send(); }
  direct() { this.#send(1); }
  tooFew() { this.#send(); }
  tooMany() { this.#send(1, 2); }
}`,
      },
      [
        'Method:box.ts:Box.accept#1 -> Method:box.ts:Box.#send',
        'Method:box.ts:Box.direct#0 -> Method:box.ts:Box.#send',
        'Method:box.ts:Box.#send -> Function:box.ts:submit',
      ],
    );
  }, 120_000);

  it('checks parenthesized field and assertion signatures on direct and indexed calls', async () => {
    await assertCachedCalls(
      {
        'box.ts': `class Box {
  field: ((value: number) => void) = () => {};
  asserted = (() => {}) as (((value: number) => void));
  good(xs: Box[]) { xs[0].field(1); xs[0].asserted(1); }
  few(xs: Box[]) { xs[0].field(); xs[0].asserted(); }
  many(xs: Box[]) { xs[0].field(1, 2); xs[0].asserted(1, 2); }
  direct() { this.field(1); this.asserted(1); }
  missing() { this.field(); this.asserted(); }
  extra() { this.field(1, 2); this.asserted(1, 2); }
}`,
      },
      [
        'Method:box.ts:Box.good#1 -> Method:box.ts:Box.field',
        'Method:box.ts:Box.good#1 -> Method:box.ts:Box.asserted',
        'Method:box.ts:Box.direct#0 -> Method:box.ts:Box.field',
        'Method:box.ts:Box.direct#0 -> Method:box.ts:Box.asserted',
      ],
    );
  }, 120_000);

  it('leaves indirect field signatures unknown while preserving ownership on replay', async () => {
    await assertCachedCalls(
      {
        'app.ts': `type Handler = (value: string) => void;
interface Indirect { (value: string): void }
function send() {}
class C {
  handle: Handler = () => {};
  static asserted = (() => send()) as Handler;
  indirect: Indirect = function (s: string, extra?: number): number { return 1; };
  direct: (s: string) => void = () => {};
  plain = (): number => 42;
  use() { this.handle('x'); C.asserted('a'); this.indirect('y'); this.direct('a'); this.plain(); }
}
class Pair { static field: Handler = (x: string) => {}; field: Handler = () => {}; }
function usePair(p: Pair) { p.field('s'); Pair.field('s'); }`,
        'js.js': 'class JS { event = (n) => 42; }',
      },
      [
        ...['handle', 'asserted', 'indirect', 'direct', 'plain'].map(
          (field) => `Method:app.ts:C.use#0 -> Method:app.ts:C.${field}`,
        ),
        'Method:app.ts:C.asserted -> Function:app.ts:send',
        'Function:app.ts:usePair -> Method:app.ts:Pair.field#0@12:56',
        'Function:app.ts:usePair -> Method:app.ts:Pair.field#1@12:13',
      ],
      ({ graph }) => {
        for (const [field, isStatic] of [
          ['C.handle', false],
          ['C.asserted', true],
          ['C.indirect', false],
          ['Pair.field#0@12:56', false],
          ['Pair.field#1@12:13', true],
        ] as const) {
          const props = graph.getNode(`Method:app.ts:${field}`)?.properties;
          expect(props?.isStatic).toBe(isStatic);
          expect(props?.visibility).toBe('public');
          expect(props?.parameterCount).toBeUndefined();
          expect(props?.requiredParameterCount).toBeUndefined();
          expect(props?.parameterTypes).toBeUndefined();
          expect(props?.returnType).toBeUndefined();
        }
        expect(graph.getNode('Method:app.ts:C.direct')?.properties).toMatchObject({
          parameterCount: 1,
          parameterTypes: ['string'],
          returnType: 'void',
        });
        expect(graph.getNode('Method:app.ts:C.plain')?.properties).toMatchObject({
          parameterCount: 0,
          returnType: 'number',
        });
        expect(graph.getNode('Method:js.js:JS.event')?.properties.parameterCount).toBe(1);
      },
    );
  }, 120_000);

  it('uses the public signature of a callable field before inferring from its body', async () => {
    await assertCachedCalls(
      {
        'form.ts': `type Handler = (n: number) => void;
class Form {
  write: (n: number, text?: string) => void = () => {};
  send = (n: number) => n;
  single = (n => n) satisfies (n: number) => number;
  pair = (n: number, m: number) => n + m;
  notify = (() => {}) as Handler;
  log = (n: number, ...rest: number[]) => n;
  count = (() => {}) as (n: number) => void;
  good() { this.write(1); this.send(2); this.notify(3); }
  full() { this.write(1, 'value'); }
  exact() { this.single(1); this.pair(1, 2); }
  incomplete() { this.single(); this.pair(1); }
  surplus() { this.single(1, 2); this.pair(1, 2, 3); }
  variadic() { this.log(1, 2, 3); this.count(1); }
  missing() { this.write(); this.send(); this.log(); this.count(); }
  extra() { this.write(1, 'value', 3); this.send(1, 2); }
  indirect(xs: Form[]) { xs[0].notify(1); }
}`,
      },
      [
        'Method:form.ts:Form.good#0 -> Method:form.ts:Form.write',
        'Method:form.ts:Form.good#0 -> Method:form.ts:Form.send',
        'Method:form.ts:Form.good#0 -> Method:form.ts:Form.notify',
        'Method:form.ts:Form.full#0 -> Method:form.ts:Form.write',
        'Method:form.ts:Form.exact#0 -> Method:form.ts:Form.single',
        'Method:form.ts:Form.exact#0 -> Method:form.ts:Form.pair',
        'Method:form.ts:Form.variadic#0 -> Method:form.ts:Form.log',
        'Method:form.ts:Form.variadic#0 -> Method:form.ts:Form.count',
        'Method:form.ts:Form.indirect#1 -> Method:form.ts:Form.notify',
      ],
    );
  }, 120_000);

  it.each(['Form.ts', 'Form.vue'])(
    '%s resolves a computed field under a type assertion',
    async (file) => {
      const source = `function save() {}
class Form {
  ["submit"] = (() => save()) as () => void;
  send() { this.submit(); }
}`;
      const script = file.endsWith('.vue') ? `<script lang="ts">\n${source}\n</script>` : source;
      const send = file.endsWith('.vue') ? 'send' : 'send#0';
      await assertCachedCalls({ [file]: script }, [
        `Method:${file}:Form.${send} -> Method:${file}:Form.submit`,
        `Method:${file}:Form.submit -> Function:${file}:save`,
      ]);
    },
  );

  it('TypeScript: calls in the field body belong to the field, not to the class', async () => {
    const edges = await callEdgeIdsFor(
      'form.ts',
      'export function target(): void {}\n' +
        'export class Form {\n' +
        '  submit = async () => { target(); };\n' +
        '  #cancel = function () { target(); };\n' +
        '  reset =\n    () => {\n      target();\n    };\n' +
        '}\n',
    );

    expect(edges).toEqual([
      'rel:CALLS:Method:form.ts:Form.#cancel->Function:form.ts:target',
      'rel:CALLS:Method:form.ts:Form.reset->Function:form.ts:target',
      'rel:CALLS:Method:form.ts:Form.submit->Function:form.ts:target',
    ]);
  });

  it('TypeScript: a call reaches the receiver class field, not a same-named one above it', async () => {
    const targets = await callTargetsFor(
      'save.ts',
      'export class First {\n  save = () => 1;\n}\n' +
        'export class Second {\n  save = () => 2;\n  run() { return this.save(); }\n}\n',
    );

    expect(targets).toEqual(['Method:save.ts:Second.save']);
  });
});

it('propagates callbacks only into accepted calls at the complete expression range', async () => {
  const source = `function bad() {}
function good() {}
function third() {}
function first(callback: () => void) { callback(); }
function second(callback: () => void) { callback(); }
function inner(callback: () => void) { callback(); return () => 1; }
export function invalid() { first<string>(bad); }
export function valid() { second(good); }
export function nested() { inner(third)<string>(); }`;
  await assertCachedCalls(
    { 'app.ts': source },
    [
      'Function:app.ts:valid -> Function:app.ts:second',
      'Function:app.ts:second -> Function:app.ts:good',
      'Function:app.ts:nested -> Function:app.ts:inner',
      'Function:app.ts:inner -> Function:app.ts:third',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (usedWorkerPool) compilerReport(repoPath, ['app.ts:7:34 TS2558', 'app.ts:9:40 TS2558']);
    },
  );
});
