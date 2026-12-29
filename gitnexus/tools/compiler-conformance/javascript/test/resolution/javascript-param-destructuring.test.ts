import { describe, it, expect, getRelationships, useFixture } from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';
import {
  expectRefusal,
  methodTargets,
} from '../../../../../test/helpers/parameter-destructuring.js';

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
