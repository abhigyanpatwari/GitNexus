import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
import { assertCachedCalls, assertCallAt } from '../../../support/cached-calls.js';
import {
  expectRefusal,
  methodTargets,
} from '../../../../../test/helpers/parameter-destructuring.js';

it('projects JSDoc tuple parameters by position and keeps unrelated methods separate', async () => {
  const widget = 'Method:model.ts:Widget.draw#0';
  const other = 'Method:model.ts:Other.draw#0';
  await assertCachedCalls(
    {
      'model.ts': `export class Widget { draw() {return 1} }
export class Other { draw() {return 2} }`,
      'plain.js': `import { Widget, Other } from './model.js';
/** @param {[Widget]} values */
export function first([item]) { return item.draw() }
/** @param {[Other, Widget]} values */
export function skipped([, item]) { return item.draw() }
/** @param {[a: Other, b: Widget]} values */
export function labelled([, item]) { return item.draw() }
/** @param {[Other, [Widget]]} values */
export function nested([, [item]]) { return item.draw() }
/** @param {[Widget?]} values */
export function fallback([item = new Widget()]) { return item.draw() }
/** @param {Other} head @param {[Widget]} tail */
export function second(head, [item]) { return item.draw() }
/** @param {{item: Other}} values */
export function object({item}) { return item.draw() }
/** @param {[any]} values */
export function unknown([item]) { return item.draw() }`,
    },
    [
      'Function:plain.js:first -> ' + widget,
      'Function:plain.js:skipped -> ' + widget,
      'Function:plain.js:labelled -> ' + widget,
      'Function:plain.js:nested -> ' + widget,
      'Function:plain.js:fallback -> Class:model.ts:Widget',
      'Function:plain.js:fallback -> ' + widget,
      'Function:plain.js:second -> ' + widget,
      'Function:plain.js:object -> ' + other,
    ],
    ({ graph }) => {
      assertCallAt(graph, 'Function:plain.js:first', widget, '3:39:3:50');
      assertCallAt(graph, 'Function:plain.js:skipped', widget, '5:43:5:54');
      assertCallAt(graph, 'Function:plain.js:labelled', widget, '7:44:7:55');
      assertCallAt(graph, 'Function:plain.js:nested', widget, '9:44:9:55');
      assertCallAt(graph, 'Function:plain.js:fallback', widget, '11:57:11:68');
      assertCallAt(graph, 'Function:plain.js:second', widget, '13:46:13:57');
      assertCallAt(graph, 'Function:plain.js:object', other, '15:40:15:51');
    },
  );
});

it('resolves parameters and array bindings named undefined without leaking their types', async () => {
  const widget = 'Method:model.ts:Widget.draw#0';
  const other = 'Method:model.ts:Other.draw#0';
  await assertCachedCalls(
    {
      'model.ts': `export class Widget { draw() {return 1} }
export class Other { draw() {return 2} }`,
      'app.ts': `import type { Widget, Other } from './model.js';
export function direct([undefined]: [Widget]) { return undefined.draw() }
export function nested([, [undefined]]: [Widget, [Other]]) { return undefined.draw() }
export function shadow(undefined: Other) { return undefined.draw() }
export function unknown(undefined: any) { return undefined.draw() }`,
      'plain.js': `import { Widget } from './model.js';
export function local() { const [undefined] = [new Widget()]; return undefined.draw() }
/** @param {Widget} undefined */
export function shadow(undefined) { return undefined.draw() }
/** @param {*} undefined */
export function unknown(undefined) { return undefined.draw() }`,
    },
    [
      'Function:app.ts:direct -> ' + widget,
      'Function:app.ts:nested -> ' + other,
      'Function:app.ts:shadow -> ' + other,
      'Function:plain.js:local -> Class:model.ts:Widget',
      'Function:plain.js:local -> ' + widget,
      'Function:plain.js:shadow -> ' + widget,
    ],
    ({ graph }) => {
      assertCallAt(graph, 'Function:app.ts:direct', widget, '2:55:2:71');
      assertCallAt(graph, 'Function:app.ts:nested', other, '3:68:3:84');
      assertCallAt(graph, 'Function:app.ts:shadow', other, '4:50:4:66');
      assertCallAt(graph, 'Function:plain.js:local', widget, '2:69:2:85');
      assertCallAt(graph, 'Function:plain.js:shadow', widget, '4:43:4:59');
    },
  );
});

