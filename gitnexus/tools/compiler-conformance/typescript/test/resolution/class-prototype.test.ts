import { assertCachedCalls } from '../../../support/cached-calls.js';
import { it } from '../../../support/fixtures.js';

it('resolves escaped and parenthesized copies of this without picking an unrelated literal', async () => {
  const source = String.raw`export class Left {save(){return 1}}
export class Right {save(){return 2}}
export class Decoy {save(){return 3}}
export function run(){return new Decoy()}
export const obj={run}
export class Desk {
 run(){return new Left()}
 static run(){return new Right()}
 read(){const r\u0065f=this;return ref.run().save()}
 static read(){const ref=(this);return r\u0065f.run().save()}
 wrapped(){const ref=((this));return ref?.run?.()?.save()}
 chained(){const saved=this;const ref=saved;return ref.run().save()}
 static chained(){const saved=this;const mid=(saved);const ref=mid;return ref.run().save()}
 original(){const first=this;const second=first;const third=first;return second.run().save()}
 different(){const saved=this;const ref=obj;return ref.run()}
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const cls = 'Class:' + file + ':';
    const method = 'Method:' + file + ':';
    const desk = method + 'Desk.';
    expected.push(
      'Function:' + file + ':run -> ' + cls + 'Decoy',
      desk + 'run#0@7:1 -> ' + cls + 'Left',
      desk + 'run#0@8:1 -> ' + cls + 'Right',
      desk + 'read#0@9:1 -> ' + desk + 'run#0@7:1',
      desk + 'read#0@9:1 -> ' + method + 'Left.save#0',
      desk + 'read#0@10:1 -> ' + desk + 'run#0@8:1',
      desk + 'read#0@10:1 -> ' + method + 'Right.save#0',
      desk + 'wrapped#0 -> ' + desk + 'run#0@7:1',
      desk + 'wrapped#0 -> ' + method + 'Left.save#0',
      desk + 'chained#0@12:1 -> ' + desk + 'run#0@7:1',
      desk + 'chained#0@12:1 -> ' + method + 'Left.save#0',
      desk + 'chained#0@13:1 -> ' + desk + 'run#0@8:1',
      desk + 'chained#0@13:1 -> ' + method + 'Right.save#0',
      desk + 'original#0 -> ' + desk + 'run#0@7:1',
      desk + 'original#0 -> ' + method + 'Left.save#0',
      desk + 'different#0 -> Function:' + file + ':run',
    );
  }
  await assertCachedCalls(files, expected);
});

it('keeps constant copies of this on the correct class side', async () => {
  const source = `export class Left {save(){return 1}}
export class Right {save(){return 2}}
export class Decoy {save(){return 3}}
export function run(){return new Decoy()}
export function assigned(){return new Right()}
export class Desk {
 run(){return new Left()}
 static run(){return new Right()}
 pick(){const ref=this;return ref.run().save()}
 static pick(){const ref=this;return ref.run().save()}
 escaped(){patch(this);const ref=this;return ref.run().save()}
 shadow(){const ref=this;{const ref=new Hidden();return ref.run().save()}}
}
class Hidden {run(){return new Decoy()}}
function patch(item){ item.run=assigned }
export class Mutable {
 run(){return new Left()}
 prior(){const ref=this;ref.run=assigned;return ref.run().save()}
 maybe(flag=false){const ref=this;if(flag)ref.run=assigned;return ref.run().save()}
}
export class Created {
 constructor(){patch(this)}
 run(){return new Left()}
 static run(){return new Right()}
 read(){const ref=this;return ref.run().save()}
 static inspect(){const ref=this;return ref.run().save()}
}
class Installer {constructor(item){item.run=assigned}}
export class Replaced {
 static {const alias=this;new Installer(alias)}
 static run(){return new Left()}
 static read(){const ref=this;return ref.run().save()}
 constructor(){const alias=this;alias.replace()}
 replace(){patch(this)}
 run(){return new Left()}
 read(){const ref=this;return ref.run().save()}
}`;
  const files = { 'typed.ts': source, 'plain.js': source };
  const expected: string[] = [];
  for (const file of Object.keys(files)) {
    const fn = 'Function:' + file + ':';
    const cls = 'Class:' + file + ':';
    const method = 'Method:' + file + ':';
    expected.push(
      fn + 'assigned -> ' + cls + 'Right',
      fn + 'run -> ' + cls + 'Decoy',
      method + 'Desk.run#0@7:1 -> ' + cls + 'Left',
      method + 'Desk.run#0@8:1 -> ' + cls + 'Right',
      method + 'Desk.pick#0@9:1 -> ' + method + 'Desk.run#0@7:1',
      method + 'Desk.pick#0@9:1 -> ' + method + 'Left.save#0',
      method + 'Desk.pick#0@10:1 -> ' + method + 'Desk.run#0@8:1',
      method + 'Desk.pick#0@10:1 -> ' + method + 'Right.save#0',
      method + 'Desk.escaped#0 -> ' + fn + 'patch',
      method + 'Desk.shadow#0 -> ' + cls + 'Hidden',
      method + 'Desk.shadow#0 -> ' + method + 'Decoy.save#0',
      method + 'Desk.shadow#0 -> ' + method + 'Hidden.run#0',
      method + 'Hidden.run#0 -> ' + cls + 'Decoy',
      method + 'Mutable.prior#0 -> ' + fn + 'assigned',
      method + 'Mutable.prior#0 -> ' + method + 'Right.save#0',
      method + 'Mutable.run#0 -> ' + cls + 'Left',
      method + 'Created.constructor#0 -> ' + fn + 'patch',
      method + 'Created.run#0@23:1 -> ' + cls + 'Left',
      method + 'Created.run#0@24:1 -> ' + cls + 'Right',
      method + 'Created.inspect#0 -> ' + method + 'Created.run#0@24:1',
      method + 'Created.inspect#0 -> ' + method + 'Right.save#0',
      cls + 'Replaced -> ' + cls + 'Installer',
      method + 'Replaced.run#0@31:1 -> ' + cls + 'Left',
      method + 'Replaced.constructor#0 -> ' + method + 'Replaced.replace#0',
      method + 'Replaced.replace#0 -> ' + fn + 'patch',
      method + 'Replaced.run#0@35:1 -> ' + cls + 'Left',
    );
  }
  await assertCachedCalls(files, expected);
});

it('does not infer a result from an unknown JavaScript field signature', async () => {
  await assertCachedCalls(
    {
      'app.js': `export class Decoy {save(){return 2}}
export class Desk {run=()=>JSON.parse("{}");read(){return this.run().save()}}`,
    },
    ['Method:app.js:Desk.read#0 -> Method:app.js:Desk.run'],
  );
});

it('checks the declared call signature when an installed function ignores an argument', async () => {
  const fn = 'Function:app.ts:';
  const method = 'Method:app.ts:';
  await assertCachedCalls(
    {
      'app.ts': `export class Before {save(){return 1}}
export class After {save(){return 2}}
export function other(){return new After()}
export class Client {
  constructor(){this.read=other}
  read(x:string){return new Before()}
  invoke(){return this.read('ok').save()}
  invalid(){return this.read().save()}
}
export function direct(){return new Client().read('s').save()}
export function directBad(){return new Client().read().save()}
export function directNum(){return new Client().read(42).save()}
export function local(){const x=new Client();return x.read('s').save()}
export function localBad(){const x=new Client();return x.read().save()}
export function localNum(){const x=new Client();return x.read(1).save()}`,
    },
    [
      fn + 'other -> Class:app.ts:After',
      method + 'Client.read#1 -> Class:app.ts:Before',
      ...['direct', 'local', 'directBad', 'localBad', 'directNum', 'localNum'].map(
        (name) => fn + name + ' -> Class:app.ts:Client',
      ),
      ...[fn + 'direct', fn + 'local', method + 'Client.invoke#0'].flatMap((source) => [
        source + ' -> ' + fn + 'other',
        source + ' -> ' + method + 'After.save#0',
      ]),
    ],
  );
});

it('checks the public overloads before following an installed method', async () => {
  const fn = 'Function:app.ts:';
  const method = 'Method:app.ts:';
  await assertCachedCalls(
    {
      'app.ts': `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export function other(){return new Data()}
export class Desk {
  run(x:string):Service;
  run(x:number):Service;
  run(x:unknown){return new Service()}
  static run(x:boolean):Service;
  static run(x:object):Service;
  static run(x:unknown){return new Service()}
  read(){this.run=other;return this.run('ok').save()}
  static check(){this.run=other;return this.run(true).save()}
  maybe(flag=false){if(flag)this.run=other;return this.run(1).save()}
  wrong(){this.run=other;return this.run(true).save()}
  static wrongSide(){this.run=other;return this.run(1).save()}
  missing(){this.run=other;return this.run().save()}
  original(){return this.run(1).save()}
}
export class Child extends Desk {
  read(){const ref=this;ref.run=other;return ref.run(1).save()}
}
export class Client {
  constructor(){this.run=other}
  run(x:string):Service;
  run(x:number):Service;
  run(x:string|number){return new Service()}
  read(){return this.run(1).save()}
}
export function local(){const x=new Client();return x.run('ok').save()}
export function direct(){return new Client().run('ok').save()}
export class Next extends Client {}
export function inherited(){return new Next().run(1).save()}`,
    },
    [
      fn + 'other -> Class:app.ts:Data',
      fn + 'inherited -> Class:app.ts:Next',
      ...['Desk.run#1@7:2', 'Desk.run#1@10:2', 'Client.run#1'].map(
        (id) => method + id + ' -> Class:app.ts:Service',
      ),
      method + 'Desk.original#0 -> ' + method + 'Desk.run#1@7:2',
      method + 'Desk.original#0 -> ' + method + 'Service.save#0',
      ...[fn + 'local', fn + 'direct'].map((source) => source + ' -> Class:app.ts:Client'),
      ...[
        method + 'Desk.check#0',
        ...['Desk', 'Child', 'Client'].map((owner) => method + owner + '.read#0'),
        fn + 'local',
        fn + 'direct',
        fn + 'inherited',
      ].flatMap((source) => [
        source + ' -> ' + fn + 'other',
        source + ' -> ' + method + 'Data.save#0',
      ]),
    ],
  );
});

it('validates tuple spreads before an installed function ignores trailing arguments', async () => {
  const fn = 'Function:app.ts:';
  const method = 'Method:app.ts:';
  await assertCachedCalls(
    {
      'app.ts': `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export function other(){return new Data()}
export function picked(id:number){return new Data()}
export class Split {
  run(a:number,b:string){return new Service()}
  first(){const xs=[1,'ok'] as const;this.run=picked;return this.run(...xs).save()}
  tail(){const xs=['ok'] as const;this.run=picked;return this.run(1,...xs).save()}
  arg(xs:[number,string]){this.run=picked;return this.run(...xs).save()}
  original(){const xs=[1,'ok'] as const;return this.run(...xs).save()}
  wrong(){const xs=['wrong',1] as const;this.run=other;return this.run(...xs).save()}
  short(){const xs=[1] as const;this.run=picked;return this.run(...xs).save()}
  many(){const xs=[1,'ok',true] as const;this.run=other;return this.run(...xs).save()}
  open(xs:Array<number|string>){this.run=other;return this.run(...xs).save()}
}
export class Over {
  run(x:number):Service;
  run(x:string):Service;
  run(x:unknown){return new Service()}
  zero(){const xs=[1] as const;this.run=other;return this.run(...xs).save()}
}`,
    },
    [
      fn + 'other -> Class:app.ts:Data',
      fn + 'picked -> Class:app.ts:Data',
      method + 'Split.run#2 -> Class:app.ts:Service',
      method + 'Over.run#1 -> Class:app.ts:Service',
      method + 'Split.original#0 -> ' + method + 'Split.run#2',
      method + 'Split.original#0 -> ' + method + 'Service.save#0',
      method + 'Over.zero#0 -> ' + fn + 'other',
      method + 'Over.zero#0 -> ' + method + 'Data.save#0',
      ...['first#0', 'tail#0', 'arg#1'].flatMap((source) => [
        method + 'Split.' + source + ' -> ' + fn + 'picked',
        method + 'Split.' + source + ' -> ' + method + 'Data.save#0',
      ]),
    ],
  );
});

it('matches installed methods to public overloads of distinct arity on the correct side', async () => {
  const fn = 'Function:app.ts:';
  const method = 'Method:app.ts:';
  await assertCachedCalls(
    {
      'app.ts': `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export function other(){return new Data()}
export class Desk {
  run(x:string,n:number):Service;
  run(x:number):Service;
  run(...args:unknown[]){return new Service()}
  static run(x:boolean):Service;
  static run(x:object,s:string):Service;
  static run(...args:unknown[]){return new Service()}
  read(){const xs=['ok',1] as const;this.run=other;return this.run(...xs).save()}
  one(){this.run=other;return this.run(1).save()}
  static check(){this.run=other;return this.run(true).save()}
  maybe(flag=false){if(flag)this.run=other;return this.run(1).save()}
  wrong(){this.run=other;return this.run(true).save()}
  wrongCount(){this.run=other;return this.run('ok').save()}
  static wrongSide(){this.run=other;return this.run(1).save()}
  missing(){this.run=other;return this.run().save()}
  original(){return this.run(1).save()}
}
export class Child extends Desk {
  read(){const ref=this;ref.run=other;return ref.run(1).save()}
  static readStatic(){this.run=other;return this.run(true).save()}
}
export class Client {
  constructor(){this.run=other}
  run(x:string,n:number):Service;
  run(x:number):Service;
  run(...args:unknown[]){return new Service()}
  read(){return this.run(1).save()}
}
export function local(){const x=new Client();return x.run('ok',1).save()}
export function direct(){return new Client().run(1).save()}
export class Next extends Client {}
export function inherited(){return new Next().run(1).save()}`,
    },
    [
      fn + 'other -> Class:app.ts:Data',
      fn + 'inherited -> Class:app.ts:Next',
      ...['Desk.run#1@7:2', 'Desk.run#1@10:2', 'Client.run'].map(
        (id) => method + id + ' -> Class:app.ts:Service',
      ),
      method + 'Desk.original#0 -> ' + method + 'Desk.run#1@6:2',
      method + 'Desk.original#0 -> ' + method + 'Service.save#0',
      ...[fn + 'local', fn + 'direct'].map((source) => source + ' -> Class:app.ts:Client'),
      ...[
        ...[
          'Desk.check',
          'Desk.read',
          'Desk.one',
          'Child.read',
          'Child.readStatic',
          'Client.read',
        ].map((id) => method + id + '#0'),
        fn + 'local',
        fn + 'direct',
        fn + 'inherited',
      ].flatMap((source) => [
        source + ' -> ' + fn + 'other',
        source + ' -> ' + method + 'Data.save#0',
      ]),
    ],
  );
});

it('applies explicit type arguments to the selected overload before following its replacement', async () => {
  await assertCachedCalls(
    {
      'app.ts': `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export function other(){return new Data()}
export class Client {
 run<T extends string>(x:T,n:number):Service;
 run(x:number):Service;
 run(...args:unknown[]){return new Service()}
 pick(){this.run=other;return this.run<string>('ok',1).save()}
 literal(){this.run=other;return this.run<'one'>('one',1).save()}
 mismatch(){this.run=other;return this.run<'one'>('two',1).save()}
 plain(){this.run=other;return this.run(1).save()}
 bad(){this.run=other;return this.run(1,1).save()}
 typeBad(){this.run=other;return this.run<number>(1,1).save()}
 flag(){this.run=other;return this.run(true).save()}
 wrong(){this.run=other;return this.run<string>(1,1).save()}
 wrongCount(){this.run=other;return this.run<string>('ok').save()}
 wrongTypes(){this.run=other;return this.run<string,number>('ok',1).save()}
 badTail(){this.run=other;return this.run<string>('ok',true).save()}
 badSingle(){this.run=other;return this.run<number>(1).save()}
}
export class Solo {
 run<T extends string>(x:T){return new Service()}
 pick(){this.run=other;return this.run<string>('ok').save()}
 wrong(){this.run=other;return this.run<number>(1).save()}
}`,
    },
    [
      'Function:app.ts:other -> Class:app.ts:Data',
      'Method:app.ts:Client.run -> Class:app.ts:Service',
      'Method:app.ts:Solo.run#1 -> Class:app.ts:Service',
      'Method:app.ts:Solo.pick#0 -> Function:app.ts:other',
      'Method:app.ts:Solo.pick#0 -> Method:app.ts:Data.save#0',
      ...['pick', 'plain', 'literal'].flatMap((id) => [
        'Method:app.ts:Client.' + id + '#0 -> Function:app.ts:other',
        'Method:app.ts:Client.' + id + '#0 -> Method:app.ts:Data.save#0',
      ]),
    ],
  );
});

it('retains distinct public arities on an imported base class', async () => {
  await assertCachedCalls(
    {
      'model.ts': `export class Service {save(){return 1}}
export class Desk {
 run(x:number):Service;
 run(x:string,n:number):Service;
 run(...args:unknown[]){return new Service()}
}`,
      'app.ts': `import {Desk} from './model.js';
export class Data {save(){return 2}}
export function other(){return new Data()}
export class Child extends Desk {
 read(){this.run=other;return this.run(1).save()}
 pair(){this.run=other;return this.run('a',1).save()}
}`,
    },
    [
      'Function:app.ts:other -> Class:app.ts:Data',
      'Method:model.ts:Desk.run -> Class:model.ts:Service',
      ...['read', 'pair'].flatMap((id) => [
        'Method:app.ts:Child.' + id + '#0 -> Function:app.ts:other',
        'Method:app.ts:Child.' + id + '#0 -> Method:app.ts:Data.save#0',
      ]),
    ],
  );
});

it('retains the fixed constructor result of an installed generic function', async () => {
  await assertCachedCalls(
    {
      'api.ts': `export class Data {save(){return 2}}
export function other<T extends number>(){return new Data()}`,
      'app.ts': `import {other} from './api.js'
export class Data {save(){return 0}}
export class Service {save(){return 1}}
export class Client {
  run<T extends string>(x:T,n:number):Service;
  run(x:number):Service;
  run(...args:unknown[]){return new Service()}
  inferred(){this.run=other;return this.run(1).save()}
  explicit(){this.run=other;return this.run<string>('x',1).save()}
  invalid(){this.run=other;return this.run<number>(1,1).save()}
  maybe(flag:boolean){if(flag)this.run=other;return this.run(1).save()}
}
export function implicit(){return other().save()}
export function direct(){return other<1>().save()}
export function saved(){const value=other<number>();return value.save()}
export function wrong(){return other<string>().save()}
export function extra(){return other<1,2>().save()}
export function arg(){return other(1).save()}`,
    },
    [
      'Function:api.ts:other -> Class:api.ts:Data',
      'Method:app.ts:Client.run -> Class:app.ts:Service',
      ...[
        'Method:app.ts:Client.inferred#0',
        'Method:app.ts:Client.explicit#0',
        'Function:app.ts:implicit',
        'Function:app.ts:direct',
        'Function:app.ts:saved',
      ].flatMap((source) => [
        source + ' -> Function:api.ts:other',
        source + ' -> Method:api.ts:Data.save#0',
      ]),
    ],
  );
});

for (const file of ['app.js', 'app.ts']) {
  it('checks the declared this before trusting a method replacement in ' + file, async () => {
    const fn = 'Function:' + file + ':';
    const method = 'Method:' + file + ':';
    const cls = 'Class:' + file + ':';
    const typed = file === 'app.ts';
    const receiver = (name: string) => (typed ? 'this:' + name : '');
    const doc = (name: string) => (typed ? '' : '/** @this {' + name + '} */');
    const callback = typed ? ':()=>Service' : '';
    await assertCachedCalls(
      {
        [file]: `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export class Decoy {save(){return 3}}
export function original(){return new Service()}
export function fallback(){return new Decoy()}
export function other(){return new Data()}
export class Alt {
 get run(){return Math.random()<0.5?original:fallback}
 set run(f${callback}){}
 ${doc('Desk')}
 installed(${receiver('Desk')}){this.run=other;const self=this;return self.run().save()}
 shadow(){class Alt {run(){return 1}} this.run=other;return this.run().save()}
 static run(){return new Service()}
 ${doc('typeof Desk')}
 static blocked(${receiver('typeof Desk')}){this.run=other;const self=this;return self.run().save()}
}
export class Desk {
 run(){return new Service()}
 ${doc('Alt')}
 direct(${receiver('Alt')}){this.run=other;return this.run().save()}
 ${doc('Alt')}
 copied(${receiver('Alt')}){this.run=other;const self=this;return self.run().save()}
 ${doc('Alt')}
 before(${receiver('Alt')}){const self=this;self.run=other;return self.run().save()}
 shadow(){class D\\u0065sk {get run(){return original}set run(f${callback}){}} this.run=other;const self=this;return self.run().save()}
 generic${typed ? '<Desk>' : ''}(){const self=this;self.run=other;return self.run().save()}
 static get run(){return Math.random()<0.5?original:fallback}
 static set run(f${callback}){}
 ${doc('typeof Alt')}
 static directClass(${receiver('typeof Alt')}){this.run=other;return this.run().save()}
 ${doc('typeof Api')}
 copiedClass(${receiver('typeof Api')}){this.run=other;const self=this;return self.run().save()}
}
const Api=Alt;`,
      },
      [
        fn + 'original -> ' + cls + 'Service',
        fn + 'fallback -> ' + cls + 'Decoy',
        fn + 'other -> ' + cls + 'Data',
        method + 'Alt.run#0@13:1 -> ' + cls + 'Service',
        method + 'Desk.run#0@18:1 -> ' + cls + 'Service',
        ...[
          'Desk.shadow',
          'Desk.generic',
          'Alt.installed',
          'Desk.directClass',
          'Desk.copiedClass',
        ].flatMap((name) => [
          method + name + '#0 -> ' + fn + 'other',
          method + name + '#0 -> ' + method + 'Data.save#0',
        ]),
      ],
    );
  });

  it('keeps a known installation across a direct const copy of this in ' + file, async () => {
    const method = 'Method:' + file + ':';
    const fn = 'Function:' + file + ':';
    const cls = 'Class:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export function other(){return new Data()}
export class Desk {
 run(){return new Service()}
 direct(){this.run=other;const self=this;return self.run().save()}
 inline(){this.run=()=>new Data();const copy=this;return copy.run().save()}
 before(){const copy=this;this.run=other;return copy.run().save()}
 conditional(flag){if(flag)this.run=other;const self${file === 'app.ts' ? ':Desk' : ''}=this;return self.run().save()}
 combined(f){this.run=other;const ref${file === 'app.ts' ? ':Desk' : ''}=this, x=f(ref);return ref.run().save()}
 get pick(){this.run=different;return 0}
 destructure(){this.run=other;const {pick}=this;return this.run().save()}
}
export class Task {
 static run(){return new Service()}
 static read(){this.run=other;const ref=this;return ref.run().save()}
}
export function different(){return new Service()}`,
      },
      [
        fn + 'other -> ' + cls + 'Data',
        method + 'Desk.run#0 -> ' + cls + 'Service',
        method + 'Task.run#0 -> ' + cls + 'Service',
        fn + 'different -> ' + cls + 'Service',
        method + 'Desk.inline.run@6:10 -> ' + cls + 'Data',
        method + 'Desk.inline#0 -> ' + method + 'Desk.inline.run@6:10',
        method + 'Desk.inline#0 -> ' + method + 'Data.save#0',
        ...['Desk.direct', 'Desk.before', 'Task.read'].flatMap((name) => [
          method + name + '#0 -> ' + fn + 'other',
          method + name + '#0 -> ' + method + 'Data.save#0',
        ]),
      ],
    );
  });

  it('keeps member calls on named receivers out of the lexical namespace in ' + file, async () => {
    const fn = 'Function:' + file + ':';
    const typed = file === 'app.ts';
    const shape = typed ? ':{run:()=>number}' : '';
    await assertCachedCalls(
      {
        [file]: `export function run(){return 0}
export class Desk {run(){return 1}}
export function read(self${shape}){return self.run()}
export function invoke($this${shape}){return $this.run()}
export function bound(){const self=new Desk();return self.run()}
export function plain(){return run()}
${typed ? 'export function known(self:{run():number}){return self.run()}' : ''}`,
      },
      [
        fn + 'bound -> Class:' + file + ':Desk',
        fn + 'bound -> Method:' + file + ':Desk.run#0',
        fn + 'plain -> ' + fn + 'run',
        ...(typed ? [fn + 'known -> Method:' + file + ':known.run@6:28#0'] : []),
      ],
    );
  });

  it('keeps free calls separate from same-name writes to this in ' + file, async () => {
    const fn = 'Function:' + file + ':';
    const method = 'Method:' + file + ':';
    const cls = 'Class:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export class Decoy {save(){return 3}}
export function run(){return new Decoy()}
export function other(){return new Data()}
export class Desk {
 run(){return new Service()}
 written(){this.run=other;return run().save()}
 inline(){this.run=()=>new Data();return run().save()}
 kept(){return this.run().save()}
}`,
      },
      [
        fn + 'run -> ' + cls + 'Decoy',
        fn + 'other -> ' + cls + 'Data',
        method + 'Desk.run#0 -> ' + cls + 'Service',
        method + 'Desk.inline.run@8:10 -> ' + cls + 'Data',
        method + 'Desk.kept#0 -> ' + method + 'Desk.run#0',
        method + 'Desk.kept#0 -> ' + method + 'Service.save#0',
        ...['written', 'inline'].flatMap((name) => [
          method + 'Desk.' + name + '#0 -> ' + fn + 'run',
          method + 'Desk.' + name + '#0 -> ' + method + 'Decoy.save#0',
        ]),
      ],
    );
  });

  it('links a direct this assignment to the inline callback body in ' + file, async () => {
    const method = 'Method:' + file + ':';
    const data = 'Class:' + file + ':Data';
    const service = 'Class:' + file + ':Service';
    await assertCachedCalls(
      {
        [file]: `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export function run(){return new Service()}
export class Desk {
  run(x=1){return new Service()}
  direct(){this.run=()=>new Data();return this.run(1).save()}
  saved(){this.run=function(){return new Data()};const v=this.run();return v.save()}
  maybe(flag=false){if(flag)this.run=()=>new Data();return this.run().save()}
  kept(){return this.run().save()}
}
export class Child extends Desk {
  again(){this.run=()=>new Data();return this.run().save()}
}`,
      },
      [
        'Function:' + file + ':run -> ' + service,
        method + 'Desk.run#1 -> ' + service,
        method + 'Desk.kept#0 -> ' + method + 'Desk.run#1',
        method + 'Desk.kept#0 -> ' + method + 'Service.save#0',
        method + 'Desk.maybe.run@7:28 -> ' + data,
        ...[
          ['Desk.direct', '5:11'],
          ['Desk.saved', '6:10'],
          ['Child.again', '11:10'],
        ].flatMap(([name, at]) => [
          method + name + '.run@' + at + ' -> ' + data,
          method + name + '#0 -> ' + method + name + '.run@' + at,
          method + name + '#0 -> ' + method + 'Data.save#0',
        ]),
      ],
    );
  });

  it('separates computed class keys from field and method receivers in ' + file, async () => {
    const cls = 'Class:' + file + ':';
    const method = 'Method:' + file + ':';
    const read = 'Function:' + file + ':read';
    // Valid ECMAScript. TS1166 restricts the two field keys in checked
    // files, but the key calls still resolve to the hoisted function.
    await assertCachedCalls(
      {
        [file]: `export class Key { name(){return 'key'} }
export class Value { run(){return 2} name(){return 'wrong'} }
export class Host {
 [read().name()]=this.read().run()
 read(){return new Value()}
}
export class Static {
 static [read().name()]=this.read().run()
 static read(){return new Value()}
}
export class Method {
 [read().name()](){return this.read().run()}
 read(){return new Value()}
}
export function read(){return new Key()}`,
      },
      [
        read + ' -> ' + cls + 'Key',
        ...['Host', 'Static', 'Method'].flatMap((name) => [
          cls + name + ' -> ' + read,
          cls + name + ' -> ' + method + 'Key.name#0',
          cls + name + ' -> ' + method + name + '.read#0',
          cls + name + ' -> ' + method + 'Value.run#0',
          method + name + '.read#0 -> ' + cls + 'Value',
        ]),
      ],
    );
  });

  it('binds initializer calls before the constructor body and after super in ' + file, async () => {
    const lib = file === 'app.js' ? 'lib.js' : 'lib.ts';
    const method = 'Method:' + file + ':';
    const cls = 'Class:' + file + ':';
    const base = 'Method:' + lib + ':';
    const before = 'Class:' + lib + ':Before';
    const spare = 'Class:' + lib + ':Spare';
    const read = 'Function:' + file + ':read';
    const other = 'Function:' + lib + ':other';
    await assertCachedCalls(
      {
        [lib]: `export class Before { save(){return 1} }
export class After { save(){return 2} }
export class Spare { save(){return 3} }
export function other(){return new After()}
export class Parent { read(){return new Before()} }
export class Installed {
 constructor(){this.read=other}
 read(){return new Before()}
}
export class Conditional extends Parent {
 constructor(flag=false){super();if(flag)this.read=other}
}`,
        [file]: `import { Before, Spare, other, Parent, Installed, Conditional } from './lib.js'
export function read(){return new Spare()}
export class Initial {save(){return 0}}
export class Local {
 lexical=read().save()
 first=this.read().save()
 static direct=this.read()
 constructor(){this.read=other}
 read(){return new Initial()}
 static read(){return new Spare()}
}
export class Child extends Parent {
 before=this.read().save()
 constructor(){super();this.read=other}
}
export class Active extends Installed {after=this.read().save()}
export class Pending extends Conditional {uncertain=this.read().save()}
export class Changed {
 replace=(this.read=other)
 after=this.read().save()
 read(){return new Before()}
}`,
      },
      [
        other + ' -> Class:' + lib + ':After',
        base + 'Parent.read#0 -> ' + before,
        base + 'Installed.read#0 -> ' + before,
        read + ' -> ' + spare,
        method + 'Local.read#0@9:1 -> ' + cls + 'Initial',
        method + 'Local.read#0@10:1 -> ' + spare,
        method + 'Changed.read#0 -> ' + before,
        cls + 'Local -> ' + read,
        cls + 'Local -> ' + base + 'Spare.save#0',
        cls + 'Local -> ' + method + 'Local.read#0@9:1',
        cls + 'Local -> ' + method + 'Initial.save#0',
        cls + 'Local -> ' + method + 'Local.read#0@10:1',
        cls + 'Child -> ' + base + 'Parent.read#0',
        cls + 'Child -> ' + base + 'Before.save#0',
        cls + 'Active -> ' + other,
        cls + 'Active -> ' + base + 'After.save#0',
      ],
    );
  });

  it('withholds stale receivers across eager initializer writes in ' + file, async () => {
    const cls = 'Class:' + file + ':';
    const method = 'Method:' + file + ':';
    const fn = 'Function:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `export class Before { save(){return 1} }
export class After { save(){return 2} }
export function other(){return new After()}
export function keep(a=0,b=1){return b}
export class Changed {
 first=keep((this.read=other,1),this.read().save())
 read(){return new Before()}
}
export class Parent {
 read(){return new Before()}
 write(){this.read=other}
}
export class Child extends Parent { start=super.write(); check=this.read().save() }
export class Clear { mark='this'; check=keep(1,this.read().save()); read(){return new Before()} }`,
      },
      [
        fn + 'other -> ' + cls + 'After',
        cls + 'Changed -> ' + fn + 'keep',
        method + 'Changed.read#0 -> ' + cls + 'Before',
        method + 'Parent.read#0 -> ' + cls + 'Before',
        cls + 'Child -> ' + method + 'Parent.write#0',
        cls + 'Clear -> ' + fn + 'keep',
        cls + 'Clear -> ' + method + 'Clear.read#0',
        cls + 'Clear -> ' + method + 'Before.save#0',
        method + 'Clear.read#0 -> ' + cls + 'Before',
      ],
    );
  });

  it('withholds not-yet-initialized field calls in ' + file, async () => {
    const method = 'Method:' + file + ':';
    const cls = 'Class:' + file + ':';
    // Both early reads get TS2729. The later callback is initialized.
    await assertCachedCalls(
      {
        [file]: `export class Value {save(){return 1}}
export function other(){return new Value()}
export class Early {before=this.read().save(); read=()=>new Value()}
export class Copied {before=this.read().save(); read=other}
export class Ready {read=()=>new Value(); after=this.read().save()}`,
      },
      [
        'Function:' + file + ':other -> ' + cls + 'Value',
        method + 'Early.read -> ' + cls + 'Value',
        method + 'Ready.read -> ' + cls + 'Value',
        cls + 'Ready -> ' + method + 'Ready.read',
        cls + 'Ready -> ' + method + 'Value.save#0',
      ],
    );
  });

  it('tracks a method installed in the constructor across lexical shadows in ' + file, async () => {
    const lib = file === 'app.js' ? 'lib.js' : 'lib.ts';
    const method = 'Method:' + file + ':';
    const before = 'Class:' + file + ':Before';
    const selected = 'Function:' + lib + ':selected';
    await assertCachedCalls(
      {
        [lib]: `export class After { save(){return 2} }
export function selected(){return new After()}`,
        [file]: `import { selected as other } from './lib.js'
export class Before { save(){return 1} }
export function fallback(){return new Before()}
export class Client {
  constructor(){this.read=other}
  read(){return new Before()}
  run(){const other=fallback;return this.read().save()}
}
export class Parameter {
  constructor(other=fallback){this.read=other}
  read(){return new Before()} run(){return this.read()}
}
export class Conditional {
  constructor(flag=false){if(flag)this.read=other}
  read(){return new Before()} run(){return this.read()}
}
export class Inline {
  constructor(){this.read=()=>2}
  read(){return 1} run(){return this.read()}
}
export class Replaced {
  constructor(){this.read=other} reset(){this.read=fallback}
  read(){return new Before()} run(){return this.read()}
}
export class Peer {
  constructor(){this.next=other} next(){return new Before()}
  read(){return new Before()} run(){return this.read()}
}
export class Timing {
  init=this.read()
  constructor(){this.read=other}
  read(){return new Before()}
}
export class Access {
  get read(){return fallback} set read(fn){}
  constructor(){this.read=other}
  run(){return this.read()}
}
export class Both {
  constructor(){this.read=other}
  read(){return new Before()}
  static read(){return 1}
  run(){return this.read()}
  static use(){return this.read()}
}`,
      },
      [
        selected + ' -> Class:' + lib + ':After',
        'Function:' + file + ':fallback -> ' + before,
        ...['Client', 'Parameter', 'Conditional', 'Replaced', 'Peer', 'Timing'].map(
          (name) => method + name + '.read#0 -> ' + before,
        ),
        method + 'Peer.next#0 -> ' + before,
        method + 'Client.run#0 -> ' + selected,
        method + 'Client.run#0 -> Method:' + lib + ':After.save#0',
        method + 'Peer.run#0 -> ' + method + 'Peer.read#0',
        'Class:' + file + ':Timing -> ' + method + 'Timing.read#0',
        method + 'Both.read#0@41:2 -> ' + before,
        method + 'Both.run#0 -> ' + selected,
        method + 'Both.use#0 -> ' + method + 'Both.read#0@42:2',
      ],
    );
  });

  it('selects an installed method only for a proven constructed instance in ' + file, async () => {
    const lib = file === 'app.js' ? 'lib.js' : 'lib.ts';
    const fn = 'Function:' + file + ':';
    const installed = 'Function:' + lib + ':other';
    const method = 'Method:' + lib + ':';
    const cls = 'Class:' + lib + ':';
    await assertCachedCalls(
      {
        [lib]: `export class Before {save(){return 1}}
export class After {save(){return 2}}
export function other(){return new After()}
export class Client {
  constructor(){this.read=other}
  read(){return new Before()}
  static read(){return new Before()}
}
export class Peer {read(){return new Before()}}
export class Optional {
  constructor(flag=false){if(flag)this.read=other}
  read(){return new Before()}
}`,
        [file]: `import {Client, Peer, Before, Optional} from './lib.js'
export function spare(){return new Before()}
export function direct(){return new Client().read().save()}
export function stored(){const x=new Client();const other=spare;return x.read().save()}
export function early(){const x=new Client();const v=x.read();x.read=spare;return v}
export function late(){const x=new Client();x.read=spare;return x.read()}
export function alias(){const x=new Client();const y=x;y.read=spare;return x.read()}
export function unsafe(){const x=new Client();x.read=()=>new Before();return x.read()}
export function lexical(){const Client=Peer;return new Client().read()}
export function stat(){return Client.read()}
export function mutate(x){x.read=spare}
export function escaped(){const x=new Client();mutate(x);return x.read()}
export function uncertain(flag=false){let x=new Client();if(flag)x=new Peer();return x.read()}
export function separate(){Object.assign({}, {read:spare});return new Client().read()}
export function delayed(){function rewrite(){mutate(x)}const x=new Client();rewrite();return x.read().save()}
export function guarded(){return new Optional().read()}`,
      },
      [
        installed + ' -> ' + cls + 'After',
        fn + 'spare -> ' + cls + 'Before',
        ...['Client.read#0@6:2', 'Client.read#0@7:2', 'Peer.read#0', 'Optional.read#0'].map(
          (name) => method + name + ' -> ' + cls + 'Before',
        ),
        ...[
          'direct',
          'stored',
          'early',
          'late',
          'alias',
          'unsafe',
          'escaped',
          'uncertain',
          'separate',
          'delayed',
        ].map((name) => fn + name + ' -> ' + cls + 'Client'),
        ...['direct', 'stored'].flatMap((name) => [
          fn + name + ' -> ' + installed,
          fn + name + ' -> ' + method + 'After.save#0',
        ]),
        fn + 'early -> ' + installed,
        fn + 'late -> ' + fn + 'spare',
        fn + 'alias -> ' + fn + 'spare',
        fn + 'unsafe -> ' + cls + 'Before',
        fn + 'lexical -> ' + cls + 'Peer',
        fn + 'lexical -> ' + method + 'Peer.read#0',
        fn + 'stat -> ' + method + 'Client.read#0@7:2',
        fn + 'escaped -> ' + fn + 'mutate',
        fn + 'uncertain -> ' + cls + 'Peer',
        fn + 'separate -> ' + installed,
        fn + 'delayed -> ' + fn + 'delayed.rewrite@14:26',
        fn + 'delayed.rewrite@14:26 -> ' + fn + 'mutate',
        fn + 'guarded -> ' + cls + 'Optional',
      ],
    );
  });

  it('keeps ordered assignment sources on their own instance in ' + file, async () => {
    const fn = 'Function:' + file + ':';
    const cls = 'Class:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `export function first(){return 1}
export function second(){return 2}
export function third(){return 3}
export function decoy(){return 4}
export class Client {constructor(){this.read=first} read(){return 0}}
export class Plain {read(){return 0}}
export class Access {read(){return 0} set data(n){this.read=first}}
export function direct(){const x=new Client();Object.assign(x,{read:second});return x.read()}
export function plain(){const x=new Plain();Object.assign(x,{read:second});return x.read()}
export function before(){const x=new Client();const v=x.read();Object.assign(x,{read:second});return v}
export function after(){const x=new Client();Object.assign(x,{read:second});x.read=third;return x.read()}
export function reverse(){const x=new Client();x.read=second;Object.assign(x,{read:third});return x.read()}
export function repeat(){const x=new Client();Object.assign(x,{read:second});Object.assign(x,{read:third});return x.read()}
export function sources(){const x=new Client();Object.assign(x,{read:second},{read:third});return x.read()}
export function onlyMember(){const x=new Plain();x.read=second;return x.read()}
export function guarded(flag=false){const x=new Client();Object.assign(x,{read:second});if(flag)x.read=third;return x.read()}
export function masked(){const x=new Access();Object.assign(x,{read:second,data:1});return x.read()}
export function installed(){const x=new Access();Object.assign(x,{data:1,read:third});return x.read()}
export function conditional(flag=false){const x=new Plain();if(flag)Object.assign(x,{read:second});return x.read()}
export function opaque(){const x=new Client();Object.assign(x,{read:()=>5});return x.read()}
export function unrelated(){Object.assign({}, {read:decoy})}`,
      },
      [
        ...['direct', 'before', 'after', 'reverse', 'repeat', 'sources', 'guarded', 'opaque'].map(
          (name) => fn + name + ' -> ' + cls + 'Client',
        ),
        ...['plain', 'onlyMember', 'conditional'].map((name) => fn + name + ' -> ' + cls + 'Plain'),
        ...['masked', 'installed'].map((name) => fn + name + ' -> ' + cls + 'Access'),
        fn + 'before -> ' + fn + 'first',
        ...['direct', 'plain', 'onlyMember'].map((name) => fn + name + ' -> ' + fn + 'second'),
        ...['after', 'reverse', 'repeat', 'sources', 'installed'].map(
          (name) => fn + name + ' -> ' + fn + 'third',
        ),
      ],
    );
  });

  it(
    'binds the callback installed on an instance field separately from its declaration in ' + file,
    async () => {
      const lib = file === 'app.js' ? 'lib.js' : 'lib.ts';
      const initial = file === 'app.js' ? 'initial.js' : 'initial.ts';
      const original = 'Function:' + initial + ':';
      const fn = 'Function:' + file + ':';
      const cls = 'Class:' + lib + ':';
      await assertCachedCalls(
        {
          [lib]: `export function original(){return 1}
export function selected(){return 2}
export function decoy(){return 3}
export class Field {read=original}
export class Child extends Field {}
export class Wrapped extends Field {constructor(){super();Object.defineProperty(this,'read',{get(){return decoy},set(value){}})}}
export class Inline {read=()=>1}
export class Access {get read(){return original} set read(value){}}`,
          [initial]: `import { Field, selected, decoy } from './lib.js'
export function initial(){const x=new Field();return x.read()}
export function assigned(){const x=new Field();x.read=selected;return x.read()}
export function discard(){Object.assign({}, {read:decoy})}`,
          [file]: `import { Field, Child, Inline, Access, Wrapped, selected, decoy } from './lib.js'
export function direct(){const x=new Field();Object.assign(x,{read:selected});return x.read()}
export function inherited(){const x=new Child();Object.assign(x,{read:selected});return x.read()}
export function inline(){const x=new Inline();Object.assign(x,{read:selected});return x.read()}
export function accessor(){const x=new Access();Object.assign(x,{read:selected});return x.read()}
export function wrapped(){const x=new Wrapped();Object.assign(x,{read:selected});return x.read()}
export function reverse(){const x=new Field();x.read=decoy;Object.assign(x,{read:selected});return x.read()}
export function after(){const x=new Field();Object.assign(x,{read:decoy});x.read=selected;return x.read()}
export function conditional(flag=false){const x=new Field();if(flag)Object.assign(x,{read:selected});return x.read()}
export function before(){const x=new Field();const v=x.read();Object.assign(x,{read:selected});return v}
export function unrelated(){Object.assign({}, {read:decoy})}`,
        },
        [
          original + 'initial -> ' + cls + 'Field',
          original + 'assigned -> ' + cls + 'Field',
          original + 'initial -> Property:' + lib + ':Field.read',
          original + 'assigned -> Function:' + lib + ':selected',
          ...['direct', 'conditional', 'before', 'reverse', 'after'].map(
            (name) => fn + name + ' -> ' + cls + 'Field',
          ),
          fn + 'inherited -> ' + cls + 'Child',
          fn + 'inline -> ' + cls + 'Inline',
          fn + 'accessor -> ' + cls + 'Access',
          fn + 'wrapped -> ' + cls + 'Wrapped',
          ...['direct', 'inherited', 'conditional', 'before', 'reverse', 'wrapped'].map(
            (name) => fn + name + ' -> Property:' + lib + ':Field.read',
          ),
          ...['direct', 'inherited', 'inline', 'reverse', 'after'].map(
            (name) => fn + name + ' -> Function:' + lib + ':selected',
          ),
        ],
      );
    },
  );

  it(
    'replaces an inline callable field with the function installed by the constructor in ' + file,
    async () => {
      const lib = file === 'app.js' ? 'lib.js' : 'lib.ts';
      const fn = 'Function:' + file + ':';
      const base = 'Class:' + lib + ':';
      const method = 'Method:' + lib + ':';
      await assertCachedCalls(
        {
          [lib]: `export class Before {save(){return 1}}
export class After {save(){return 2}}
export function selected(){return new After()}
export class Arrow {read=()=>new Before(); constructor(){this.read=selected}}
export class Expr {read=function(){return new Before()}; constructor(){this.read=selected}}
export class Plain {read=()=>new Before()}
export class Conditional {read=()=>new Before();constructor(flag=false){if(flag)this.read=selected}}
export class Wrapped {read=()=>new Before();constructor(){this.read=selected;return new Proxy(this,{})}}`,
          [file]: `import { Arrow, Expr, Plain, Conditional, Wrapped, Before } from './lib.js'
export function direct(){return new Arrow().read().save()}
export function local(){const x=new Arrow();const selected=other;return x.read().save()}
export function expr(){const x=new Expr();return x.read().save()}
export function plain(){return new Plain().read()}
export function conditional(flag=false){const x=new Conditional(flag);return x.read()}
export function wrapped(){return new Wrapped().read()}
export function other(){return new Before()}
export function later(){const x=new Arrow();x.read=other;return x.read()}`,
        },
        [
          'Function:' + lib + ':selected -> ' + base + 'After',
          ...['Arrow', 'Expr', 'Plain', 'Conditional', 'Wrapped'].map(
            (name) => method + name + '.read -> ' + base + 'Before',
          ),
          ...['direct', 'local', 'later'].map((name) => fn + name + ' -> ' + base + 'Arrow'),
          ...['direct', 'local', 'expr'].flatMap((name) => [
            fn + name + ' -> Function:' + lib + ':selected',
            fn + name + ' -> ' + method + 'After.save#0',
          ]),
          fn + 'expr -> ' + base + 'Expr',
          fn + 'plain -> ' + base + 'Plain',
          fn + 'plain -> ' + method + 'Plain.read',
          fn + 'conditional -> ' + base + 'Conditional',
          fn + 'wrapped -> ' + base + 'Wrapped',
          fn + 'other -> ' + base + 'Before',
          fn + 'later -> ' + fn + 'other',
        ],
      );
    },
  );

  it('follows a constructor write through empty subclasses in ' + file, async () => {
    const lib = file === 'app.js' ? 'lib.js' : 'lib.ts';
    const type = file === 'app.js' ? '' : ': typeof Base';
    const fn = 'Function:' + file + ':';
    const cls = 'Class:' + file + ':';
    const before = 'Class:' + lib + ':Before';
    const method = 'Method:' + lib + ':';
    await assertCachedCalls(
      {
        [lib]: `export class Before {save(){return 1}}
export class After {save(){return 2}}
export function selected(){return new After()}
export class Base {read=()=>new Before();constructor(){this.read=selected}}
export class Method {read(){return new Before()}constructor(){this.read=selected}}`,
        [file]: `import { Base, Method, Before } from './lib.js'
export class Child extends Base {}
export class Deep extends Child {}
export class Sub extends Method {}
export class Own extends Base {read=()=>new Before()}
export class Explicit extends Base {constructor(flag=false){super();if(flag)this.read=alternate}}
export function alternate(){return new Before()}
function replace(cls${type}){return class extends cls {read=alternate}}
@replace export class Decorated extends Base {}
export function child(){return new Child().read().save()}
export function deep(){const x=new Deep();return x.read().save()}
export function method(){const x=new Sub();return x.read().save()}
export function own(){return new Own().read()}
export function explicit(flag=false){const x=new Explicit(flag);return x.read()}
export function decorated(){return new Decorated().read()}
export function later(){const x=new Child();x.read=alternate;return x.read()}`,
      },
      [
        'Function:' + lib + ':selected -> Class:' + lib + ':After',
        method + 'Base.read -> ' + before,
        method + 'Method.read#0 -> ' + before,
        'Method:' + file + ':Explicit.constructor#1 -> ' + method + 'Base.constructor#0',
        'Method:' + file + ':Own.read -> ' + before,
        fn + 'alternate -> ' + before,
        ...['child', 'deep', 'method'].flatMap((name) => [
          fn + name + ' -> Function:' + lib + ':selected',
          fn + name + ' -> ' + method + 'After.save#0',
        ]),
        fn + 'child -> ' + cls + 'Child',
        fn + 'deep -> ' + cls + 'Deep',
        fn + 'method -> ' + cls + 'Sub',
        fn + 'own -> ' + cls + 'Own',
        fn + 'own -> Method:' + file + ':Own.read',
        fn + 'explicit -> ' + cls + 'Explicit',
        fn + 'decorated -> ' + cls + 'Decorated',
        fn + 'later -> ' + cls + 'Child',
        fn + 'later -> ' + fn + 'alternate',
      ],
    );
  });

  it('lets an installed own function shadow a writable prototype method in ' + file, async () => {
    const self = file === 'app.js' ? '' : 'this: Base';
    const fn = 'Function:' + file + ':';
    const cls = 'Class:' + file + ':';
    const method = 'Method:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `export class Initial {save(){return 1}}
export class Active {save(){return 2}}
export class Alternate {save(){return 3}}
export function selected(){return new Active()}
export class Base {read(){return new Initial()} constructor(){this.read=selected}}
export class Child extends Base {read(){return new Alternate()}}
export class Sibling extends Base {write(){return new Alternate()}}
export class Own extends Child {read=()=>new Alternate()}
export function alternate(){return new Alternate()}
/** @this {Base} */
function reset(${self}){this.read=alternate}
function track(_method,ctx){ctx.addInitializer(reset)}
export class Hook extends Base {@track extra(){return 2} read(){return new Alternate()}}
export function hooked(){return new Hook().read().save()}
export function child(){return new Child().read().save()}
export function sibling(){const x=new Sibling();return x.read().save()}
export function own(){return new Own().read()}`,
      },
      [
        fn + 'selected -> ' + cls + 'Active',
        method + 'Base.read#0 -> ' + cls + 'Initial',
        ...['Child.read#0', 'Sibling.write#0', 'Own.read', 'Hook.read#0'].map(
          (name) => method + name + ' -> ' + cls + 'Alternate',
        ),
        ...['child', 'sibling'].flatMap((name) => [
          fn + name + ' -> ' + fn + 'selected',
          fn + name + ' -> ' + method + 'Active.save#0',
        ]),
        fn + 'alternate -> ' + cls + 'Alternate',
        fn + 'hooked -> ' + cls + 'Hook',
        fn + 'child -> ' + cls + 'Child',
        fn + 'sibling -> ' + cls + 'Sibling',
        fn + 'own -> ' + cls + 'Own',
        fn + 'own -> ' + method + 'Own.read',
      ],
    );
  });

  it('uses a method installed on this immediately before dispatch in ' + file, async () => {
    const lib = file === 'app.js' ? 'lib.js' : 'lib.ts';
    const source = 'Method:' + file + ':Desk.';
    const target = 'Method:' + lib + ':';
    const fn = 'Function:' + lib + ':';
    const cls = 'Class:' + lib + ':';
    await assertCachedCalls(
      {
        [lib]: `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export class Decoy {save(){return 3}}
export class Base {run(){return new Service()} static run(_id=1){return new Decoy()}}
export function other(){return new Data()}
export function third(){return new Decoy()}
export function change(x){x.run=third}`,
        [file]: `import {Base, other, third, change} from './lib.js'
export class Desk extends Base {
  direct(){this.run=other;return this.run().save()}
  alias(){const ref=this;ref.run=other;return this.run().save()}
  saved(){const ref=this;this.run=other;return ref.run().save()}
  both(){const ref=this;ref.run=other;return ref.run().save()}
  static savedStatic(){const ref=this;this.run=other;return ref.run().save()}
  maybeSaved(flag=false){const ref=this;if(flag)this.run=other;return ref.run().save()}
  separate(){const ref={run:third};ref.run=other;return this.run().save()}
  local(){const selected=other;this.run=selected;return this.run().save()}
  static immediate(){this.run=other;return this.run().save()}
  again(){this.run=third;this.run=other;return this.run().save()}
  block(){{this.run=other;return this.run().save()}}
  maybe(flag=false){if(flag)this.run=other;return this.run().save()}
  uncertain(flag=false){this.run=other;if(flag)this.run=third;return this.run().save()}
  escaped(){this.run=other;change(this);return this.run().save()}
  same(){this.run=this.run;return this.run().save()}
  prior(){const x=this.run().save();this.run=other;return x}
  original(){this.run=other;return super.run().save()}
}`,
      },
      [
        target + 'Base.run#0 -> ' + cls + 'Service',
        target + 'Base.run#1 -> ' + cls + 'Decoy',
        fn + 'other -> ' + cls + 'Data',
        fn + 'third -> ' + cls + 'Decoy',
        ...[
          'direct',
          'alias',
          'saved',
          'both',
          'savedStatic',
          'local',
          'immediate',
          'again',
          'block',
        ].flatMap((name) => [
          source + name + '#0 -> ' + fn + 'other',
          source + name + '#0 -> ' + target + 'Data.save#0',
        ]),
        source + 'escaped#0 -> ' + fn + 'change',
        ...['same', 'separate', 'prior', 'original'].flatMap((name) => [
          source + name + '#0 -> ' + target + 'Base.run#0',
          source + name + '#0 -> ' + target + 'Service.save#0',
        ]),
      ],
    );
  });

  it('keeps an installed function distinct from a field initializer in ' + file, async () => {
    const prefix = 'Method:' + file + ':';
    const fn = 'Function:' + file + ':other';
    await assertCachedCalls(
      {
        [file]: `export class Service {save(){return 1}}
export class Data {save(){return 2}}
export function other(){return new Data()}
export class Desk {
  run=()=>new Service()
  direct(){this.run=other;return this.run().save()}
  maybe(flag=false){if(flag)this.run=other;return this.run().save()}
}
export class Child extends Desk {alias(){const ref=this;this.run=other;return ref.run().save()}}
export class Static {
  static run=()=>new Service()
  static read(){this.run=other;return this.run().save()}
}`,
      },
      [
        fn + ' -> Class:' + file + ':Data',
        ...['Desk.run', 'Static.run'].map(
          (name) => prefix + name + ' -> Class:' + file + ':Service',
        ),
        ...['Desk.direct', 'Child.alias', 'Static.read'].flatMap((name) => [
          prefix + name + '#0 -> ' + fn,
          prefix + name + '#0 -> ' + prefix + 'Data.save#0',
        ]),
      ],
    );
  });

  it('follows a single construction returned by a callable field in ' + file, async () => {
    const cls = 'Class:' + file + ':';
    const method = 'Method:' + file + ':';
    await assertCachedCalls(
      {
        [file]: `export class Service {save(){return 1}}
export class Decoy {save(){return 2}}
export class Desk {run=()=>new Service();read(){return this.run().save()}}
export class Expr {run=function(){return new Service()};read(){return this.run().save()}}
export class Static {static run=()=>new Service();static read(){return this.run().save()}}
export function other(){return new Decoy()}
export class Replaced {run=()=>new Service();change(){this.run=other}read(){return this.run().save()}}
export class External {run=()=>new Service();read(){return this.run().save()}}
export function overwrite(){const x=new External();x.run=other;return x.read()}
export class Mixed {run=(flag=false)=>flag?new Service():new Decoy();read(){return this.run().save()}}`,
      },
      [
        ...['Desk', 'Expr', 'Static'].flatMap((name) => [
          method + name + '.run -> ' + cls + 'Service',
          method + name + '.read#0 -> ' + method + name + '.run',
          method + name + '.read#0 -> ' + method + 'Service.save#0',
        ]),
        method + 'Replaced.run -> ' + cls + 'Service',
        'Function:' + file + ':other -> ' + cls + 'Decoy',
        method + 'Replaced.read#0 -> ' + method + 'Replaced.run',
        method + 'External.run -> ' + cls + 'Service',
        method + 'External.read#0 -> ' + method + 'External.run',
        'Function:' + file + ':overwrite -> ' + cls + 'External',
        'Function:' + file + ':overwrite -> ' + method + 'External.read#0',
        method + 'Mixed.run -> ' + cls + 'Service',
        method + 'Mixed.run -> ' + cls + 'Decoy',
        method + 'Mixed.read#0 -> ' + method + 'Mixed.run',
      ],
    );
  });

  it('selects only the written method after a direct instance replacement in ' + file, async () => {
    const fn = 'Function:' + file + ':';
    const method = 'Method:' + file + ':Desk.read#0';
    const desk = 'Class:' + file + ':Desk';
    await assertCachedCalls(
      {
        [file]: `export function other(){return 2}
export function third(){return 3}
export class Desk {read(){return 1} spare(){return 4}}
export class Peer {read(){return 9}}
export function direct(){const x=new Desk();x.read=other;return x.read()}
export function bracket(){const x=new Desk();x['read']=other;return x.read()}
export function nested(){const x=new Desk();{const y=x;x.read=other}return x.read()}
export function again(flag=false){const x=new Desk();if(flag)x.read=third;x.read=other;return x.read()}
export function opaque(){const x=new Desk();x.read=other;x.read=()=>5;return x.read()}
export function maybe(flag=false){const x=new Desk();if(flag)x.read=other;return x.read()}
export function uncertain(flag=false){const x=new Desk();x.read=other;if(flag){const y=x;x.read=third}return x.read()}
export function prior(){const x=new Desk();const y=x.read();x.read=other;return y}
export function restore(){let x=new Desk();x.read=other;x=new Desk();return x.read()}
export function keys(){const x=new Desk();x.spare=other;return x.read()}
export function separate(){const x=new Desk();const y=new Desk();x.read=other;return y.read()}
export function self(){const x=new Desk();x.read=x.read;return x.read()}
export function peer(){const x=new Desk();const y=new Peer();x.read=y.read;return x.read()}`,
      },
      [
        ...['direct', 'bracket', 'nested', 'again'].flatMap((name) => [
          fn + name + ' -> ' + desk,
          fn + name + ' -> ' + fn + 'other',
        ]),
        ...['opaque', 'maybe', 'uncertain'].map((name) => fn + name + ' -> ' + desk),
        ...['prior', 'restore', 'keys', 'separate', 'self'].flatMap((name) => [
          fn + name + ' -> ' + desk,
          fn + name + ' -> ' + method,
        ]),
        fn + 'peer -> ' + desk,
        fn + 'peer -> Class:' + file + ':Peer',
        fn + 'peer -> Method:' + file + ':Peer.read#0',
      ],
    );
  });

  it('requires an unchanged instance method for a prototype call in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `export {};
class StaticOnly { static run() {} }
class Field { run = () => {}; }
class Original { run() {} }
class Replaced { run() {} }
class Child extends Replaced {}
class Override extends Replaced { run() {} }
class Grandchild extends Override {}
class StaticChild extends Override { static run() {} }
class FieldChild extends Override { run = () => {}; }
class Prefixed extends Replaced { ${file === 'app.ts' ? 'override' : 'async'} run() {} }
class Getter extends Override { get run() { return replacement; } }
class Setter extends Replaced { set run(value) {} }
class StaticOverride extends Replaced { static run() {} }
class FieldOverride extends Replaced { run = () => {}; }
class Clobbered extends Override {}
export function invoke() {
  StaticOnly.prototype.run();
  Field.prototype.run();
  Original.prototype.run();
  Replaced.prototype.run();
  Child.prototype.run();
  Getter.prototype.run();
  Setter.prototype.run(replacement);
  StaticOverride.prototype.run();
  FieldOverride.prototype.run();
  Clobbered.prototype.run();
}
function replacement() {}
Replaced.prototype.run = replacement;
Clobbered.prototype.run = replacement;
export function own() { Override.prototype.run(); }
export function inherited() { Grandchild.prototype.run(); }
export function explicit() { Prefixed.prototype.run(); }
export function throughStatic() { StaticChild.prototype.run(); }
export function throughField() { FieldChild.prototype.run(); }`,
      },
      [
        `Function:${file}:invoke -> Method:${file}:Original.run#0`,
        `Function:${file}:own -> Method:${file}:Override.run#0`,
        `Function:${file}:inherited -> Method:${file}:Override.run#0`,
        `Function:${file}:explicit -> Method:${file}:Prefixed.run#0`,
        `Function:${file}:throughStatic -> Method:${file}:Override.run#0`,
        `Function:${file}:throughField -> Method:${file}:Override.run#0`,
      ],
    );
  });
}

