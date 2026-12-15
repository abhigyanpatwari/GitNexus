/**
 * Position-aware reads of a scope's type facts (#4483): a later declaration
 * that reuses a parameter's name owns it only inside its takeover span.
 */
import { describe, expect, it } from 'vitest';
import {
  declarationSlotsAt,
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

describe('declarationSlotsAt', () => {
  it('uses the smallest enclosing anchor and updates every span of that declaration', () => {
    const outer = { startLine: 3, startCol: 2, endLine: 6, endCol: 20 };
    const inner = { ...outer, startLine: 4, endLine: 4, endCol: 12 };
    const facts: TypeBindingTakeover[] = [
      { declaration: inner, from: at(4, 12), until: at(5) },
      { declaration: outer, from: at(6, 20) },
      { declaration: { ...inner }, from: at(7) },
    ];
    expect(declarationSlotsAt(facts, inner)).toEqual([0, 2]);
    facts[0] = { ...facts[0], type: user };
    expect(declarationSlotsAt(facts, { ...inner, startCol: 6 })).toEqual([0, 2]);
    expect(declarationSlotsAt(facts, { ...inner, endCol: 13 })).toEqual([1]);
    expect(declarationSlotsAt(facts, { ...outer, startCol: 1 })).toBeUndefined();
    expect(declarationSlotsAt([], outer)).toBeUndefined();
  });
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

describe('typeBindingTakeoverAt over many spans', () => {
  /** The owner as the linear scan picks it: the latest span holding the position. */
  const scan = (
    takeovers: readonly TypeBindingTakeover[],
    position: { startLine: number; startCol: number },
  ): TypeBindingTakeover | undefined => {
    const before = (a: typeof position, b: typeof position) =>
      a.startLine < b.startLine || (a.startLine === b.startLine && a.startCol <= b.startCol);
    let owner: TypeBindingTakeover | undefined;
    for (const takeover of takeovers) {
      if (!before(takeover.from, position)) break;
      if (takeover.until === undefined || !before(takeover.until, position)) owner = takeover;
    }
    return owner;
  };

  function randomTakeovers(next: (bound: number) => number) {
    const takeovers: TypeBindingTakeover[] = [];
    let line = 1;
    for (let i = 0; i < 12; i++) {
      line += next(3);
      const from = at(line, next(3));
      const endLine = line + next(6);
      // A same-line end keeps its column at or after the start column.
      const endCol = endLine === line ? from.startCol + next(3) : next(3);
      const until = next(4) === 0 ? undefined : at(endLine, endCol);
      if (until !== undefined) {
        const reversed =
          until.startLine < from.startLine ||
          (until.startLine === from.startLine && until.startCol < from.startCol);
        expect(reversed).toBe(false);
      }
      takeovers.push({
        from,
        ...(until === undefined ? {} : { until }),
        declaration,
        type: user,
      });
    }
    // Lists are built ordered by `from` (a shared line can draw a lower column).
    takeovers.sort(
      (a, b) => a.from.startLine - b.from.startLine || a.from.startCol - b.from.startCol,
    );
    return { takeovers, line };
  }

  it('picks the owner the linear scan picks, for nested, overlapping and shared boundaries', () => {
    // A deterministic generator: spans start in order and end anywhere after.
    let seed = 7;
    const next = (bound: number) => {
      // 32-bit integer math: a float product past 2^53 loses its low bits and the
      // sequence collapses (only 3 of 600 spans drew an end). High bits vary best.
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 16) % bound;
    };
    for (let round = 0; round < 50; round++) {
      const { takeovers, line } = randomTakeovers(next);
      const scope = { typeBindingTakeovers: new Map([['l', takeovers]]) };
      for (let l = 0; l <= line + 7; l++) {
        for (let c = 0; c < 5; c++) {
          expect(typeBindingTakeoverAt(scope, 'l', at(l, c))).toBe(scan(takeovers, at(l, c)));
        }
      }
    }
  });

  it('scans a list not ordered by from to its end', () => {
    const late: TypeBindingTakeover = { from: at(9), declaration, type: user };
    const early: TypeBindingTakeover = { from: at(3), until: at(5), declaration, type: parameter };
    const scope = { typeBindingTakeovers: new Map([['l', [late, early]]]) };
    expect(typeBindingTakeoverAt(scope, 'l', at(4))).toBe(early);
    expect(typeBindingTakeoverAt(scope, 'l', at(10))).toBe(late);
    expect(typeBindingTakeoverAt(scope, 'l', at(6))).toBeUndefined();
  });

  it('gives an unordered overlap to the latest start, not the last entry', () => {
    const late: TypeBindingTakeover = { from: at(9), declaration, type: user };
    const wide: TypeBindingTakeover = { from: at(3), until: at(12), declaration, type: parameter };
    const scope = { typeBindingTakeovers: new Map([['l', [late, wide]]]) };
    expect(typeBindingTakeoverAt(scope, 'l', at(10))).toBe(late);
    expect(typeBindingTakeoverAt(scope, 'l', at(5))).toBe(wide);
  });

  it('reads the live entry after inference replaces it with a typed copy', () => {
    const takeovers: TypeBindingTakeover[] = [
      { from: at(3), declaration },
      { from: at(5), until: at(7), declaration },
    ];
    const scope = {
      typeBindings: new Map([['l', parameter]]),
      typeBindingTakeovers: new Map([['l', takeovers]]),
    };
    expect(typeBindingAt(scope, 'l', at(6))).toBeUndefined();
    takeovers[1] = { ...takeovers[1], type: user };
    expect(typeBindingAt(scope, 'l', at(6))).toBe(user);
    expect(typeBindingAt(scope, 'l', at(4))).toBeUndefined();
  });

  it('does near-linear work for a lookup at each of n successive spans', () => {
    /** Span-position reads for n successive takeovers, one lookup inside each. */
    const reads = (n: number): number => {
      let count = 0;
      const counted = (startLine: number) => ({
        get startLine() {
          count++;
          return startLine;
        },
        startCol: 0,
      });
      const takeovers: TypeBindingTakeover[] = [];
      for (let i = 0; i < n; i++) {
        takeovers.push({
          from: counted(2 * i + 1),
          until: counted(2 * i + 2),
          declaration,
          type: user,
        });
      }
      const scope = { typeBindingTakeovers: new Map([['l', takeovers]]) };
      for (let i = 0; i < n; i++) {
        expect(typeBindingTakeoverAt(scope, 'l', at(2 * i + 1))).toBe(takeovers[i]);
      }
      return count;
    };
    const small = reads(1000);
    const large = reads(2000);
    // Quadratic work reads about 4x as many positions for twice the spans
    // (1,004,998 vs 4,009,998 by the linear scan: n^2 + 5n - 2 reads, one
    // per bound of each earlier span as its `<` short-circuits, plus a few
    // at the current and next span); n log n reads just over 2x.
    expect(large / small).toBeLessThan(2.5);
    expect(large).toBeLessThan(200_000);
  });
});