describe('TS destructured parameter type bindings (#1646)', () => {
  const result = useFixture('ts-param-destructuring', {
    'models.ts': `
export class Address {
  save(): void {}
}

export class Other {
  save(): void {}
}

export class Profile {
  address: Address = new Address();
}

export class User {
  address: Address = new Address();
  profile: Profile = new Profile();
}
`,
    'app.ts': `
import type { User as TypeOnlyUser } from './models.js';
import { Address, Profile, User } from './models.js';

export function fromTypedParam(other: string, { address }: TypeOnlyUser): void {
  address.save();
}

export function fromRenamedNestedParam({ profile: { address: nestedAddr } }: User): void {
  nestedAddr.save();
}

export function fromInlineTypedParam({ address }: { address: Address }): void {
  address.save();
}

export function fromNestedInlineParam({
  profile: { address },
}: {
  profile: { address: Address };
}): void {
  address.save();
}

export function fromInlineIntermediateType({
  profile: { address },
}: {
  profile: Profile;
}): void {
  address.save();
}

export function fromRenamedDefaultParam({ address: addr = new Address() }): void {
  addr.save();
}

export function fromOuterDefaultParam({ address } = new User()): void {
  address.save();
}

export function fromNestedDefaultParam({ profile: { address = new Address() } = {} }): void {
  address.save();
}

export function fromArrowClosureParam({ address }: User): () => void {
  const runClosure = (): void => {
    address.save();
  };
  return runClosure;
}

export function fromUnknownInlineControl({ address }: { address: unknown }): void {
  // @ts-expect-error negative control
  address.save();
}

export function fromArrayWrapperControl({ address }: User[]): void {
  // @ts-expect-error negative control: container wrapper must not bind element properties
  address.save();
}

export function fromRestControl({ address, ...rest }: User): void {
  address.save();
  // @ts-expect-error negative control: rest binding must stay unresolved
  rest.save();
}
`,
  });

  const callTargets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((e) => e.source === caller)
      .map((e) => e.rel.targetId);

  it('resolves named and import-type destructured params: ({ address }: TypeOnlyUser)', () => {
    expect(callTargets('fromTypedParam')).toContain('Method:models.ts:Address.save#0');
  });

  it('resolves nested and renamed destructured params: ({ profile: { address: nestedAddr } }: User)', () => {
    expect(callTargets('fromRenamedNestedParam')).toContain('Method:models.ts:Address.save#0');
  });

  it('resolves inline object-typed destructured params: ({ address }: { address: Address })', () => {
    expect(callTargets('fromInlineTypedParam')).toContain('Method:models.ts:Address.save#0');
  });

  it('resolves nested inline object-typed params', () => {
    expect(callTargets('fromNestedInlineParam')).toContain('Method:models.ts:Address.save#0');
  });

  it('resolves mixed inline intermediate type + nested destructuring ({ profile: Profile })', () => {
    expect(callTargets('fromInlineIntermediateType')).toContain('Method:models.ts:Address.save#0');
  });

  it('resolves renamed parameter defaults: ({ address: addr = new Address() })', () => {
    expect(callTargets('fromRenamedDefaultParam')).toContain('Method:models.ts:Address.save#0');
  });

  it('resolves outer default constructor params: ({ address } = new User())', () => {
    expect(callTargets('fromOuterDefaultParam')).toContain('Method:models.ts:Address.save#0');
  });

  it('resolves nested default params inside object fallback: ({ profile: { address = new Address() } = {} })', () => {
    expect(callTargets('fromNestedDefaultParam')).toContain('Method:models.ts:Address.save#0');
  });

  it('resolves nested closure references to destructured param bindings', () => {
    expect(callTargets('runClosure')).toContain('Method:models.ts:Address.save#0');
  });

  it('keeps unknown inline types unresolved (precision guard)', () => {
    expect(callTargets('fromUnknownInlineControl')).toEqual([]);
  });

  it('does not unpack container wrappers like User[] onto object fields', () => {
    expect(callTargets('fromArrayWrapperControl')).toEqual([]);
  });

  it('binds explicit fields while leaving rest bindings unresolved', () => {
    const targets = callTargets('fromRestControl');
    expect(targets).toContain('Method:models.ts:Address.save#0');
    expect(targets).not.toContain('Method:models.ts:Other.save#0');
    expect(targets).toHaveLength(1);
  });
});