for (const file of ['app.js', 'app.ts']) {
  for (const write of [
    'Desk.prototype.run = work;',
    'Object.assign(Desk.prototype, { run: work });',
  ]) {
    it(
      'invalidates the replaced prototype key on instances in ' + file + ' with ' + write,
      async () => {
        const fn = 'Function:' + file + ':';
        const method = 'Method:' + file + ':';
        const cls = 'Class:' + file + ':';
        await assertCachedCalls(
          {
            [file]: `export class Desk { run(){return 4} keep(){return 3} static run(){return 5} }
class Child extends Desk { viaSuper(){return super.run()} here(){return this.run()} }
class Override extends Desk { run(){return 8} }
class OwnField extends Desk { run=()=>9 }
class Other { run(){return 7} }
function work(){return 1}
function run(){return 0}
export const before = new Desk().run();
${write}
export function direct(){return new Desk().run()}
export function saved(){const v=new Desk();return v.run()}
export function sub(){return new Child().run()}
export function own(){return new Override().run()}
export function field(){return new OwnField().run()}
export function other(){return new Other().run()}
export function keep(){return new Desk().keep()}
export function onClass(){return Desk.run()}`,
          },
          [
            `File:${file} -> ${cls}Desk`,
            `File:${file} -> ${method}Desk.run#0@1:20`,
            `${fn}direct -> ${cls}Desk`,
            `${fn}saved -> ${cls}Desk`,
            `${fn}sub -> ${cls}Child`,
            `${fn}own -> ${cls}Override`,
            `${fn}own -> ${method}Override.run#0`,
            `${fn}field -> ${cls}OwnField`,
            `${fn}field -> ${method}OwnField.run`,
            `${fn}other -> ${cls}Other`,
            `${fn}other -> ${method}Other.run#0`,
            `${fn}keep -> ${cls}Desk`,
            `${fn}keep -> ${method}Desk.keep#0`,
            `${fn}onClass -> ${method}Desk.run#0@1:53`,
          ],
        );
      },
    );
  }
  it('discards a replaced producer and its chained result in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `class Result { use(){return 1} }
class Different extends Result {use(){return 2}}
class Maker { create(){return new Result()} }
function work(){return new Different()}
Maker.prototype.create = work;
export function direct(){return new Maker().create().use()}
export function saved(){const v=new Maker();return v.create().use()}
export function chain(){const m = new Maker().create();return m.use()}`,
      },
      [
        `Method:${file}:Maker.create#0 -> Class:${file}:Result`,
        `Function:${file}:work -> Class:${file}:Different`,
        `Function:${file}:direct -> Class:${file}:Maker`,
        `Function:${file}:saved -> Class:${file}:Maker`,
        `Function:${file}:chain -> Class:${file}:Maker`,
      ],
    );
  });
  it('isolates a subclass prototype write from the parent and sibling in ' + file, async () => {
    await assertCachedCalls(
      {
        [file]: `class Result { use(){return 1} }
class Different extends Result {use(){return 2}}
class Maker { create(){return new Result()} }
class Replaced extends Maker{}
class Other extends Maker{}
function work(){return new Different()}
Replaced.prototype.create = work;
export function direct(){return new Replaced().create().use()}
export function sibling(){return new Other().create().use()}
export function saved(){const v=new Replaced();return v.create().use()}
export function parent(){return new Maker().create().use()}`,
      },
      [
        `Method:${file}:Maker.create#0 -> Class:${file}:Result`,
        `Function:${file}:work -> Class:${file}:Different`,
        `Function:${file}:direct -> Class:${file}:Replaced`,
        `Function:${file}:saved -> Class:${file}:Replaced`,
        `Function:${file}:parent -> Class:${file}:Maker`,
        `Function:${file}:parent -> Method:${file}:Maker.create#0`,
        `Function:${file}:parent -> Method:${file}:Result.use#0`,
        `Function:${file}:sibling -> Class:${file}:Other`,
        `Function:${file}:sibling -> Method:${file}:Maker.create#0`,
        `Function:${file}:sibling -> Method:${file}:Result.use#0`,
      ],
    );
  });
}

