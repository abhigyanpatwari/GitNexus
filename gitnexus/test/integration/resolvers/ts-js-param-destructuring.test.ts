import { describe, expect, it } from 'vitest';
import { compareCodeUnits } from '../../../src/lib/utils.js';
import { getRelationships, getResolutionOutcomes, useFixture } from './helpers.js';

import type { PipelineResult } from '../../../src/types/pipeline.js';

function methodTargets(result: PipelineResult, caller: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.rel.targetId.startsWith('Method:'))
    .map((edge) => edge.rel.targetId);
}

function expectRefusal(
  result: PipelineResult,
  filePath: string,
  startLine: number,
  name: string,
  reason: string,
): void {
  expect(getResolutionOutcomes(result)).toContainEqual(
    expect.objectContaining({
      kind: 'suppressed',
      reason,
      filePath,
      name,
      siteKind: 'call',
      range: expect.objectContaining({ startLine }),
    }),
  );
}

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

describe('JS destructured parameter type bindings (#1646)', () => {
  const result = useFixture('js-param-destructuring', {
    'models.js': `
export class Address {
  save() {}
}

export class Other {
  save() {}
}

export class Profile {
  constructor() {
    this.address = new Address();
  }
}

export class User {
  constructor() {
    this.address = new Address();
    this.profile = new Profile();
  }
}
`,
    'app.js': `
import { Address, User } from './models.js';

export function jsFromDefaultParam({ address = new Address() }) {
  address.save();
}

export function jsFromRenamedDefaultParam({ address: addr = new Address() }) {
  addr.save();
}

export function jsFromOuterDefaultParam({ address } = new User()) {
  address.save();
}

export function jsFromNestedDefaultParam({ profile: { address = new Address() } = {} }) {
  address.save();
}

/** @param {User} [opts] */
export function jsFromOptionalJsDocOuterDefault({ address } = new User()) {
  address.save();
}

/**
 * @param {Object} opts
 * @param {Address} [opts.address]
 */
export function jsFromOptionalJsDocDotted({ address = new Address() }) {
  address.save();
}

/**
 * @param {Object} opts
 * @param {Address} opts.café
 */
export function jsFromUnicodeJsDocPath({ café }) {
  café.save();
}

/**
 * @param {Object} opts
 * @param {Address} opts.address
 */
export function jsFromJsDocDottedParam({ address }) {
  address.save();
}

/**
 * @param {Object} opts
 * @param {Object} opts.profile
 * @param {Address} opts.profile.address
 */
export function jsFromJsDocNestedDottedParam({ profile: { address: addr } }) {
  addr.save();
}

/** @param {{ address: Address }} opts */
export function jsFromJsDocInlineParam({ address }) {
  address.save();
}

/** @param {User} opts */
export function jsFromJsDocClassParam({ address }) {
  address.save();
}

/** @param {User} opts */
export function jsFromJsDocNestedClassParam({ profile: { address } }) {
  address.save();
}

/** @param {User} opts */
export const jsFromArrowJsDocParam = ({ address }) => {
  address.save();
};

/** @param {User} address */
export function jsFromDirectFieldNameWorkaround({ address }) {
  address.save();
}

export function jsFromUntypedControl({ address }) {
  address.save();
}

/** @param {Address} second */
export function jsFromOmittedFirstJsDoc({ other }, { address }) {
  other.save();
  address.save();
}
`,
  });

  const callTargets = (caller: string): string[] =>
    getRelationships(result(), 'CALLS')
      .filter((e) => e.source === caller)
      .map((e) => e.rel.targetId);

  it('resolves JS destructured default param: ({ address = new Address() })', () => {
    expect(callTargets('jsFromDefaultParam')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves JS renamed destructured default param: ({ address: addr = new Address() })', () => {
    expect(callTargets('jsFromRenamedDefaultParam')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves JS outer constructor default param: ({ address } = new User())', () => {
    expect(callTargets('jsFromOuterDefaultParam')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves JS nested default param inside object fallback: ({ profile: { address = new Address() } = {} })', () => {
    expect(callTargets('jsFromNestedDefaultParam')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves optional JSDoc parameter and property tags with compatible defaults', () => {
    expect(callTargets('jsFromOptionalJsDocOuterDefault')).toContain(
      'Method:models.js:Address.save#0',
    );
    expect(callTargets('jsFromOptionalJsDocDotted')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves JSDoc destructured param with Unicode field path: @param {Address} opts.café', () => {
    expect(callTargets('jsFromUnicodeJsDocPath')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves JSDoc dotted destructured param: @param {Address} opts.address', () => {
    expect(callTargets('jsFromJsDocDottedParam')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves nested JSDoc dotted destructured param: @param {Address} opts.profile.address', () => {
    expect(callTargets('jsFromJsDocNestedDottedParam')).toContain(
      'Method:models.js:Address.save#0',
    );
  });

  it('resolves JSDoc inline object destructured param: @param {{ address: Address }} opts', () => {
    expect(callTargets('jsFromJsDocInlineParam')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves JSDoc class-typed destructured param: @param {User} opts', () => {
    expect(callTargets('jsFromJsDocClassParam')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves nested JSDoc class-typed destructured param: ({ profile: { address } })', () => {
    expect(callTargets('jsFromJsDocNestedClassParam')).toContain('Method:models.js:Address.save#0');
  });

  it('resolves JSDoc destructured param on arrow function bindings', () => {
    expect(callTargets('jsFromArrowJsDocParam')).toContain('Method:models.js:Address.save#0');
  });

  it('projects a class property when the JSDoc name matches the destructured local', () => {
    expect(callTargets('jsFromDirectFieldNameWorkaround')).toContain(
      'Method:models.js:Address.save#0',
    );
  });

  it('keeps untyped JS destructured parameter unresolved (#1646 negative control)', () => {
    expect(callTargets('jsFromUntypedControl')).toEqual([]);
  });

  it('does not misbind omitted earlier JSDoc parameters onto another destructured slot', () => {
    expect(callTargets('jsFromOmittedFirstJsDoc')).toEqual([]);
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

describe('compact JSDoc parameters', () => {
  const result = useFixture('destructured-params', {
    'comment-end.js': `
export class EndLeaf { ping() { return 'end-leaf'; } }
export class EndDecoy { ping() { return 'decoy'; } }
/** @param {EndLeaf} item*/
export function closingComment(item) { return item.ping(); }
`,
    'compact-forms.js': `
export class CompactLeaf { ping() { return 'compact'; } }
/** @param {CompactLeaf} item*/
export const compactArrow = item => item.ping();
/** @param {CompactLeaf} [item]*/
export function compactOptional(item = new CompactLeaf()) { return item.ping(); }
`,
  });

  it.each([
    ['closingComment', 'comment-end.js:EndLeaf'],
    ['compactArrow', 'compact-forms.js:CompactLeaf'],
    ['compactOptional', 'compact-forms.js:CompactLeaf'],
  ])('binds a name touching the closing delimiter in %s', (caller, owner) => {
    expect(
      getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === caller)
        .map((edge) => edge.rel.targetId),
    ).toContain(`Method:${owner}.ping#0`);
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

describe('JSDoc destructured parameter ownership', () => {
  const result = useFixture('destructured-params', {
    'root-name.js': `
export class ActualPart { ping() { return 'part'; } }
export class EntireParam { item = new ActualPart(); ping() { return 'outer'; } }
/** @param {EntireParam} item */
export function sameName({item}) { return item.ping(); }
`,
    'direct-default.js': `
export class ExplicitPart { ping() { return 'explicit-part'; } }
export class DefaultOuter { item = new ExplicitPart(); ping() { return 'wrong-outer'; } }
/** @param {DefaultOuter} item */
export function directDefault({item = new ExplicitPart()}) { return item.ping(); }
`,
    'omitted.js': `
export class FirstActual { ping() { return 'first'; } }
export class SecondActual { ping() { return 'second'; } }
export class SomeOptions { a = new FirstActual(); b = new SecondActual(); }
/** @param {SomeOptions} secondOptions */
export function partialDocs({a}, {b}) { return [a.ping(),b.ping()]; }
`,
    'js-roots.js': `
export class RootLeaf { ping() {return 'root-leaf';} }
/** @param {RootLeaf} opts.item */
export function dottedAlone({item}) { return item.ping(); }
/** @param {RootLeaf} item */
export function wrongOwner({item}) { return item.ping(); }
/**
 * @param {Object} opts
 * @param {Object} opts.nest
 * @param {RootLeaf} opts.nest.item
 */
export function nestedDoc({nest: {item: local}}) { return local.ping(); }
`,
    'js-negative.js': `
export class JsChoice { only() {return 'choice';} }
export class JsOther { other() {return 'other';} }
/** @param {{item?: JsChoice | JsOther}} opts */
export function jsUnion({item: local = new JsChoice()}) { return local.only(); }
/** @param {{other: number}} opts */
export function jsMissing({item = new JsChoice()}) { return item.only(); }
/** @param {?JsChoiceBox} opts */
export function jsNullable({item}) { return item.only(); }
export class JsChoiceBox { item = new JsChoice(); }
`,
    'optional-js.js': `
export class DocOptional { ping() {return 'optional';} }
/**
 * @param {Object} opts
 * @param {DocOptional} [opts.item]
 */
export function optionalDoc({item = new DocOptional()}) { return item.ping(); }
/** @param {{item?: DocOptional}} opts */
export function missingGuard({item}) { return item.ping(); }
`,
    'explicit.js': `
class Declared {
  /** @type {Declared} */
  item = this;
  ping() { return 'declared'; }
}
class Fallback extends Declared {}
/** @param {Declared} item */
function explicit({item = new Fallback()}) { return item.ping(); }
`,
    'slots.js': `
class FirstItem { ping() { return 'first'; } }
class SecondItem { ping() { return 'second'; } }
class SecondOptions { a = new FirstItem(); }
/** @param {SecondOptions} secondOptions */
function slots({a}, {b} = {b:new SecondItem()}) { return [a.ping(),b.ping()]; }
`,
    'bare-tag.js': `
class Pinger { ping() { return 'pinger'; } }
/** @param {Object} opts */
function bareObject({ address = new Pinger() } = {}) { return address.ping(); }
/** @param {*} opts */
function bareAny({ address = new Pinger() } = {}) { return address.ping(); }
`,
  });

  it.each([
    ['sameName', 'root-name.js:ActualPart'],
    ['directDefault', 'direct-default.js:ExplicitPart'],
    ['partialDocs', 'omitted.js:FirstActual'],
    ['nestedDoc', 'js-roots.js:RootLeaf'],
    ['optionalDoc', 'optional-js.js:DocOptional'],
    ['explicit', 'explicit.js:Declared'],
  ])('projects the documented field in %s', (caller, owner) => {
    expect(methodTargets(result(), caller)).toEqual([`Method:${owner}.ping#0`]);
  });

  it('associates the lone tag with the first pattern and infers the second from its own default', () => {
    const targets = methodTargets(result(), 'slots');
    expect(new Set(targets)).toEqual(
      new Set(['Method:slots.js:FirstItem.ping#0', 'Method:slots.js:SecondItem.ping#0']),
    );
    expectRefusal(result(), 'omitted.js', 6, 'ping', 'receiver-type-unresolved');
  });

  it.each([
    ['bareObject', 4],
    ['bareAny', 6],
  ])(
    'leaves %s unresolved: the tag types the parameter, so its default adds no evidence',
    (caller, line) => {
      // tsc binds the tag's type to the parameter and leaves the element `any`;
      // the binding's own default is not consulted.
      expect(methodTargets(result(), caller)).toEqual([]);
      expectRefusal(result(), 'bare-tag.js', line, 'ping', 'receiver-type-unresolved');
    },
  );

  it.each([
    ['dottedAlone', 'js-roots.js', 4, 'ping', 'receiver-unresolved'],
    ['wrongOwner', 'js-roots.js', 6, 'ping', 'receiver-unresolved'],
    ['jsUnion', 'js-negative.js', 5, 'only', 'receiver-type-unresolved'],
    ['jsMissing', 'js-negative.js', 7, 'only', 'receiver-type-unresolved'],
    ['jsNullable', 'js-negative.js', 9, 'only', 'receiver-type-unresolved'],
    ['missingGuard', 'optional-js.js', 9, 'ping', 'receiver-unresolved'],
  ] as const)('records the refused call in %s', (caller, file, line, method, reason) => {
    expect(methodTargets(result(), caller)).toEqual([]);
    expectRefusal(result(), file, line, method, reason);
  });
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

describe('JSDoc object property tag owners', () => {
  const result = useFixture('destructured-params', {
    'doc-objects.js': `
export class ObjectDocLeaf { ping() { return 'leaf'; } }
/** @param {Object} opts
 * @param {ObjectDocLeaf} opts.item */
export function upperObject({item}) { return item.ping(); }
/** @param {object} opts
 * @param {ObjectDocLeaf} opts.item */
export function lowerObject({item}) { return item.ping(); }
/** @param {{}} opts
 * @param {ObjectDocLeaf} opts.item */
export function emptyRecord({item}) { return item.ping(); }
/** @param {{ }} opts
 * @param {ObjectDocLeaf} opts.item */
export function spacedRecord({item}) { return item.ping(); }
`,
  });

  it.each(['upperObject', 'lowerObject'])('uses the property tag for %s', (caller) => {
    expect(methodTargets(result(), caller)).toEqual(['Method:doc-objects.js:ObjectDocLeaf.ping#0']);
  });

  it.each([
    ['emptyRecord', 11],
    ['spacedRecord', 14],
  ] as const)('records why %s cannot use a property tag', (caller, line) => {
    expect(methodTargets(result(), caller)).toEqual([]);
    expectRefusal(result(), 'doc-objects.js', line, 'ping', 'receiver-type-unresolved');
  });
});

// A destructured formal takes the `@param` tag at its own index in the list of
// ALL the function's param tags, whatever that tag is called (TypeScript's
// `getJSDocParameterTagsWorker`). Every expectation below is the type `tsc
// --checkJs --strict` gives the destructured local of the same program.
describe('JSDoc tag slot of a destructured parameter', () => {
  const result = useFixture('destructured-params', {
    'tag-slots.js': `
class First { ping() { return 'first'; } }
class Second { ping() { return 'second'; } }
/** @param {{item: First}} opts */
function identBeforePattern(x, {item}) { return item.ping(); }
/** @param {string} x */
function patternAfterDocumentedIdent(x, {item}) { return item.ping(); }
/**
 * @param {{item: First}} o
 * @param {{item: Second}} o
 */
function sameNameTwice({item}, {item: again}) { return [item.ping(), again.ping()]; }
/**
 * @param {Object} opts
 * @param {First} opts.item
 * @param {{item: Second}} second
 */
function nestedTagBelongsToParent({item}, {item: again}) { return [item.ping(), again.ping()]; }
/**
 * @param {Object[]} opts
 * @param {Second} opts.item
 * @param {{item: Second}} second
 */
function objectArrayParent(x, {item}) { return item.ping(); }
/** @param {{item: First}} one */
function fewerTagsThanFormals({item}, {item: again}) { return [item.ping(), again.ping()]; }
/**
 * @param {{item: First}} opts
 * @param {Second} opts.item
 * @param {{item: Second}} third
 */
function nestedTagUnderRecord({item}, {item: again}) { return [item.ping(), again.ping()]; }
/**
 * @param x not typed
 * @param {{item: Second}} second
 */
function untypedTagTakesSlot({item}) { return item.ping(); }
/**
 * @param {string}
 * @param {{item: Second}} second
 */
function namelessTagTakesSlot({item}) { return item.ping(); }
/**
 * @param x {string}
 * @param {{item: Second}} second
 */
function nameFirstTagTakesSlot({item}) { return item.ping(); }
/** @arg {{item: First}} opts */
function argSynonym({item}) { return item.ping(); }
/**
 * @param {Object[]} opts
 * @param {Second} opts.item
 */
function objectArrayAtPattern({item}) { return item.ping(); }
/**
 * @param {Object[]} items
 * @param {First} items[].item
 */
function bracketedArrayRoot({item}) { return item.ping(); }
/**
 * @param {Object} opts
 * @param {First} opts.address
 */
function partialTagSiblingDefault({address, other = new Second()}) { return [address.ping(), other.ping()]; }
/** @param {Object} opts */
function bareTagSiblingDefault({other = new Second()}) { return other.ping(); }
function untaggedDefault({other = new Second()}) { return other.ping(); }
/**
 * @param x note
 * @param {First} x
 */
function untypedTagThenTyped(x) { return x.ping(); }
/** @param {First} nested */
function tagTakenByPattern({item}, nested) { return nested.ping(); }
/**
 * @param {First} nested
 * @param {Second} nested
 */
function sameNameAfterPattern({item}, nested) { return nested.ping(); }
/**
 * @param {First} nested
 * @param {Second} nested
 */
function sameNameBeforePattern(nested, {item}) { return nested.ping(); }
/**
 * @param {Object} opts
 * @param {number} other
 * @param {First} opts.item
 */
function childAfterAnotherTag({item}) { return item.ping(); }
/**
 * @param {number} x
 * @param {{item: First}} y
 */
function restPattern(x, ...[item]) { return item.ping(); }
`,
  });

  it.each([
    ['identBeforePattern', []],
    ['patternAfterDocumentedIdent', []],
    ['sameNameTwice', ['First', 'Second']],
    ['nestedTagBelongsToParent', ['First', 'Second']],
    // tsc types an `Object[]` root with a dotted tag as `{ item: Second }[]`, so the pattern of
    // that formal finds no `item` (TS2339). The `Second` here is the separate `second` tag.
    ['objectArrayParent', ['Second']],
    ['fewerTagsThanFormals', ['First']],
    // tsc: the standalone `opts.item` tag types the second formal as `Second`, which has no
    // `item` (TS2339 "Property 'item' does not exist on type 'Second'"), so `again` is `any`.
    ['nestedTagUnderRecord', ['First']],
    ['untypedTagTakesSlot', []],
    ['namelessTagTakesSlot', []],
    ['nameFirstTagTakesSlot', []],
    ['argSynonym', ['First']],
    ['objectArrayAtPattern', []],
    ['bracketedArrayRoot', []],
    // tsc: a documented parameter types the undocumented `other` as `any`
    // (TS2339 "Property 'other' does not exist on type '{ address: First; }'"), not as its default.
    ['partialTagSiblingDefault', ['First']],
    ['bareTagSiblingDefault', []],
    ['untaggedDefault', ['Second']],
    ['untypedTagThenTyped', ['First']],
    ['tagTakenByPattern', []],
    ['sameNameAfterPattern', ['Second']],
    ['sameNameBeforePattern', ['First']],
    ['childAfterAnotherTag', []],
    ['restPattern', []],
  ] as const)('%s binds the locals of the tag at their formal index', (caller, owners) => {
    expect(methodTargets(result(), caller).sort(compareCodeUnits)).toEqual(
      owners.map((owner) => `Method:tag-slots.js:${owner}.ping#0`),
    );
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