describe('destructured carrier identity', () => {
  const result = useFixture('destructured-params', {
    'collision.ts': `
export class RealArg { ping() { return 'real-arg'; } }
export class CarrierLeaf { ping() { return 'carrier-leaf'; } }
export class CarrierBox { item = new CarrierLeaf(); ping() { return 'carrier-box'; } }
export function collision(__destruct_param_0: RealArg, {item}: CarrierBox) { return [__destruct_param_0.ping(),item.ping()]; }
`,
    'arrow-collision.js': `
export class JsReal { ping() { return 'param'; } }
export class JsChild { ping() { return 'child'; } }
export class JsBox { item = new JsChild(); ping() { return 'box'; } }
/**
 * @param {JsReal} __destruct_param_0
 * @param {JsBox} box
 */
export const arrowCollision = (__destruct_param_0, {item: local}) => [__destruct_param_0.ping(), local.ping()];
`,
  });

  it.each([
    ['collision', 'collision.ts', 'RealArg', 'CarrierLeaf'],
    ['arrowCollision', 'arrow-collision.js', 'JsReal', 'JsChild'],
  ])('keeps the explicit parameter and field targets in %s', (caller, file, parameter, field) => {
    const targets = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.rel.targetId.startsWith('Method:'))
      .map((edge) => edge.rel.targetId);
    expect(new Set(targets)).toEqual(
      new Set([parameter, field].map((owner) => `Method:${file}:${owner}.ping#0`)),
    );
  });
});