for (const ext of ['js', 'ts']) {
  for (const order of ['a', 'z']) {
    it('invalidates the imported prototype through an alias in ' + order + '.' + ext, async () => {
      const core = 'core.' + ext;
      const app = 'main.' + ext;
      const change = order + '-patch.' + ext;
      await assertCachedCalls(
        {
          [core]: `export class Result { use(){return 1} }
export class Different extends Result {use(){return 2}}
export class Maker { create(){return new Result()} keep(){return 1} }
export class Override extends Maker { create(){return new Different()} }
function decoy(){return 0}
export const bindings = {create: decoy};`,
          [change]: `import { Maker as Base, Different } from './core.js';
function work(){return new Different()}
Base.prototype.create = work;`,
          [app]: `import { Maker, Override } from './core.js';
export function saved(){const v=new Maker();return v.create().use()}
export function direct(){return new Maker().create().use()}
export function field(){const x=new Maker();const v=x.create();return v.use()}
export function own(){return new Override().create()}
export function keep(){return new Maker().keep()}`,
        },
        [
          `Method:${core}:Maker.create#0 -> Class:${core}:Result`,
          `Method:${core}:Override.create#0 -> Class:${core}:Different`,
          `Function:${change}:work -> Class:${core}:Different`,
          `Function:${app}:saved -> Class:${core}:Maker`,
          `Function:${app}:direct -> Class:${core}:Maker`,
          `Function:${app}:field -> Class:${core}:Maker`,
          `Function:${app}:own -> Class:${core}:Override`,
          `Function:${app}:own -> Method:${core}:Override.create#0`,
          `Function:${app}:keep -> Class:${core}:Maker`,
          `Function:${app}:keep -> Method:${core}:Maker.keep#0`,
        ],
      );
    });
  }
}

