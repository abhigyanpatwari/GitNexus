/**
 * Position-aware reads of a scope's type facts (#4483): a later declaration
 * that reuses a parameter's name owns it only inside its takeover span.
 */
import { describe, expect, it } from 'vitest';
import {
  typeBindingAt,
  typeBindingTakeoverAt,
  type Scope,
  type TypeBindingTakeover,
  type TypeRef,
} from 'gitnexus-shared';

const at = (startLine: number, startCol = 0) => ({ startLine, startCol });
const fact = (rawName: string, source: TypeRef['source']): TypeRef => ({
  rawName,
  source,
  declaredAtScope: 'fn',
});
const parameter = fact('Address', 'parameter-annotation');
const user = fact('User', 'constructor-inferred');
/** A declaration anchor; the reads under test never look at it. */
const declaration = { startLine: 1, startCol: 0, endLine: 1, endCol: 1 };
const scopeWith = (
  ...takeovers: Omit<TypeBindingTakeover, 'declaration'>[]
): Pick<Scope, 'typeBindings' | 'typeBindingTakeovers'> => ({
  typeBindings: new Map([['l', parameter]]),
  typeBindingTakeovers: new Map([
    ['l', takeovers.map((takeover) => ({ ...takeover, declaration }))],
  ]),
});

describe('typeBindingAt', () => {
  const bounded = scopeWith({ from: at(5, 10), until: at(8, 1), type: user });

  it('reads the parameter for a lookup without a position', () => {
    expect(typeBindingTakeoverAt(bounded, 'l', undefined)).toBeUndefined();
    expect(typeBindingAt(bounded, 'l', undefined)).toBe(parameter);
  });

  it('reads the parameter before the takeover starts', () => {
    expect(typeBindingAt(bounded, 'l', at(4, 30))).toBe(parameter);
    expect(typeBindingAt(bounded, 'l', at(5, 9))).toBe(parameter);
  });

  it('reads the takeover inside its span, from inclusive, until exclusive', () => {
    expect(typeBindingAt(bounded, 'l', at(5, 10))).toBe(user);
    expect(typeBindingAt(bounded, 'l', at(6))).toBe(user);
    expect(typeBindingAt(bounded, 'l', at(8, 0))).toBe(user);
  });

  it('reads the parameter again from the takeover end on', () => {
    // `until` is a tree-sitter end position: the first column past the block.
    expect(typeBindingAt(bounded, 'l', at(8, 1))).toBe(parameter);
    expect(typeBindingAt(bounded, 'l', at(8, 2))).toBe(parameter);
    expect(typeBindingAt(bounded, 'l', at(9))).toBe(parameter);
  });

  it('owns the rest of the scope when the takeover has no end', () => {
    expect(typeBindingAt(scopeWith({ from: at(5), type: user }), 'l', at(500))).toBe(user);
  });

  it('reads no fact inside a takeover whose type is unknown', () => {
    const unknown = scopeWith({ from: at(5) });
    expect(typeBindingTakeoverAt(unknown, 'l', at(6))).toEqual({ from: at(5), declaration });
    expect(typeBindingAt(unknown, 'l', at(6))).toBeUndefined();
    expect(typeBindingAt(unknown, 'l', at(4))).toBe(parameter);
  });

  it('picks the latest takeover whose span holds the position', () => {
    const outer = fact('Outer', 'annotation');
    const inner = fact('Inner', 'constructor-inferred');
    const nested = scopeWith(
      { from: at(3), type: outer },
      { from: at(5), until: at(7), type: inner },
    );
    expect(typeBindingAt(nested, 'l', at(2))).toBe(parameter);
    expect(typeBindingAt(nested, 'l', at(4))).toBe(outer);
    expect(typeBindingAt(nested, 'l', at(6))).toBe(inner);
    // Past the inner block the enclosing takeover owns the name again.
    expect(typeBindingAt(nested, 'l', at(9))).toBe(outer);
  });

  it('reads other names and scopes without takeovers straight from typeBindings', () => {
    const other = fact('Other', 'parameter-annotation');
    const plain: Pick<Scope, 'typeBindings' | 'typeBindingTakeovers'> = {
      typeBindings: new Map([['m', other]]),
    };
    expect(typeBindingAt(plain, 'm', at(6))).toBe(other);
    expect(typeBindingAt(bounded, 'm', at(6))).toBeUndefined();
  });
});