describe('declared destructuring types', () => {
  const result = useFixture('destructured-params', {
    'union.ts': `
export class LeftUnion { only() { return 'left'; } }
export class RightUnion { other() { return 'right'; } }
export class DecoyUnion { only() { return 'decoy'; } }
export function unsafeDefault({item = new LeftUnion()}: {item?: LeftUnion | RightUnion}) { return item.only(); }
`,
    'missing.ts': `
export class MissingLeaf { ping() { return 'missing'; } }
export class MissingDecoy { ping() { return 'decoy'; } }
export function missing({item = new MissingLeaf()}: {other: boolean}) { return item.ping(); }
`,
    'nullable.ts': `
export class NullLeaf { ping() { return 'nullable-leaf'; } }
export class NullDecoy { ping() { return 'decoy'; } }
export class NullBox { item = new NullLeaf(); }
export function nullable({item}: NullBox | null) { return item.ping(); }
`,
    'undefined.ts': `
export class MaybeLeaf { ping() { return 'leaf'; } }
export class MaybeBox { item = new MaybeLeaf(); }
export function maybe({item}: MaybeBox | undefined) { return item.ping(); }
export const withDefault = ({item}: MaybeBox | undefined = new MaybeBox()) => item.ping();
export function optional({item}?: MaybeBox) { return item.ping(); }
`,
    'annotated-default.ts': `
export class Expected { ping() {return 'expected';} }
export class Derived extends Expected {}
export class Rejected { only() {return 'no';} }
export const inferred = ({item: local = new Expected()}) => local.ping();
export const annotated = ({item: local = new Derived()}: {item?: Expected}) => local.ping();
export function renamedMissing({item: local = new Rejected()}: {other: string}) { return local.only(); }
`,
    'nested-maybe.ts': `
export class NestLeaf { ping() {return 'nested';} }
export class NestBox { item = new NestLeaf(); }
export function nestedNull({box: {item}}: {box: NestBox | null}) { return item.ping(); }
export function nestedDefault({box: {item} = new NestBox()}: {box?: NestBox}) { return item.ping(); }
`,
    'optional-fields.ts': `
export class OptLeaf { ping() {return 'optional';} }
export function optionalField({item}: {item?: OptLeaf}) { return item.ping(); }
export function validField({item = new OptLeaf()}: {item?: OptLeaf}) { return item.ping(); }
export function nullField({item = new OptLeaf()}: {item: OptLeaf | null}) { return item.ping(); }
export function defaultOnly({item = new OptLeaf()}: {item?: undefined}) { return item.ping(); }
`,
    'named-fields.ts': `
export class FieldLeaf { ping() {return 'leaf';} }
export class NullableMember { item: FieldLeaf | null = null; }
export function namedNullableField({item}: NullableMember) { return item.ping(); }
export function namedSafeField({item}: NullableMember) { return item?.ping(); }
export function inlineSafeField({item}: {item?: FieldLeaf}) { return item?.ping(); }
`,
    'named-defaults.ts': `
export class OptPart { ping() { return 'part'; } }
export class WithUndef { item: OptPart | undefined = undefined; }
export class WithNull { item: OptPart | null = null; }
export class DeepNullable { box: WithNull | null = null; }
export function namedDefault({item = new OptPart()}: WithUndef) { return item.ping(); }
export function namedNullDefault({item = new OptPart()}: WithNull) { return item.ping(); }
export function deepInvalid({box: {item}}: DeepNullable) { return item?.ping(); }
export function guarded({item}: WithNull) { if (item) return item.ping(); }
`,
  });

  it.each([
    ['unsafeDefault', 'union.ts', 5, 'only', 'receiver-type-unresolved'],
    ['missing', 'missing.ts', 4, 'ping', 'receiver-type-unresolved'],
    ['nullable', 'nullable.ts', 5, 'ping', 'receiver-type-unresolved'],
    ['maybe', 'undefined.ts', 4, 'ping', 'receiver-type-unresolved'],
    ['optional', 'undefined.ts', 6, 'ping', 'receiver-type-unresolved'],
    ['renamedMissing', 'annotated-default.ts', 7, 'only', 'receiver-type-unresolved'],
    ['nestedNull', 'nested-maybe.ts', 4, 'ping', 'receiver-type-unresolved'],
    ['optionalField', 'optional-fields.ts', 3, 'ping', 'receiver-unresolved'],
    ['nullField', 'optional-fields.ts', 5, 'ping', 'receiver-unresolved'],
    ['defaultOnly', 'optional-fields.ts', 6, 'ping', 'receiver-type-unresolved'],
    ['namedNullableField', 'named-fields.ts', 4, 'ping', 'receiver-unresolved'],
    ['namedNullDefault', 'named-defaults.ts', 7, 'ping', 'receiver-unresolved'],
    ['deepInvalid', 'named-defaults.ts', 8, 'ping', 'receiver-unresolved'],
  ] as const)('records why %s has no method target', (caller, file, line, method, reason) => {
    expect(methodTargets(result(), caller)).toEqual([]);
    expectRefusal(result(), file, line, method, reason);
  });

  it.each([
    ['withDefault', 'undefined.ts:MaybeLeaf'],
    ['inferred', 'annotated-default.ts:Expected'],
    ['annotated', 'annotated-default.ts:Expected'],
    ['nestedDefault', 'nested-maybe.ts:NestLeaf'],
    ['namedSafeField', 'named-fields.ts:FieldLeaf'],
    ['namedDefault', 'named-defaults.ts:OptPart'],
    ['guarded', 'named-defaults.ts:OptPart'],
    ['inlineSafeField', 'named-fields.ts:FieldLeaf'],
    ['validField', 'optional-fields.ts:OptLeaf'],
  ])('keeps the initialized receiver in %s', (caller, owner) => {
    expect(methodTargets(result(), caller)).toEqual([`Method:${owner}.ping#0`]);
  });
});

