import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['js', 'ts']) {
  test('only class-side members hide an inherited static assignment in .' + ext, async () => {
    const app = 'app.' + ext;
    const source = `class Base {static run(){return 0}}
function next(){return 1}
class Child extends Base {run(){return 2}}
class Grandchild extends Child {}
class Field extends Base {run = 4}
class Own extends Base {static run(){return 3}}
class Both extends Base {run(){return 1} static run(){return 3}}
class Defined extends Base {static run = () => 4}
class Plain extends Base {}`;
    const inherited = ['Child', 'Grandchild', 'Field', 'Plain', 'Base'];
    const receivers = [...inherited, 'Own', 'Both', 'Defined'];
    const calls = receivers.map(
      (name) => `export function use${name}(){Base.run=next; return ${name}.run()}`,
    );
    await assertCachedCalls({ [app]: [source, ...calls].join('\n') }, [
      ...inherited.map((name) => `Function:${app}:use${name} -> Function:${app}:next`),
      `Function:${app}:useOwn -> Method:${app}:Own.run#0`,
      `Function:${app}:useBoth -> Method:${app}:Both.run#0@7:41`,
      `Function:${app}:useDefined -> Method:${app}:Defined.run`,
    ]);
  });

  test(
    'excludes replaced members through qualified and copied static mutators .' + ext,
    async () => {
      const app = 'app.' + ext;
      const method = (caller: string, target: string) =>
        'Function:' + app + ':' + caller + ' -> Method:' + app + ':' + target;
      await assertCachedCalls(
        {
          [app]: `class Direct {static read(){return 1} static keep(){return 2}}
class DirectR {static read(){return 1} static keep(){return 2}}
class Copied {static read(){return 1} static keep(){return 2}}
class AliasR {static read(){return 1} static keep(){return 2}}
class Qualified {static read(){return 1} static keep(){return 2}}
class Assigned {static read(){return 1} static keep(){return 2}}
class Bare {static read(){return 1} static keep(){return 2}}
class Prior {static read(){return 1} static keep(){return 2}}
class ShadowAlias {static read(){return 1} static keep(){return 2}}
class Escaped {static read(){return 1} static keep(){return 2}}
class Wrapper {static read(){return 1} static keep(){return 2}}
class Delegating {static read(){return 1} static keep(){return 2}}
class MethodBracket {static read(){return 1} static keep(){return 2}}
const changed=Math.random()?()=>0:()=>2;
const Outer=Object;
export function direct(){globalThis.Object.assign(Direct,{read:changed});Direct.read();Direct.keep()}
export function directR(){globalThis.Reflect.set(DirectR,'read',changed);DirectR.read();DirectR.keep()}
export function copied(){const Lib=Outer;Lib.assign(Copied,{read:changed});Copied.read();Copied.keep()}
export function aliasR(){const Lib=Reflect;Lib.defineProperty(AliasR,'read',{value:changed});AliasR.read();AliasR.keep()}
export function qualified(){const Lib=globalThis.Object;Lib.defineProperties(Qualified,{read:{value:changed}});Qualified.read();Qualified.keep()}
export function assigned(){let Lib;Lib=Object;Lib.assign(Assigned,{read:changed});Assigned.read();Assigned.keep()}
export function bare(){const {assign}=Object;assign(Bare,{read:changed});Bare.read();Bare.keep()}
export function prior(){const Object={assign(target=Prior,src={read:changed}){return src}};Outer.assign(Prior,{read:changed});Prior.read();Prior.keep()}
export function shadowAlias(){const Object={assign(target=ShadowAlias,src={read:changed}){return src}};const Lib=Object;Lib.assign(ShadowAlias,{read:changed});ShadowAlias.read();ShadowAlias.keep()}
export function escaped(){const globalThis={Object:{assign(target=Escaped,src={read:changed}){return src}}};globalThis.Object.assign(Escaped,{read:changed});Escaped.read();Escaped.keep()}
export function wrapper(){const Object={assign(target=Wrapper,src={read:changed}){return globalThis.Object.assign(target,src)}};Object.assign(Wrapper,{read:changed});Wrapper.read();Wrapper.keep()}
export function delegating(){const Object={assign:globalThis.Object.assign};Object.assign(Delegating,{read:changed});Delegating.read();Delegating.keep()}
export function methodBracket(){globalThis.Object['assign'](MethodBracket,{read:changed});MethodBracket.read();MethodBracket.keep()}`,
        },
        [
          method('direct', 'Direct.keep#0'),
          method('directR', 'DirectR.keep#0'),
          method('copied', 'Copied.keep#0'),
          method('aliasR', 'AliasR.keep#0'),
          method('qualified', 'Qualified.keep#0'),
          method('assigned', 'Assigned.keep#0'),
          method('bare', 'Bare.keep#0'),
          method('prior', 'Prior.keep#0'),
          method('shadowAlias', 'ShadowAlias.keep#0'),
          method('escaped', 'Escaped.keep#0'),
          method('wrapper', 'Wrapper.keep#0'),
          method('delegating', 'Delegating.keep#0'),
          method('methodBracket', 'MethodBracket.keep#0'),
          method('shadowAlias', 'ShadowAlias.read#0'),
          method('escaped', 'Escaped.read#0'),
          method('shadowAlias', 'shadowAlias.assign@23:44#2'),
          method('escaped', 'escaped.assign@24:52#2'),
          method('wrapper', 'wrapper.assign@25:40#2'),
        ],
      );
    },
  );

  test('resolves renamed static mutators at their declarations .' + ext, async () => {
    const app = 'app.' + ext;
    const client = 'client.' + ext;
    await assertCachedCalls(
      {
        [app]: `class Assign {static read(){return 1} static keep(){return 2}}
class Global {static read(){return 1} static keep(){return 2}}
class Destructured {static read(){return 1} static keep(){return 2}}
class Self {static read(){return 1} static keep(){return 2}}
class Props {static read(){return 1} static keep(){return 2}}
class Reflected {static read(){return 1} static keep(){return 2}}
class Unknown {static read(){return 1} static keep(){return 2}}
class Shadow {static read(){return 1} static keep(){return 2}}
class Other {static read(){return 1} static keep(){return 2}}
const changed=Math.random()?()=>0:()=>2;
export function assign(){const change=Object.assign;change(Assign,{read:changed});Assign.read();Assign.keep()}
export function global(){const change=globalThis.Object.assign;change(Global,{read:changed});Global.read();Global.keep()}
export function destructured(){const {assign:change}=Object;change(Destructured,{read:changed});Destructured.read();Destructured.keep()}
export function self(){const change=Object.assign;const setter=change;setter(Self,{read:changed});Self.read();Self.keep()}
export function props(){const change=Object.defineProperties;change(Props,{read:{value:changed}});Props.read();Props.keep()}
export function reflected(){const change=Reflect.set;change(Reflected,'read',changed);Reflected.read();Reflected.keep()}
export function unknown(){const change=Object.assign;const key=Math.random()?'read':'keep';change(Unknown,{[key]:changed});Unknown.read();Unknown.keep()}
export function shadow(){class Object {static assign(target=Shadow,fields={read:changed}){return fields}}const change=Object.assign;change(Shadow,{read:changed});Shadow.read();Shadow.keep()}
export function other(){const change=Object.keys;change(Other);Other.read();Other.keep()}
export class Escaped {static read(){return 1} static keep(){return 2}}`,
        [client]: String.raw`import * as NS from './app.js'
const changed=Math.random()?()=>0:()=>2;
export function escaped(){const change=Objec\u0074.ass\u0069gn;change(NS.Escaped,{read:changed});NS.Escaped.read();NS.Escaped.keep()}`,
      },
      [
        ...[
          ['assign', 'Assign.keep#0'],
          ['global', 'Global.keep#0'],
          ['destructured', 'Destructured.keep#0'],
          ['self', 'Self.keep#0'],
          ['props', 'Props.keep#0'],
          ['reflected', 'Reflected.keep#0'],
          ['shadow', 'Shadow.keep#0'],
          ['other', 'Other.keep#0'],
          ['shadow', 'Shadow.read#0'],
          ['other', 'Other.read#0'],
          ['shadow', 'Object.assign#2'],
        ].map(([caller, member]) => `Function:${app}:${caller} -> Method:${app}:${member}`),
        `Function:${client}:escaped -> Method:${app}:Escaped.keep#0`,
      ],
    );
  });

  test('checks a copied mutator at the original receiver declaration .' + ext, async () => {
    const app = 'app.' + ext;
    await assertCachedCalls(
      {
        [app]: `class Saved {static read(){return 1} static keep(){return 2}}
class Via {static read(){return 1} static keep(){return 2}}
class Fake {static read(){return 1} static keep(){return 2}}
const methods=Object;
const changed=Math.random()?()=>0:()=>2;
export function saved(){const Object={};const write=methods.assign;write(Saved,{read:changed});Saved.read();Saved.keep()}
export function via(){const methods=globalThis.Reflect;const write=methods.set;write(Via,'read',changed);Via.read();Via.keep()}
export function fake(){class Object {static assign(a=Fake,b={read:changed}){return b}}const methods=Object;const write=methods.assign;write(Fake,{read:changed});Fake.read();Fake.keep()}`,
      },
      [
        ['saved', 'Saved.keep#0'],
        ['via', 'Via.keep#0'],
        ['fake', 'Object.assign#2'],
        ['fake', 'Fake.keep#0'],
        ['fake', 'Fake.read#0'],
      ].map(([caller, member]) => `Function:${app}:${caller} -> Method:${app}:${member}`),
    );
  });

  test('verifies renamed mutators at their exported declarations .' + ext, async () => {
    const app = 'app.' + ext;
    const decoy = 'decoy.' + ext;
    await assertCachedCalls(
      {
        ['lib.' + ext]: `export const update=Object.assign;
export const put=Reflect.set;
export const define=Object.defineProperties;`,
        ['barrel.' + ext]: `export {update as via} from './lib.js'`,
        [decoy]: `export function update(target={}, fields={}){return fields}`,
        [app]: `import {update as replace,put,define} from './lib.js'
import {via as forward} from './barrel.js'
import {update as other} from './decoy.js'
class Named {static read(){return 1} static keep(){return 2}}
class Barrel {static read(){return 1} static keep(){return 2}}
class Setter {static read(){return 1} static keep(){return 2}}
class Descriptor {static read(){return 1} static keep(){return 2}}
class Opaque {static read(){return 1} static keep(){return 2}}
class Local {static read(){return 1} static keep(){return 2}}
const value=Math.random()?()=>0:()=>2;
export function named(){replace(Named,{read:value});Named.read();Named.keep()}
export function barrel(){forward(Barrel,{read:value});Barrel.read();Barrel.keep()}
export function setter(){put(Setter,'read',value);Setter.read();Setter.keep()}
export function descriptor(){define(Descriptor,{read:{value}});Descriptor.read();Descriptor.keep()}
export function opaque(){const key=Math.random()?'read':'keep';replace(Opaque,{[key]:value});Opaque.read();Opaque.keep()}
export function local(){other(Local,{read:value});Local.read();Local.keep()}`,
      },
      [
        ...[
          ['named', 'Named.keep#0'],
          ['barrel', 'Barrel.keep#0'],
          ['setter', 'Setter.keep#0'],
          ['descriptor', 'Descriptor.keep#0'],
          ['local', 'Local.keep#0'],
          ['local', 'Local.read#0'],
        ].map(([caller, member]) => `Function:${app}:${caller} -> Method:${app}:${member}`),
        `Function:${app}:local -> Function:${decoy}:update`,
      ],
    );
  });

  test('checks a local copy of an imported mutator before nested shadowing .' + ext, async () => {
    const app = 'app.' + ext;
    const decoy = 'decoy.' + ext;
    await assertCachedCalls(
      {
        ['lib.' + ext]: `export const replace=Object.assign;
export const root=Object;`,
        [decoy]: `export function replace(target={},fields={}){return fields}`,
        [app]: `import {replace as change,root} from './lib.js'
import {replace as other} from './decoy.js'
class Saved {static read(){return 1} static keep(){return 2}}
class Property {static read(){return 1} static keep(){return 2}}
class Hidden {static read(){return 1} static keep(){return 2}}
class Shadow {static read(){return 1} static keep(){return 2}}
class Local {static read(){return 1} static keep(){return 2}}
const value=Math.random()?()=>0:()=>2;
export function saved(){const write=change;write(Saved,{read:value});Saved.read();Saved.keep()}
export function property(){const methods=root;methods.assign(Property,{read:value});Property.read();Property.keep()}
export function hidden(){const write=change;{const change=other;write(Hidden,{read:value})}Hidden.read();Hidden.keep()}
export function shadow(){const write=other;write(Shadow,{read:value});Shadow.read();Shadow.keep()}
export function local(){const change=other;const write=change;write(Local,{read:value});Local.read();Local.keep()}`,
      },
      [
        ...[
          ['saved', 'Saved.keep#0'],
          ['property', 'Property.keep#0'],
          ['hidden', 'Hidden.keep#0'],
          ['shadow', 'Shadow.keep#0'],
          ['shadow', 'Shadow.read#0'],
          ['local', 'Local.keep#0'],
          ['local', 'Local.read#0'],
        ].map(([caller, member]) => `Function:${app}:${caller} -> Method:${app}:${member}`),
        `Function:${app}:shadow -> Function:${decoy}:replace`,
        `Function:${app}:local -> Function:${decoy}:replace`,
      ],
    );
  });

  test(
    'checks static writes through namespace imports against their exported values .' + ext,
    async () => {
      const app = 'app.' + ext;
      const decoy = 'decoy.' + ext;
      await assertCachedCalls(
        {
          ['lib.' + ext]: `export const update=Object.assign;
export const put=Reflect.set;
export const define=Object.defineProperties;`,
          ['barrel.' + ext]: `export {update as relay} from './lib.js'`,
          [decoy]: `export function update(target={},fields={}){return fields}`,
          [app]: `import * as ops from './lib.js'
import * as via from './barrel.js'
import * as other from './decoy.js'
class Direct {static read(){return 1} static keep(){return 2}}
class Forward {static read(){return 1} static keep(){return 2}}
class Setter {static read(){return 1} static keep(){return 2}}
class Descriptor {static read(){return 1} static keep(){return 2}}
class Namesake {static read(){return 1} static keep(){return 2}}
class Shadow {static read(){return 1} static keep(){return 2}}
const value=Math.random()?()=>0:()=>2;
export function direct(){ops.update(Direct,{read:value});Direct.read();Direct.keep()}
export function forwarded(){via.relay(Forward,{read:value});Forward.read();Forward.keep()}
export function setter(){ops.put(Setter,'read',value);Setter.read();Setter.keep()}
export function descriptor(){ops.define(Descriptor,{read:{value}});Descriptor.read();Descriptor.keep()}
export function namesake(){other.update(Namesake,{read:value});Namesake.read();Namesake.keep()}
export function shadow(){const ops={update(target={},fields={}){return fields}};ops.update(Shadow,{read:value});Shadow.read();Shadow.keep()}`,
        },
        [
          ...[
            ['direct', 'Direct.keep#0'],
            ['forwarded', 'Forward.keep#0'],
            ['setter', 'Setter.keep#0'],
            ['descriptor', 'Descriptor.keep#0'],
            ['namesake', 'Namesake.read#0'],
            ['namesake', 'Namesake.keep#0'],
            ['shadow', 'Shadow.read#0'],
            ['shadow', 'Shadow.keep#0'],
            ['shadow', 'shadow.update@15:36#2'],
          ].map(([caller, member]) => `Function:${app}:${caller} -> Method:${app}:${member}`),
          `Function:${app}:namesake -> Function:${decoy}:update`,
        ],
      );
    },
  );

  test(
    'resolves namespace imports named Object and Reflect before intrinsic names .' + ext,
    async () => {
      const app = 'app.' + ext;
      const lib = 'lib.' + ext;
      await assertCachedCalls(
        {
          [lib]: `export function assign(target={},fields={}){return fields}
export function set(target={},key='',value=()=>1){return value}
export const defineProperty=Object.assign;`,
          [app]: `import * as Object from './lib.js'
import * as Reflect from './lib.js'
class Namesake {static read(){return 1} static keep(){return 2}}
class FalseSetter {static read(){return 1} static keep(){return 2}}
class Renamed {static read(){return 1} static keep(){return 2}}
const value=Math.random()?()=>0:()=>2;
export function namesake(){Object.assign(Namesake,{read:value});Namesake.read();Namesake.keep()}
export function setter(){Reflect.set(FalseSetter,'read',value);FalseSetter.read();FalseSetter.keep()}
export function renamed(){Object.defineProperty(Renamed,{read:value});Renamed.read();Renamed.keep()}`,
        },
        [
          `Function:${app}:namesake -> Function:${lib}:assign`,
          `Function:${app}:namesake -> Method:${app}:Namesake.read#0`,
          `Function:${app}:namesake -> Method:${app}:Namesake.keep#0`,
          `Function:${app}:setter -> Function:${lib}:set`,
          `Function:${app}:setter -> Method:${app}:FalseSetter.read#0`,
          `Function:${app}:setter -> Method:${app}:FalseSetter.keep#0`,
          `Function:${app}:renamed -> Method:${app}:Renamed.keep#0`,
        ],
      );
    },
  );

  test('verifies copied namespace mutators at their initializers .' + ext, async () => {
    const app = 'app.' + ext;
    const unchanged = ['Shadow', 'Mutable', 'Changed'];
    await assertCachedCalls(
      {
        ['lib.' + ext]: `export const update=Object.assign;`,
        ['decoy.' + ext]: `export function update(target={},fields={}){return fields}`,
        [app]: `import * as ops from './lib.js'
import * as copy from './decoy.js'
class Local {static read(){return 1} static keep(){return 2}}
class Method {static read(){return 1} static keep(){return 2}}
class Hidden {static read(){return 1} static keep(){return 2}}
class Saved {static read(){return 1} static keep(){return 2}}
class Shadow {static read(){return 1} static keep(){return 2}}
class Mutable {static read(){return 1} static keep(){return 2}}
class Changed {static read(){return 1} static keep(){return 2}}
const value=Math.random()?()=>0:()=>2;
const other=Object.create(null);
other.update=Object.keys;
export function runLocal(){const peer=ops;peer.update(Local,{read:value});Local.read();Local.keep()}
export function runMethod(){const write=ops.update;write(Method,{read:value});Method.read();Method.keep()}
export function runHidden(){const copy=ops;{const ops=other;copy.update(Hidden,{read:value})}Hidden.read();Hidden.keep()}
export function runSaved(){const write=ops.update;{const ops=other;write(Saved,{read:value})}Saved.read();Saved.keep()}
export function runShadow(){const ops={update(target={},fields={}){return fields}};const copy=ops;copy.update(Shadow,{read:value});Shadow.read();Shadow.keep()}
export function runMutable(){let copy=ops;copy=other;copy.update(Mutable,{read:value});Mutable.read();Mutable.keep()}
export function runChanged(){let write=ops.update;write=other.update;write(Changed,{read:value});Changed.read();Changed.keep()}
class Double {static read(){return 1} static keep(){return 2}}
class Nested {static read(){return 1} static keep(){return 2}}
class Picked {static read(){return 1} static keep(){return 2}}
class Shorthand {static read(){return 1} static keep(){return 2}}
class Opaque {static read(){return 1} static keep(){return 2}}
export function runDouble(){const first=ops;const copy=first;copy.update(Double,{read:value});Double.read();Double.keep()}
export function runNested(){const first=ops;const write=first.update;write(Nested,{read:value});Nested.read();Nested.keep()}
export function runPicked(){const {update:write}=ops;write(Picked,{read:value});Picked.read();Picked.keep()}
export function runShorthand(){const {update}=ops;update(Shorthand,{read:value});Shorthand.read();Shorthand.keep()}
export function runOpaque(){const copy=ops;const key=Math.random()?'read':'keep';copy.update(Opaque,{[key]:value});Opaque.read();Opaque.keep()}`,
      },
      [
        ...[
          'Local',
          'Method',
          'Hidden',
          'Saved',
          'Double',
          'Nested',
          'Picked',
          'Shorthand',
          ...unchanged,
        ].map((owner) => `Function:${app}:run${owner} -> Method:${app}:${owner}.keep#0`),
        ...unchanged.map((owner) => `Function:${app}:run${owner} -> Method:${app}:${owner}.read#0`),
        `Function:${app}:runShadow -> Method:${app}:runShadow.update@16:39#2`,
      ],
    );
  });

  test('keeps namespace copies inactive before their declarations .' + ext, async () => {
    const app = 'app.' + ext;
    // TS2448 and TS2454. None of the three calls can use a later initializer.
    await assertCachedCalls(
      {
        ['lib.' + ext]: `export const update=Object.assign;`,
        [app]: `import * as ops from './lib.js'
class Invalid {static read(){return 1} static keep(){return 2}}
class Later {static read(){return 1} static keep(){return 2}}
const value=Math.random()?()=>0:()=>2;
export function late(){write(Invalid,{read:value});const write=ops.update;Invalid.read();Invalid.keep()}
export function delayed(){copy.update(Later,{read:value});const copy=ops;Later.read();Later.keep()}
class Early {static read(){return 1} static keep(){return 2}}
export function destructured(){write(Early,{read:value});const {update:write}=ops;Early.read();Early.keep()}`,
      },
      [
        ['late', 'Invalid'],
        ['delayed', 'Later'],
        ['destructured', 'Early'],
      ].flatMap(([fn, owner]) =>
        ['read', 'keep'].map(
          (method) => `Function:${app}:${fn} -> Method:${app}:${owner}.${method}#0`,
        ),
      ),
    );
  });

  test('tracks writes through saved indexed namespace classes .' + ext, async (t) => {
    const model = 'model.' + ext;
    const app = 'app.' + ext;
    const kept = (target: string) => 'Function:' + app + ':run -> Method:' + model + ':' + target;
    await assertCachedCalls(
      {
        [model]: `export class Selected {static read(){return 1} static keep(){return 1}}
export class Quoted {static read(){return 2}}
export class Saved {static read(){return 3}}
export class Updated {static read(){return 6} static keep(){return 6}}
export class Built {static read(){return 8}}
export class Reader {static read(){return 5}}
export class Clean {static read(){return 4}}`,
        [app]: `import * as api from './model.js'
function other(){return 0}
function replacement(){return 7}
const key='Selected', method='read'
const first=api[key]
first.read=other
const second=api['Quoted']
second[method]=other
const local=api, third=local['Saved'], copy=third
copy.read=other
const reader=api['Reader']
const updated=api['Updated']
Object.assign(updated,{read:replacement})
const initial=api['Built'], Creator=initial
initial.read=other
export function create(){return new Creator()}
function shadow(){const api={Clean:class {static read(){return 0}}};const item=api['Clean'];item.read=other}
export function run(){api.Selected.read(); api.Selected.keep(); api.Quoted.read(); api.Saved.read(); api.Clean.read(); reader.read(); first.read(); api.Updated.read(); api.Updated.keep(); updated.read(); api.Built.read()}`,
      },
      [
        kept('Selected.keep#0'),
        kept('Clean.read#0'),
        kept('Reader.read#0'),
        kept('Updated.keep#0'),
        'Function:' + app + ':run -> Function:' + app + ':other',
        'Function:' + app + ':run -> Function:' + app + ':replacement',
        'Function:' + app + ':create -> Class:' + model + ':Built',
      ],
      ({ graph }) => {
        const calls = new Set(
          Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id),
        );
        t.assert.equal(
          calls.has(
            'rel:CALLS:Function:' + app + ':run->Method:' + model + ':Reader.read#0:18:119:18:132',
          ),
          true,
        );
      },
    );
  });

  test('excludes replacements on indexed namespace values .' + ext, async (t) => {
    const model = 'model.' + ext;
    const app = 'app.' + ext;
    const kept = (target: string) => 'Function:' + app + ':run -> Method:' + model + ':' + target;
    await assertCachedCalls(
      {
        [model]: `export class Direct {static read(){return 1} static keep(){return 1}}
export class Copied {static read(){return 2}}
export class Assigned {static read(){return 3} static keep(){return 3}}
export class Reflected {static read(){return 4}}
export class Invoked {static read(){return 5}}
export class Idle {static read(){return 6}}
export class Dead {static read(){return 7}}
export class Nested {static read(){return 8}}
export class Clean {static read(){return 9}}`,
        [app]: `import * as api from './model.js'
function other(){return 0}
api['Direct'].read=other
const root=api, key='Copied', member='read'
root[key][member]=other
Object.assign(api['Assigned'],{read:other})
Reflect.set(api['Reflected'],'read',other)
function replace(){api['Invoked'].read=other}
replace()
function idle(){api['Idle'].read=other}
if(false)api['Dead'].read=other
false && Object.assign(api['Dead'],{read:other})
function nested(){api['Nested'].read=other;return api.Nested.read()}
export function local(){const Object={assign(value=api.Clean,change={read:other}){return value}};Object.assign(api['Clean'],{read:other})}
export function run(){api.Direct.read();api.Direct.keep();api.Copied.read();api.Assigned.read();api.Assigned.keep();api.Reflected.read();api.Invoked.read();api.Idle.read();api.Dead.read();api.Clean.read()}`,
      },
      [
        'File:' + app + ' -> Function:' + app + ':replace',
        'Function:' + app + ':local -> Method:' + app + ':local.assign@13:38#2',
        kept('Direct.keep#0'),
        kept('Assigned.keep#0'),
        kept('Idle.read#0'),
        kept('Dead.read#0'),
        kept('Clean.read#0'),
      ],
      ({ graph }) => {
        const calls = new Set(
          Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id),
        );
        t.assert.equal(
          calls.has(
            'rel:CALLS:Function:' + app + ':run->Method:' + model + ':Idle.read#0:15:156:15:171',
          ),
          true,
        );
      },
    );
  });

  test('verifies quoted copies of exported mutators .' + ext, async () => {
    const app = 'app.' + ext;
    const lib = 'lib.' + ext;
    const unchanged = ['Shadow', 'Changed', 'Ordinary', 'Decoy', 'Rebound', 'Replaced', 'Other'];
    await assertCachedCalls(
      {
        [lib]: `export const update=Object.assign;export const put=Reflect.set;export function other(target={},fields={}){return fields}`,
        [app]: String.raw`import * as ops from './lib.js'
class Literal {static read(){return 1} static keep(){return 2}}
class Captured {static read(){return 1} static keep(){return 2}}
class Nested {static read(){return 1} static keep(){return 2}}
class Two {static read(){return 1} static keep(){return 2}}
class Three {static read(){return 1} static keep(){return 2}}
class Reused {static read(){return 1} static keep(){return 2}}
class Replaced {static read(){return 1} static keep(){return 2}}
class Other {static read(){return 1} static keep(){return 2}}
class Decoy {static read(){return 1} static keep(){return 2}}
class Rebound {static read(){return 1} static keep(){return 2}}
class Escaped {static read(){return 1} static keep(){return 2}}
class Saved {static read(){return 1} static keep(){return 2}}
class Group {static read(){return 1} static keep(){return 2}}
class Setter {static read(){return 1} static keep(){return 2}}
class Named {static read(){return 1} static keep(){return 2}}
class Hidden {static read(){return 1} static keep(){return 2}}
class Static {static read(){return 1} static keep(){return 2}}
class Shadow {static read(){return 1} static keep(){return 2}}
class Changed {static read(){return 1} static keep(){return 2}}
class Ordinary {static read(){return 1} static keep(){return 2}}
const value=Math.random()?()=>0:()=>2;
const other=Object.create(null); other.update=Object.keys; other.other=Object.keys;
const field=Math.random()?'read':'keep';
export function runLiteral(){const write=ops['update'];write(Literal,{read:value});Literal.read();Literal.keep()}
export function runNested(){const first=ops;{const ops=other;const write=first['update'];write(Nested,{read:value})};Nested.read();Nested.keep()}
export function runDecoy(){const first=other;{const ops=other;const write=first['update'];write(Decoy,{read:value})};Decoy.read();Decoy.keep()}
export function runRebound(){const first=ops;{const first=other;const write=first['update'];write(Rebound,{read:value})};Rebound.read();Rebound.keep()}
export function runTwo(){const selected=ops['update'];const put=selected;put(Two,{read:value});Two.read();Two.keep()}
export function runThree(){const captured=ops['update'];const bridge=captured;const put=bridge;put(Three,{read:value});Three.read();Three.keep()}
export function runReused(){const saved=ops['update'];const put=saved;saved(Reused,{read:value});put(Reused,{read:value});Reused.read();Reused.keep()}
export function runReplaced(){const selected=ops['update'];let put=selected;put=other.update;put(Replaced,{read:value});Replaced.read();Replaced.keep()}
export function runOther(){const selected=ops['update'];{const selected=other['update'];const put=selected;put(Other,{read:value})};Other.read();Other.keep()}
export function runCaptured(){const first=ops;const write=first['update'];write(Captured,{read:value});Captured.read();Captured.keep()}
export function runEscaped(){const write=ops['up\u0064ate'];write(Escaped,{read:value});Escaped.read();Escaped.keep()}
export function runSaved(){const key='update';const write=ops[key];write(Saved,{read:value});Saved.read();Saved.keep()}
export function runGroup(){const write=(ops['update']);write(Group,{read:value});Group.read();Group.keep()}
export function runSetter(){const put=ops['put'];put(Setter,'read',value);Setter.read();Setter.keep()}
export function runNamed(){const {update:put}=ops;put(Named,{read:value});Named.read();Named.keep()}
export function runHidden(){const put=ops['update'];{const ops=other;put(Hidden,{read:value})};Hidden.read();Hidden.keep()}
export function runStatic(){const put=ops['update'];put(Static,{[field]:value});Static.read();Static.keep()}
export function runShadow(){const ops=other;const put=ops['update'];put(Shadow,{read:value});Shadow.read();Shadow.keep()}
export function runChanged(){let write=ops['update'];write=other['update'];write(Changed,{read:value});Changed.read();Changed.keep()}
export function runOrdinary(){const put=ops['other'];put(Ordinary,{read:value});Ordinary.read();Ordinary.keep()}`,
      },
      [
        ...[
          'Literal',
          'Captured',
          'Nested',
          'Two',
          'Three',
          'Reused',
          'Escaped',
          'Saved',
          'Group',
          'Setter',
          'Named',
          'Hidden',
          ...unchanged,
        ].map((owner) => `Function:${app}:run${owner} -> Method:${app}:${owner}.keep#0`),
        ...unchanged.map((owner) => `Function:${app}:run${owner} -> Method:${app}:${owner}.read#0`),
        `Function:${app}:runOrdinary -> Function:${lib}:other`,
      ],
    );
  });

  test('keeps source keys and symbol identities on copied writes .' + ext, async () => {
    const app = 'app.' + ext;
    const owner = 'Function:' + app + ':typed -> Method:' + app + ':Typed.';
    await assertCachedCalls(
      {
        [app]: String.raw`class Typed {static read(){return true} static keep(){return true} static [Symbol.hasInstance](){return true} static '[Symbol.hasInstance]'(){return true}}
class Partial {static read(){return true} static keep(){return true}}
class Unknown {static read(){return true} static keep(){return true}}
const change=Object.assign;
const value=Math.random()?()=>true:()=>false;
export function typed(){change(Typed,{['r\u0065ad']:value,/* key */ extra:value,'[Symbol.hasInstance]':value});Typed.read();Typed.keep();Typed['[Symbol.hasInstance]']();Typed[Symbol.hasInstance]()}
export function partial(){const other={keep:value};change(Partial,{read:value,...other});Partial.read();Partial.keep()}
export function unknown(){const key=Math.random()?'keep':'read';change(Unknown,{[key]:value});Unknown.read();Unknown.keep()}`,
      },
      [owner + 'keep#0', owner + '[Symbol.hasInstance]#0'],
    );
  });

  test(
    'keeps unrelated methods for complete literal keys without inferring their value types .' + ext,
    async () => {
      const app = 'app.' + ext;
      const library = 'library.' + ext;
      await assertCachedCalls(
        {
          [library]: `export class Value {static read(){return 1} static keep(){return 2}}`,
          [app]: `import * as M from './library.js'
class Named {static read(){return 1} static keep(){return 2}}
class Inline {static read(){return 1} static keep(){return 2}}
class Method {static read(){return 1} static keep(){return 2}}
class Short {static read(){return 1} static keep(){return 2}}
class Spread {static read(){return 1} static keep(){return 2}}
class Descriptor {static read(){return 1} static keep(){return 2}}
class Literal {static read(){return 1} static keep(){return 2}}
class Keyed {static read(){return 1} static keep(){return 2}}
const read=Math.random()?()=>4:()=>5;
const extras = {keep:read};
export function direct(){Object.assign(M.Value,{read:read});M.Value.keep();M.Value.read()}
export function assign(){Object.assign(Named,{label:1,read:read});Named.keep();Named.read()}
export function inline(){Object.assign(Inline,{read:()=>4});Inline.keep()}
export function method(){Object.assign(Method,{read(){return 4}});Method.keep()}
export function shorthand(){Object.assign(Short,{read});Short.keep();Short.read()}
export function spread(){Object.assign(Spread,{read,...extras});Spread.keep();Spread.read()}
export function descriptor(){const desc={value:read};Object.defineProperties(Descriptor,{read:desc});Descriptor.keep();Descriptor.read()}
export function literal(){Object.assign(Literal,{['read']:read});Literal.keep();Literal.read()}
export function keyed(){const key=Math.random()?'keep':'read';Object.assign(Keyed,{[key]:read});Keyed.keep();Keyed.read()}`,
        },
        [
          ['direct', library, 'Value'],
          ['assign', app, 'Named'],
          ['inline', app, 'Inline'],
          ['method', app, 'Method'],
          ['shorthand', app, 'Short'],
          ['descriptor', app, 'Descriptor'],
          ['literal', app, 'Literal'],
        ].map(
          ([name, file, owner]) =>
            'Function:' + app + ':' + name + ' -> Method:' + file + ':' + owner + '.keep#0',
        ),
      );
    },
  );

  test('distinguishes string writes from symbols and private methods in .' + ext, async (t) => {
    const app = 'app.' + ext;
    const files = {
      [app]: `class Defined {static [Symbol.hasInstance](){return true} static '[Symbol.hasInstance]'(){return true}}
class Setter {static [Symbol.hasInstance](){return true} static '[Symbol.hasInstance]'(){return true}}
class Multiple {static [Symbol.hasInstance](){return true} static '[Symbol.hasInstance]'(){return true}}
class Hidden {static #check(){return true} static '#check'(){return true} static go(){return Hidden.#check()}}
class Regular {static check(){return true} static keep(){return true}}
class Labels {static [Symbol.hasInstance](){return true} static '[Symbol.hasInstance]'=1}
class Nested {static '#check'(){return true} static '["#check"]'(){return true}}
function changed(){return false}
export function define(){Object.defineProperty(Defined,'[Symbol.hasInstance]',{value:changed});Defined[Symbol.hasInstance]();Defined['[Symbol.hasInstance]']()}
export function setter(){Reflect.set(Setter,'[Symbol.hasInstance]',changed);Setter[Symbol.hasInstance]();Setter['[Symbol.hasInstance]']()}
export function multiple(){Object.defineProperties(Multiple,{'[Symbol.hasInstance]':{value:changed}});Multiple[Symbol.hasInstance]();Multiple['[Symbol.hasInstance]']()}
export function hidden(){Object.defineProperty(Hidden,'#check',{value:changed});Hidden.go();Hidden['#check']()}
export function regular(){Object.defineProperty(Regular,'check',{value:changed});Regular.keep();Regular.check()}
export function labels(){Object.assign(Labels,{'[Symbol.hasInstance]':2});Labels[Symbol.hasInstance]()}
export function nested(){Reflect.defineProperty(Nested,'["#check"]',{value:changed});Nested['#check']();Nested['["#check"]']()}`,
    };
    // A mutation names the text property. Its private or symbol namesake
    // keeps both its method identity and the original call span.
    const targets = [
      ['Method:' + app + ':Hidden.go#0', 'Hidden.#check', '4:93:4:108'],
      ['Function:' + app + ':define', 'Defined.[Symbol.hasInstance]', '9:95:9:124'],
      ['Function:' + app + ':setter', 'Setter.[Symbol.hasInstance]', '10:76:10:104'],
      ['Function:' + app + ':multiple', 'Multiple.[Symbol.hasInstance]', '11:102:11:132'],
      ['Function:' + app + ':hidden', 'Hidden.go', '12:80:12:91'],
      ['Function:' + app + ':regular', 'Regular.keep', '13:81:13:95'],
      ['Function:' + app + ':labels', 'Labels.[Symbol.hasInstance]', '14:74:14:102'],
      ['Function:' + app + ':nested', 'Nested.["#check"]', '15:85:15:103'],
    ].map(([source, method, span]) => ({
      source,
      target: 'Method:' + app + ':' + method + '#0',
      span,
    }));
    await assertCachedCalls(
      files,
      targets.map(({ source, target }) => source + ' -> ' + target),
      ({ graph }) =>
        t.assert.deepEqual(
          new Set(Array.from(graph.iterRelationshipsByType('CALLS'), (edge) => edge.id)),
          new Set(
            targets.map(
              ({ source, target, span }) => 'rel:CALLS:' + source + '->' + target + ':' + span,
            ),
          ),
        ),
    );
  });

  test('static initialization replaces only the written method in .' + ext, async () => {
    const app = 'app.' + ext;
    const models = 'models.' + ext;
    const exported = 'exported.' + ext;
    await assertCachedCalls(
      {
        [exported]: `exports.Child = class Real {
  static run() { return 1; }
  static keep() { return 3; }
  static { this.run = () => 2; }
};`,
        [models]: `export class Pair {
  static run() {return 1}
  run(n) {return n}
  static {this['run'] = () => 2}
}
export class Parent {static run(){return 1}}
export class Derived extends Parent {
  static {this.run=()=>2}
  static base(){return super.run()}
}
export class Relay extends Derived {static next(){return super.run()}}
export class Safe {
  static run(){return 1}
  static {this.run ??= ()=>3; this.run = this.run}
  static {if (false) this.run = () => 4}
  static {Safe.run = () => 5; function Safe(){}}
  static {const same = this.run; this.run = same}
  static {this.run = this.run.bind(this)}
  static later(){this.run=()=>2}
}
export class Override extends Derived { static run(){return 1} }
export class Explicit { static run(){return 1} static {Explicit.run=()=>2; Explicit.run()} }
export class Field {static run(){return 1} static other=(this.run=()=>2)}
export class First {go(){return true}}
export class Chain {static run(){return new First()} static {this.run=globalThis.pick}}
export class Before {static run(){return 1} static {this.run(); this.run=()=>2}}
export class After {static run(){return 1} static {this.run=()=>2; this.run()}}`,
        [app]: `const {Child: Imported} = require('./exported');
import {Pair, Parent, Derived, Safe, Chain, Explicit, Override, Field} from './models';
export function replaced(){return Imported.run()}
export function copied(){const Saved=Imported; return Saved.run()}
export function field(){return Field.run()}
export function untouched(){return Imported.keep()}
export function changed(){return Pair.run()}
export function instance(){return new Pair().run(3)}
export function derived(){return Derived.run()}
export function base(){return Parent.run()}
export function own(){return Override.run()}
export function explicit(){return Explicit.run()}
export function safe(){return Safe.run()}
export function chain(){return Chain.run().go()}`,
      },
      [
        'Function:' + app + ':untouched -> Method:' + exported + ':Real@0:16.keep#0',
        'Function:' + app + ':instance -> Class:' + models + ':Pair',
        'Function:' + app + ':instance -> Method:' + models + ':Pair.run#1',
        'Function:' + app + ':base -> Method:' + models + ':Parent.run#0',
        'Function:' + app + ':own -> Method:' + models + ':Override.run#0',
        'Function:' + app + ':safe -> Method:' + models + ':Safe.run#0',
        'Method:' + models + ':Chain.run#0 -> Class:' + models + ':First',
        'Method:' + models + ':Derived.base#0 -> Method:' + models + ':Parent.run#0',
        'Class:' + models + ':Before -> Method:' + models + ':Before.run#0',
      ],
    );
  });
}

test('keeps sibling methods on a namespace import loaded with require', async () => {
  await assertCachedCalls(
    {
      'lib.js': 'export const update=Object.assign;',
      'app.js': `const ops=require('./lib.js');
class Loaded {static read(){return 1} static keep(){return 2}}
const value=Math.random()?()=>0:()=>2;
export function loaded(){ops.update(Loaded,{read:value});Loaded.read();Loaded.keep()}`,
    },
    ['Function:app.js:loaded -> Method:app.js:Loaded.keep#0'],
  );
});