for (const file of ['app.js', 'app.ts']) {
  it(
    'keeps prototype reads and unaffected keys separate from built-in writes in ' + file,
    async () => {
      await assertCachedCalls(
        {
          [file]: `export {};
class Intact { run() {} }
class Assign { run() {} keep() {} }
class Defined { run() {} keep() {} }
class Reflective { run() {} keep() {} }
class Dynamic { run() {} }
class Shadow { run() {} }
function work() {}
Object.keys(Intact.prototype);
Object.getOwnPropertyNames(Intact.prototype);
Object.create(Intact.prototype);
Object.assign({}, Intact.prototype);
Object.assign(Assign.prototype, /* keys */ { ['run']: work }, { extra: 0 });
Object.defineProperty(Defined.prototype, 'run', { value: work });
Reflect.set(Reflective.prototype, 'run', work);
const key = Date.now() ? 'run' : 'extra';
Object.assign(Dynamic.prototype, { [key]: work });
export function opaque(Object${file === 'app.ts' ? ': any' : ''}) {
  Object.assign(Shadow.prototype, { other: work });
  new Shadow().run();
}
export function read() {
  new Intact().run();
  const assign = new Assign();
  assign.run();
  assign.keep();
  const defined = new Defined();
  defined.run();
  defined.keep();
  const reflective = new Reflective();
  reflective.run();
  reflective.keep();
  new Dynamic().run();
}
export function decoy(value${file === 'app.ts' ? ': any' : ''}) { value.run(); }`,
        },
        [
          `Function:${file}:opaque -> Class:${file}:Shadow`,
          `Function:${file}:read -> Method:${file}:Intact.run#0`,
          ...['Assign', 'Defined', 'Reflective'].flatMap((name) => [
            `Function:${file}:read -> Method:${file}:${name}.keep#0`,
            `Function:${file}:read -> Class:${file}:${name}`,
          ]),
          `Function:${file}:read -> Class:${file}:Intact`,
          `Function:${file}:read -> Class:${file}:Dynamic`,
        ],
      );
    },
  );
}