describe('guarded optional union defaults', () => {
  const result = useFixture('destructured-params', {
    'guard.ts': `export class Left { left() { return 'left'; } }
export class Right { right() { return 'right'; } }
export class Decoy { left() {} right() {} }
export class Wrong { wrong() {} }
export class Custom {
  static [Symbol.hasInstance](value: unknown): value is Right { return value instanceof Right; }
  left() {}
}
export function either({item = new Left()}: {item?: Left | Right}) {
  return item instanceof Left ? item.left() : item.right();
}
export function renamed({item: local = new Right()}: {item?: Left | Right}) {
  if (local instanceof Right) return local.right();
  else return local.left();
}
export function nested({box: {item = new Left()}}: {box: {item?: Left | Right}}) {
  if (!(item instanceof Left)) return item.right();
}
export function invalid({item = new Wrong()}: {item?: Left | Right}) {
  if (!(item instanceof Left)) return item.right();
}
export function shadow(Left: typeof Right, {item = new Right()}: {item?: Left | Right}) {
  if (!(item instanceof Left)) return item.right();
}
export function custom({item = new Right()}: {item?: Custom | Right}) {
  if (!(item instanceof Custom)) return item.right();
}
export function rewritten({item = new Right()}: {item?: Left | Right}) {
  if (item instanceof Left) return;
  item = new Left();
  return item.right();
}`,
  });

  it.each(['either', 'renamed'])('selects both owners in %s', (caller) => {
    expect(methodTargets(result(), caller).sort()).toEqual([
      'Method:guard.ts:Left.left#0',
      'Method:guard.ts:Right.right#0',
    ]);
  });

  it('tracks the nested member under a negated guard', () => {
    expect(methodTargets(result(), 'nested')).toEqual(['Method:guard.ts:Right.right#0']);
  });

  it.each(['invalid', 'shadow', 'custom', 'rewritten'])(
    'rejects an unsafe alternative in %s',
    (caller) => {
      expect(methodTargets(result(), caller)).toEqual([]);
    },
  );
});

describe('literal destructured keys', () => {
  const result = useFixture('destructured-params', {
    'quoted.ts': `
export class KeyLeaf { ping() {return 'key';} }
export class KeyBox { item = new KeyLeaf(); }
export function quotedKey({'item': local}: KeyBox) { return local.ping(); }
export function computedKey({['item']: local}: {'item': KeyLeaf}) { return local.ping(); }
`,
  });

  it.each(['quotedKey', 'computedKey'])('projects a literal key in %s', (caller) => {
    expect(methodTargets(result(), caller)).toEqual(['Method:quoted.ts:KeyLeaf.ping#0']);
  });
});

