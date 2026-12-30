import { assertCachedCalls, assertCallAt } from '../../../support/cached-calls.js';
import { expect, it } from '../../../support/fixtures.js';
import { callableCallSiteLines } from '../../../../../test/helpers/callable-value-flow.js';

for (const file of ['app.jsx', 'app.tsx']) {
  it('preserves component aliases and rejects shadowed or dynamic tags in ' + file, async () => {
    const erased = file.endsWith('.tsx')
      ? `import type * as Types from './ui.js';
export function erased() { const Card = Types.View; return <Card />; }`
      : '';
    await assertCachedCalls(
      {
        'ui.js': `export function View() { return null; }
function Private() { return null; }`,
        'decoy.js': `export function View() { return null; }
export function Private() { return null; }`,
        [file]: `import * as ui from './ui.js';
import { View } from './ui.js';
export function render() {
  const Card = ui.View;
  const Banner = View;
  const label = View;
  return [<Card />, <Card></Card>, <Banner />, <View />, <label />, <Panel-hint />];
}
export function shadow(ui) { const Card = ui.View; return <Card />; }
export function replaced(next) { let Card = ui.View; Card = next; return <Card />; }
export function hidden() { const Card = ui.Private; return <Card />; }
export function dynamic(key) { const Card = ui[key]; return <Card />; }
${erased}`,
      },
      Array(4).fill(`Function:${file}:render -> Function:ui.js:View`),
    );
  });

  it('preserves a saved callee across same-block writes in ' + file, async () => {
    const receivers = file.endsWith('.tsx')
      ? `class Service { run() {} }
export function typed(a: Service, b: Service) { let current: Service = a; current = b; current.run(); }
export function typedCopy(b: Service) { let current: Service; current = b; const copy = current; copy.run(); }`
      : '';
    await assertCachedCalls(
      {
        'ui.js': 'export function View() { return null; }\nexport function Next() { return null; }',
        [file]: `import * as ui from './ui.js';
import { View, Next } from './ui.js';
export function before(next) { let Card=ui.View; const saved=<Card/>;Card=next;return [saved,<Card/>]; }
export function copied(next) { let Card=View;Card=next;const Saved=Card;return <Saved/>; }
export function named() { let Card=ui.View;Card=Next;return Card(); }
export function saved() { let Card=View;const Saved=Card;Card=ui.Next;return [<Card/>,<Saved/>]; }
export function repeat(next) { let Card;Card=ui.View;Card=next;Card=Next;return <Card/>; }
export function chain() { let Card=ui.View;let Other=ui.Next;Card=Other;Other=ui.View;return <Card/>; }
export function shadow(next) { let Card=View;{let Card=ui.Next;Card=next;}return <Card/>; }
${receivers}`,
      },
      [
        `Function:${file}:before -> Function:ui.js:View`,
        `Function:${file}:named -> Function:ui.js:Next`,
        `Function:${file}:saved -> Function:ui.js:View`,
        `Function:${file}:saved -> Function:ui.js:Next`,
        `Function:${file}:repeat -> Function:ui.js:Next`,
        `Function:${file}:chain -> Function:ui.js:Next`,
        `Function:${file}:shadow -> Function:ui.js:View`,
        ...(receivers
          ? [
              `Function:${file}:typed -> Method:${file}:Service.run#0`,
              `Function:${file}:typedCopy -> Method:${file}:Service.run#0`,
            ]
          : []),
      ],
    );
  });

  it(
    'separates namespace member arguments from other receivers and local names in ' + file,
    async () => {
      await assertCachedCalls(
        {
          'a.js': 'export function View() {return null;}',
          'b.js': 'export function View() {return null;}',
          [file]: `import * as a from './a.js';
import * as b from './b.js';
function View() { return null; }
function one(cb) {cb();}
function two(cb) {cb();}
function three(cb) {cb();}
export function caller() {one(a.View);two(b.View);three(View);}
export function comment() {const Card=a /* dot */ . View;return <Card/>;}
export function receiver() {const Card=\\u0061.View;return <Card/>;}
export function property() {const Card=a.V\\u0069ew;return <Card/>;}
export function optional() {const Card=a?.View;return <Card/>;}
export function grouped() {const Card=(a).View;return <Card/>;}
export function shadow(a) {const Card=a.View;return <Card/>;}
export function unknown(get) {const Card=get().View;return <Card/>;}`,
        },
        [
          ...['one', 'two', 'three'].map(
            (name) => `Function:${file}:caller -> Function:${file}:${name}`,
          ),
          `Function:${file}:one -> Function:a.js:View`,
          `Function:${file}:two -> Function:b.js:View`,
          `Function:${file}:three -> Function:${file}:View`,
          ...['comment', 'receiver', 'property', 'optional', 'grouped'].map(
            (name) => `Function:${file}:${name} -> Function:a.js:View`,
          ),
        ],
      );
    },
  );

  it(
    'keeps callback order across repeated var declarations and exported bindings in ' + file,
    async () => {
      await assertCachedCalls(
        {
          'ui.js':
            'export function View(){return null;}\nexport function Next(){return null;}\nexport function Last(){return null;}',
          [file]: `import * as ui from './ui.js';
export function repeated() {var Card=ui.View; Card=ui.Next; const saved=<Card/>; var Card; Card=ui.Last; return [saved,<Card/>];}
export function restarted() {var Card=ui.View; Card=ui.Next; const saved=<Card/>; var Card=ui.Last; return [saved,<Card/>];}
export function started() {var Card=ui.View; var Card=ui.Last; return <Card/>;}
export function unchanged() {var Card=ui.View;Card=ui.Next;var Card; return <Card/>;}
export function blank() {var Card;Card=ui.View;var Card=ui.Next;var Card;return <Card/>;}
export let Card = ui.View; Card = ui.Next; export const node = <Card/>;
export function isolated(){let Card=ui.View;{Card=ui.Next;return <Card/>;}}
export function inherited(){let Card=ui.Next;{var different=ui.View;}return <Card/>;}`,
        },
        [
          `File:${file} -> Function:ui.js:Next`,
          ...['repeated', 'restarted', 'started'].map(
            (name) => `Function:${file}:${name} -> Function:ui.js:Last`,
          ),
          ...['repeated', 'restarted', 'unchanged', 'blank', 'isolated', 'inherited'].map(
            (name) => `Function:${file}:${name} -> Function:ui.js:Next`,
          ),
        ],
      );
    },
  );

  it('keeps earlier and later component calls distinct across 33 targets in ' + file, async () => {
    const names = Array.from({ length: 33 }, (_, i) => 'Voice' + i);
    const declarations = names.map((name) => 'function ' + name + '(){return null;}').join('\n');
    const tail = names
      .slice(2)
      .map((name) => 'Card=' + name + ';')
      .join('');
    const run = (name: string, value: string) => `export function ${name}(){
      let Card=Voice0;
      ${('Card=' + value + ';').repeat(33)}
      const saved=<Card/>;
      ${tail}
      return [saved,<Card/>];
    }`;
    await assertCachedCalls(
      {
        [file]: [
          declarations,
          run('crossing', 'Voice1'),
          run('reverse', 'alias'),
          'const alias=Voice1;',
        ].join('\n'),
      },
      ['crossing', 'reverse'].flatMap((name) => [
        `Function:${file}:${name} -> Function:${file}:Voice1`,
        `Function:${file}:${name} -> Function:${file}:Voice32`,
      ]),
      (result) => {
        expect(callableCallSiteLines(result, 'crossing', 'Voice1')).toEqual([37]);
        expect(callableCallSiteLines(result, 'crossing', 'Voice32')).toEqual([39]);
        expect(callableCallSiteLines(result, 'reverse', 'Voice1')).toEqual([44]);
        expect(callableCallSiteLines(result, 'reverse', 'Voice32')).toEqual([46]);
      },
    );
  });

  it('counts distinct callback targets without merging successive writes in ' + file, async () => {
    const repeats = 'Card=ui.Next;'.repeat(32);
    const alternates = 'Card=ui.Next;Card=ui.View;'.repeat(20);
    await assertCachedCalls(
      {
        'ui.js': 'export function View() {return null;}\nexport function Next() {return null;}',
        [file]: `import * as ui from './ui.js';
export function repeated() {let Card=ui.View;const early=<Card/>;${repeats}return [early, <Card/>];}
export function switched() {let Card=ui.View;${alternates}Card=ui.Next;return <Card/>;}`,
      },
      [
        `Function:${file}:repeated -> Function:ui.js:View`,
        `Function:${file}:repeated -> Function:ui.js:Next`,
        `Function:${file}:switched -> Function:ui.js:Next`,
      ],
    );
  });

  it(
    'separates definite callback writes from closures with unknown invocation order in ' + file,
    async () => {
      const service = file.endsWith('.tsx')
        ? `class Service { run() {} }
function consume(value: Service) { return value.run(); }
export function typed(a: Service,b: Service){let c: Service=a;c=b;consume(c);c.run();}
export function saved(a: Service,b: Service){let c: Service=a;c=b;const copy=c;consume(copy);copy.run();}`
        : '';
      await assertCachedCalls(
        {
          'ui.js': 'export function View(){return null;}\nexport function Next(){return null;}',
          [file]: `import * as ui from './ui.js';
function show(Pick) { return <Pick/>; }
export function later(){let Card=ui.View;const render=()=> <Card/>;Card=ui.Next;return [<Card/>,render];}
export function take(){let Pick=ui.View;Pick=ui.Next;return show(Pick);}
export function either(flag){let Card=ui.View;const read=()=> <Card/>;if (flag) read();Card=ui.Next;return [<Card/>,read];}
${service}`,
        },
        [
          `Function:${file}:show -> Function:ui.js:Next`,
          `Function:${file}:take -> Function:${file}:show`,
          `Function:${file}:later -> Function:ui.js:Next`,
          `Function:${file}:either -> Function:ui.js:Next`,
          `Function:${file}:either -> Function:${file}:either.read@4:46`,
          ...(service
            ? [
                `Function:${file}:typed -> Function:${file}:consume`,
                `Function:${file}:saved -> Function:${file}:consume`,
                ...['consume', 'typed', 'saved'].map(
                  (name) => `Function:${file}:${name} -> Method:${file}:Service.run#0`,
                ),
              ]
            : []),
        ],
      );
    },
  );

  it('binds unescaped local object methods to their own declarations in ' + file, async () => {
    const method = ' -> Method:' + file + ':';
    const local = 'Function:' + file + ':local' + method + 'local.';
    const shadow = 'Function:' + file + ':shadow' + method + 'shadow.View@';
    await assertCachedCalls(
      {
        [file]: `export function local() {
  const ui = { View() { return null; }, label() { return 'local'; } };
  return [ui.View(), ui.label(), <ui.View />, <ui.View></ui.View>];
}
export function shadow() {
  const ui = { View() { return null; } };
  { const ui = { View() { return 1; } }; ui.View(); }
  return <ui.View />;
}
export function mutate(next) {
  const ui = { View() { return null; } };
  ui.View = next;
  return <ui.View />;
}
export function escape(next) {
  const ui = { View() { return null; } };
  const copy = ui;
  copy.View = next;
  return ui.View();
}
export function accessor() {
  const ui = { get View() { return () => null; } };
  return <ui.View />;
}
export function spread(extra) {
  const ui = { View() { return null; }, ...extra };
  return ui.View();
}
export function unknown(name) {
  const ui = { View() { return null; }, [name]() {} };
  return <ui.View />;
}`,
        'decoy.js': 'export function View() {}\nexport function label() {}',
      },
      [
        local + 'View@1:15#0',
        local + 'label@1:40#0',
        local + 'View@1:15#0',
        local + 'View@1:15#0',
        shadow + '5:15#0',
        shadow + '6:17#0',
      ],
    );
  });
}

