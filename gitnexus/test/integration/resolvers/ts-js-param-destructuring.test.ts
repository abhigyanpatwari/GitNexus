import { describe, expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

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

/** @param {User} [opts={}] */
export function jsFromOptionalJsDocOuterDefault({ address } = {}) {
  address.save();
}

/** @param {Address} [opts.address] */
export function jsFromOptionalJsDocDotted({ address }) {
  address.save();
}

/** @param {Address} opts.café */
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

/** @param {Address} opts.profile.address */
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

/** @param {Address} address */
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

  it('resolves optional JSDoc [opts={}] and [opts.address] bracket syntax on `= {}` defaulted params', () => {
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

  it('preserves existing direct field-name @param workaround without regression', () => {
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