describe('destructuring initializer evidence', () => {
  const result = useFixture('destructured-params', {
    'default-values.ts': `
export class ValueLeaf { ping() { return 'value'; } }
export class ValueBox { item = new ValueLeaf(); }
export class OtherValue { stop() { return 'other'; } }
const overwrites = {item: new OtherValue()};
export function undefinedOuter({item}: ValueBox | undefined = undefined) { return item.ping(); }
export function objectIntermediate({box: {item} = {item: new ValueLeaf()}}: {box?: ValueBox}) { return item.ping(); }
export function spreadField({item = new ValueLeaf()} = {...overwrites}) { return item.ping(); }
export function ownAfterSpread({item} = {...overwrites, item: new ValueLeaf()}) { return item.ping(); }
export class ChoiceBox { item: ValueLeaf | OtherValue = new ValueLeaf(); }
export function namedChoice({item = new ValueLeaf()}: ChoiceBox) { return item.ping(); }
// A property written as undefined takes the binding default, like a missing one (tsc types item as ValueLeaf).
export function explicitUndefined({item = new ValueLeaf()} = {item: undefined}) { return item.ping(); }
export function explicitVoid({item = new ValueLeaf()} = {item: void 0}) { return item.ping(); }
export function parenthesisedUndefined({item = new ValueLeaf()} = {item: (undefined)}) { return item.ping(); }
export function nestedUndefined({box: {item = new ValueLeaf()} = {}} = {box: {item: undefined}}) { return item.ping(); }
export function explicitNull({item = new ValueLeaf()} = {item: null}) { return item.ping(); }
`,
    'default-values.js': `
class JsLeaf { ping() { return 'js'; } }
function jsExplicitUndefined({item = new JsLeaf()} = {item: undefined}) { return item.ping(); }
`,
  });

  it.each([
    ['undefinedOuter', 6],
    ['spreadField', 8],
  ] as const)('refuses the unproven initializer in %s', (caller, line) => {
    expect(methodTargets(result(), caller)).toEqual([]);
    expectRefusal(result(), 'default-values.ts', line, 'ping', 'receiver-type-unresolved');
  });
  it('refuses a member unique to one arm of a named property', () => {
    expect(methodTargets(result(), 'namedChoice')).toEqual([]);
    expectRefusal(result(), 'default-values.ts', 11, 'ping', 'receiver-unresolved');
  });
  it.each([
    ['default-values.ts', 'explicitUndefined', 'ValueLeaf'],
    ['default-values.ts', 'explicitVoid', 'ValueLeaf'],
    ['default-values.ts', 'parenthesisedUndefined', 'ValueLeaf'],
    ['default-values.ts', 'nestedUndefined', 'ValueLeaf'],
    ['default-values.js', 'jsExplicitUndefined', 'JsLeaf'],
  ] as const)(
    'takes the binding default of a property written as undefined in %s %s',
    (file, caller, owner) => {
      expect(methodTargets(result(), caller)).toEqual([`Method:${file}:${owner}.ping#0`]);
    },
  );
  it('does not take the binding default of a property written as null', () => {
    expect(methodTargets(result(), 'explicitNull')).toEqual([]);
  });
  it.each(['objectIntermediate', 'ownAfterSpread'])(
    'retains the definite object value in %s',
    (caller) => {
      expect(methodTargets(result(), caller)).toEqual([
        'Method:default-values.ts:ValueLeaf.ping#0',
      ]);
    },
  );
});

describe('narrowed destructured receivers', () => {
  const result = useFixture('destructured-params', {
    'guards.ts': `
export class GuardLeaf { ping() { return 'guard'; } }
export class GuardBox { item: GuardLeaf | null = new GuardLeaf(); }
export class BothBox { item: GuardLeaf | null | undefined; }
export function guardedExit({item}: GuardBox) { if (!item) return; return item.ping(); }
export function guardedAnd({item}: GuardBox) { return item && item.ping(); }
export function strictNull({item}: GuardBox) { if (item !== null) return item.ping(); }
export function looseNull({item}: BothBox) { if (null != item) return item.ping(); }
export function partialGuard({item}: BothBox) { if (item !== null) return item.ping(); }
export function afterWrite({item}: GuardBox) { if (!item) return; item = null; return item.ping(); }
`,
  });

  it.each(['guardedExit', 'guardedAnd', 'strictNull', 'looseNull'])(
    'binds the guarded receiver in %s',
    (caller) => {
      expect(methodTargets(result(), caller)).toEqual(['Method:guards.ts:GuardLeaf.ping#0']);
    },
  );
  it.each([
    ['partialGuard', 9],
    ['afterWrite', 10],
  ] as const)('reports the remaining unsafe receiver in %s', (caller, line) => {
    expect(methodTargets(result(), caller)).toEqual([]);
    expectRefusal(result(), 'guards.ts', line, 'ping', 'receiver-unresolved');
  });
});