it('preserves JavaScript method calls through data reads and paired tags', async () => {
  await assertCachedCalls(
    {
      'page.jsx': `export function split(){ const ui={ log(){return arguments.length}, get(x){return x} }; ui.log(1,2); ui.get(); }
export function nested(){const ui={api:{get(x){return x}}}; ui.api.get()}
export function paired(){const ui={ section:{View(){}}, direct(){} }; ui.direct(); return <ui.section.View></ui.section.View>;}
export function short(){const ui={ section:{View(){}}, direct(){} }; ui.direct(); return <ui.section.View/>;}
export function saved(){const ui={View(){}};const Saved=ui.View;ui.View();return <Saved/>;}
export function replaced(next){const ui={ expose(){return super.valueOf()}, View(){} }; ui.expose().View=next; ui.View();}
export function returned(next){const ui={ expose(){return this}, View(){} }; ui.expose().View=next; ui.View();}`,
    },
    [
      'Function:page.jsx:split -> Method:page.jsx:split.log@0:36#0',
      'Function:page.jsx:split -> Method:page.jsx:split.get@0:68#1',
      'Function:page.jsx:nested -> Method:page.jsx:nested.get@1:40#1',
      'Function:page.jsx:paired -> Method:page.jsx:paired.direct@2:56#0',
      'Function:page.jsx:paired -> Method:page.jsx:paired.View@2:45#0',
      'Function:page.jsx:short -> Method:page.jsx:short.direct@3:55#0',
      'Function:page.jsx:short -> Method:page.jsx:short.View@3:44#0',
      'Function:page.jsx:saved -> Method:page.jsx:saved.View@4:34#0',
      'Function:page.jsx:saved -> Method:page.jsx:saved.View@4:34#0',
      // expose runs on the original object before the assignment replaces View.
      'Function:page.jsx:returned -> Method:page.jsx:returned.expose@6:42#0',
    ],
    ({ graph }) =>
      assertCallAt(
        graph,
        'Function:page.jsx:returned',
        'Method:page.jsx:returned.expose@6:42#0',
        '7:77:7:88',
      ),
  );
});

it('resolves a method only if the receiver is visible across a dynamic scope', async () => {
  await assertCachedCalls(
    {
      'page.cjs': `function dyn(env) { const ui = { View() {} }; with(env){ ui.View() } }
function inside(env) { with (env){ const ui = { View() {} }; ui.View() } }
function outside(env) { const ui = { View() {} }; ui.View();with (env){ dummy(); } }
function nested(env) { const ui = { panel:{ View() {} } }; with (env){ ui.panel.View() } }
function local(env) { with (env){ const ui = { panel:{ View() {} } }; ui.panel.View() } }`,
    },
    [
      'Function:page.cjs:inside -> Method:page.cjs:inside.View@1:48#0',
      'Function:page.cjs:outside -> Method:page.cjs:outside.View@2:37#0',
      'Function:page.cjs:local -> Method:page.cjs:local.View@4:55#0',
    ],
  );
});

it('checks the declared parameter types and arity of a local object method', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export function numbers() {
  const registry = { apply(value: string) {return value;} };
  registry.apply(1);
  registry.apply();
  registry.apply('valid');
}`,
    },
    ['Function:app.ts:numbers -> Method:app.ts:numbers.apply@1:21#1'],
  );
});