describe('nullable receivers that are not destructured parameters', () => {
  const nullableCallers = `
export function guardedLocal(): void { const u: User | null = find(); if (u) u.save(); }
export function guardClause(u: User | null): void { if (!u) return; u.save(); }
export function unguarded(u: User | null): void { u.save(); }
export function viaAnd(u: User | null): void { u && u.save(); }
export function optional(u: User | null): void { u?.save(); }
export function undef(u: User | undefined): void { u.save(); }
`;
  const mixedSource = `
export class User { save(): void {} }
export class Other { save(): void {} }
function find(): User | null { return null; }
${nullableCallers}
export function guardedDestructured({ y }: { y: User | null }): void { if (y) y.save(); }
export function unguardedDestructured({ y }: { y: User | null }): void { y.save(); }
export function mixedParameters(u: User | null, { y }: { y: Other | null }): void { u.save(); y.save(); }
`;
  const plainSource = mixedSource.split('\nexport function guardedDestructured')[0];
  const result = useFixture('destructured-params', {
    'plain.ts': plainSource,
    'mixed.ts': mixedSource,
  });

  it.each(['plain.ts', 'mixed.ts'])(
    'keeps every nullable local and plain parameter of %s resolved, guarded or not',
    (file) => {
      for (const caller of [
        'guardedLocal',
        'guardClause',
        'unguarded',
        'viaAnd',
        'optional',
        'undef',
      ]) {
        const targets = getRelationships(result(), 'CALLS')
          .filter((edge) => edge.source === caller && edge.rel.sourceId.includes(file))
          .map((edge) => edge.rel.targetId);
        expect(targets).toContain(`Method:${file}:User.save#0`);
      }
    },
  );

  it('refuses only the unguarded nullable destructured local', () => {
    const targets = (caller: string): string[] => methodTargets(result(), caller);
    expect(targets('guardedDestructured')).toEqual(['Method:mixed.ts:User.save#0']);
    expect(targets('unguardedDestructured')).toEqual([]);
    const line =
      mixedSource.split('\n').findIndex((text) => text.includes('function unguardedDestructured')) +
      1;
    expectRefusal(result(), 'mixed.ts', line, 'save', 'receiver-unresolved');
    // A plain nullable parameter of the same function is untouched; only the destructured local is refused.
    expect(targets('mixedParameters')).toEqual(['Method:mixed.ts:User.save#0']);
  });
});

// tsc: a `...rest` binder is a local like any other destructured name, so it shadows
// an imported namespace of the same spelling; the call on it is refused, never bound to the import.
describe('rest binders of destructured parameters', () => {
  const result = useFixture('destructured-params', {
    'lib.js': "export function ping() { return 'lib'; }\n",
    'rest.js': `import * as Rest from './lib.js';
export function viaNamespace() { return Rest.ping(); }
export function viaRest({ a, ...Rest }) { return Rest.ping(); }
export function viaNestedRest({ nested: { ...Rest } }) { return Rest.ping(); }
`,
    'rest.ts': `import * as Rest from './lib.js';
export function viaNamespace() { return Rest.ping(); }
export function viaRest({ a, ...Rest }: any) { return Rest.ping(); }
export function viaNestedRest({ nested: { ...Rest } }: any) { return Rest.ping(); }
`,
  });

  const pingTargets = (caller: string, file: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.rel.sourceId.includes(file))
      .map((edge) => edge.rel.targetId);

  it.each(['rest.js', 'rest.ts'])(
    'still binds the namespace where nothing shadows it in %s',
    (file) => {
      expect(pingTargets('viaNamespace', file)).toEqual([`Function:lib.js:ping`]);
    },
  );

  it.each([
    ['rest.js', 'viaRest', 3],
    ['rest.js', 'viaNestedRest', 4],
    ['rest.ts', 'viaRest', 3],
    ['rest.ts', 'viaNestedRest', 4],
  ] as const)('refuses the call on the rest binder in %s %s', (file, caller, line) => {
    expect(pingTargets(caller, file)).toEqual([]);
    expectRefusal(result(), file, line, 'ping', 'receiver-type-unresolved');
  });
});
