/**
 * Unit tests for C++ template argument deduction (B1), partial/explicit
 * specialization selection & partial ordering (B2), and CTAD / deduction
 * guides (B6) — issue #1896.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { ParameterTypeClass, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import { emitCppScopeCaptures } from '../../../../src/core/ingestion/languages/cpp/captures.js';
import { applyCppCaptureSideChannel } from '../../../../src/core/ingestion/languages/cpp/capture-side-channel.js';
import type { CppConstraintPayload } from '../../../../src/core/ingestion/languages/cpp/constraint-extractor.js';
import { cppConstraintCompatibility } from '../../../../src/core/ingestion/languages/cpp/constraint-filter.js';
import {
  classifyCppParameterType,
  normalizeCppTemplateArgType,
} from '../../../../src/core/ingestion/languages/cpp/arity-metadata.js';
import { normalizeCppTypeName } from '../../../../src/core/ingestion/languages/cpp/interpret.js';
import {
  canonicalCppTypeTerm,
  isCppPatternMoreSpecialized,
  matchCppTemplateSpecializations,
  parseCppTypeTerm,
  unifyCppTypePattern,
  type CppTypeTerm,
} from '../../../../src/core/ingestion/languages/cpp/template-specialization.js';
import {
  clearCppCtadState,
  collectCppCtadSideChannel,
} from '../../../../src/core/ingestion/languages/cpp/ctad.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { finalizeScopeModel } from '../../../../src/core/ingestion/finalize-orchestrator.js';
import { cppScopeResolver } from '../../../../src/core/ingestion/languages/cpp/scope-resolver.js';
import {
  resolveQualifiedClassSpelling,
  resolveQualifiedInheritanceBase,
} from '../../../../src/core/ingestion/scope-resolution/scope/walkers.js';

afterEach(() => {
  clearCppCtadState();
});

function extractConstraintPayloads(src: string): CppConstraintPayload[] {
  const out: CppConstraintPayload[] = [];
  for (const m of emitCppScopeCaptures(src, 'unit.cpp')) {
    const cap = m['@declaration.template-constraints'];
    if (cap !== undefined) out.push(JSON.parse(cap.text) as CppConstraintPayload);
  }
  return out;
}

describe('B1 — one-level template argument deduction (#1896)', () => {
  it('extracts template-arg unwrap for std::vector<T> and const std::vector<T>&', () => {
    const payloads = extractConstraintPayloads(`
      #include <type_traits>
      #include <vector>
      template<class T, std::enable_if_t<std::is_integral_v<T>, int> = 0>
      void byVal(std::vector<T> v);

      template<class T> requires std::is_floating_point_v<T>
      void byConstRef(const std::vector<T>& v);
    `);
    expect(payloads).toHaveLength(2);
    expect(payloads[0].paramArgIndex).toEqual({ T: 0 });
    expect(payloads[0].paramUnwraps).toEqual({
      T: { kind: 'template-arg', containerBase: 'std::vector', argIndex: 0, pointerDepth: 0 },
    });
    expect(payloads[1].paramArgIndex).toEqual({ T: 0 });
    expect(payloads[1].paramUnwraps).toEqual({
      T: { kind: 'template-arg', containerBase: 'std::vector', argIndex: 0, pointerDepth: 0 },
    });
  });

  it('evaluates peeled container element type accurately including pointer-element rejection', () => {
    const [integralPayload] = extractConstraintPayloads(`
      #include <type_traits>
      #include <vector>
      template<class T, std::enable_if_t<std::is_integral_v<T>, int> = 0>
      void g(std::vector<T> v);
    `);
    const def: SymbolDefinition = {
      nodeId: 'fn:g',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: integralPayload,
    };

    const vecInt = classifyCppParameterType('std::vector<int>', 'v', 'std::vector<int> v');
    const vecDouble = classifyCppParameterType('std::vector<double>', 'v', 'std::vector<double> v');
    const vecIntPtr = classifyCppParameterType('std::vector<int*>', 'v', 'std::vector<int*> v');
    const listInt = classifyCppParameterType('std::list<int>', 'v', 'std::list<int> v');

    expect(vecInt.templateArguments).toEqual(['int']);
    expect(vecIntPtr.templateArguments).toEqual(['int*']);

    expect(
      cppConstraintCompatibility({ arity: 1 }, def, {
        argumentTypes: ['vector<int>'],
        argumentTypeClasses: [vecInt],
      }),
    ).toBe('compatible');

    expect(
      cppConstraintCompatibility({ arity: 1 }, def, {
        argumentTypes: ['vector<double>'],
        argumentTypeClasses: [vecDouble],
      }),
    ).toBe('incompatible');

    // `int*` is a pointer, NOT an integral type (`is_integral_v<int*> == false`).
    expect(
      cppConstraintCompatibility({ arity: 1 }, def, {
        argumentTypes: ['vector<int*>'],
        argumentTypeClasses: [vecIntPtr],
      }),
    ).toBe('incompatible');

    // Mismatched container (`std::list<int>` vs `std::vector<T>`) stays unknown.
    expect(
      cppConstraintCompatibility({ arity: 1 }, def, {
        argumentTypes: ['list<int>'],
        argumentTypeClasses: [listInt],
      }),
    ).toBe('unknown');
  });

  it('deduces distinct single-occurrence parameters in std::pair<T, U>', () => {
    const [payload] = extractConstraintPayloads(`
      #include <type_traits>
      #include <utility>
      template<class T, class U>
        requires (std::is_integral_v<T> && std::is_floating_point_v<U>)
      void takePair(std::pair<T, U> p);
    `);
    expect(payload.paramArgIndex).toEqual({ T: 0, U: 0 });
    expect(payload.paramUnwraps).toEqual({
      T: { kind: 'template-arg', containerBase: 'std::pair', argIndex: 0, pointerDepth: 0 },
      U: { kind: 'template-arg', containerBase: 'std::pair', argIndex: 1, pointerDepth: 0 },
    });

    const def: SymbolDefinition = {
      nodeId: 'fn:takePair',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    const pairIntDouble = classifyCppParameterType('std::pair<int, double>');
    const pairDoubleInt = classifyCppParameterType('std::pair<double, int>');

    expect(
      cppConstraintCompatibility({ arity: 1 }, def, {
        argumentTypes: ['pair<int, double>'],
        argumentTypeClasses: [pairIntDouble],
      }),
    ).toBe('compatible');
    expect(
      cppConstraintCompatibility({ arity: 1 }, def, {
        argumentTypes: ['pair<double, int>'],
        argumentTypeClasses: [pairDoubleInt],
      }),
    ).toBe('incompatible');
  });

  it('leaves call positions after a pack unknown and keeps fixed positions before it', () => {
    const [payload] = extractConstraintPayloads(`
      template<class T, class... Args, class U> requires std::is_integral_v<U>
      void mixed(T first, Args... args, U last);
    `);
    expect(payload.paramArgIndex).toEqual({ T: 0 });
    const def: SymbolDefinition = {
      nodeId: 'fn:mixed',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    expect(
      cppConstraintCompatibility({ arity: 3 }, def, {
        argumentTypes: ['int', 'double', 'int'],
      }),
    ).toBe('unknown');
  });

  it('never deduces a parameter from the final name of a qualified type', () => {
    const [fixed, both, global] = extractConstraintPayloads(`
      template<class Size> requires std::is_integral_v<Size>
      void fixed(custom::Size value);
      template<class Size> requires std::is_integral_v<Size>
      void both(custom::Size value, Size other);
      template<class Size> requires std::is_integral_v<Size>
      void global(::Size value);
    `);
    expect(fixed.paramArgIndex).toEqual({});
    expect(both.paramArgIndex).toEqual({ Size: 1 });
    expect(global.paramArgIndex).toEqual({});
  });

  it('preserves deduction keys that overlap object properties through capture JSON', () => {
    const [payload] = extractConstraintPayloads(`
      #include <type_traits>
      template<class __proto__, class constructor>
        requires (std::is_integral_v<__proto__> && std::is_floating_point_v<constructor>)
      void match(__proto__* a, constructor b);
    `);
    expect(Object.entries(payload.paramArgIndex)).toEqual([
      ['__proto__', 0],
      ['constructor', 1],
    ]);
    expect(Object.entries(payload.paramUnwraps ?? {})).toEqual([
      ['__proto__', { kind: 'pointer', depth: 1 }],
    ]);
    const def: SymbolDefinition = {
      nodeId: 'fn:match',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    for (const argumentTypes of [
      ['int*', 'double'],
      ['int*', 'int'],
      ['double*', 'double'],
    ]) {
      expect(
        cppConstraintCompatibility({ arity: 2 }, def, {
          argumentTypes,
          argumentTypeClasses: argumentTypes.map((type) => classifyCppParameterType(type)),
        }),
      ).toBe(
        argumentTypes[0] === 'int*' && argumentTypes[1] === 'double'
          ? 'compatible'
          : 'incompatible',
      );
    }
  });

  it('counts every pointer level before evaluating a constraint', () => {
    const [payload] = extractConstraintPayloads(`
      #include <type_traits>
      template<class T> requires std::is_integral_v<T>
      void deep(T********* p);
    `);
    expect(payload.paramUnwraps?.T).toEqual({ kind: 'pointer', depth: 9 });
    const def: SymbolDefinition = {
      nodeId: 'fn:deep',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    for (const base of ['int', 'double']) {
      const arg = base + '*'.repeat(9);
      expect(
        cppConstraintCompatibility({ arity: 1 }, def, {
          argumentTypes: [arg],
          argumentTypeClasses: [classifyCppParameterType(arg)],
        }),
      ).toBe(base === 'int' ? 'compatible' : 'incompatible');
    }
  });

  it('uses the complete deduced argument types for is_same_v', () => {
    const [payload] = extractConstraintPayloads(`
      #include <type_traits>
      #include <utility>
      template<class T, class U> requires std::is_same_v<T, U>
      void same(std::pair<T, U> p);
    `);
    const def: SymbolDefinition = {
      nodeId: 'fn:same',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    const verdict = (args: string) => {
      const pair = `std::pair<${args}>`;
      return cppConstraintCompatibility({ arity: 1 }, def, {
        argumentTypes: [pair],
        argumentTypeClasses: [classifyCppParameterType(pair)],
      });
    };
    expect(verdict('const int, int')).toBe('incompatible');
    expect(verdict('int* const, const int*')).toBe('incompatible');
    expect(verdict('int, unsigned int')).toBe('incompatible');
    expect(verdict('int const*, const int*')).toBe('compatible');
    expect(verdict('int, signed int')).toBe('compatible');
    expect(verdict('Alias, int')).toBe('unknown');
    expect(verdict('Alias, model::Another')).toBe('unknown');
    expect(verdict('Alias*, const int*')).toBe('unknown');
    expect(verdict('Alias, Alias')).toBe('compatible');
    expect(verdict('std::vector<int const*>, std::vector<const int*>')).toBe('compatible');
    expect(verdict('Wrap<Pair<int const*, long>>, Wrap<Pair<const int*, long>>')).toBe(
      'compatible',
    );
    expect(verdict('Wrap<int* const>, Wrap<const int*>')).toBe('unknown');
    expect(verdict('enum:Mode, ModeAlias')).toBe('unknown');
    expect(verdict('enum:Mode, enum:Mode')).toBe('compatible');
    expect(verdict('enum:Mode, enum:Orientation')).toBe('unknown');
  });

  it.each([
    ['T& p, U& q', 'double', 'float', 'incompatible'],
    ['T& p, U& q', 'const int', 'volatile int', 'incompatible'],
    ['T& p, U& q', 'long', 'short', 'incompatible'],
    ['T& p, U& q', 'int*', 'int* const', 'incompatible'],
    ['T& p, U& q', 'const int*', 'const int* volatile', 'incompatible'],
    ['const T& p, U& q', 'int* const', 'int*', 'compatible'],
    ['T& p, U& q', 'Alias', 'int', 'unknown'],
    ['const T& p, U& q', 'const int', 'int', 'compatible'],
    ['volatile T& p, U& q', 'const volatile int', 'const int', 'compatible'],
    ['const T& p, U& q', 'const int*', 'int*', 'incompatible'],
    // T*& matches the pointer in the pattern, while T& binds the whole argument.
    ['T*& p, U q', 'int*', 'int', 'compatible'],
    ['T& p, U q', 'int*', 'int', 'incompatible'],
    ['T*& p, U q', 'int**', 'int*', 'compatible'],
    ['T*& p, U& q', 'const int*', 'const int', 'compatible'],
    ['T* p, U q', 'const int*', 'int', 'incompatible'],
    ['T* p, U q', 'int*', 'const int', 'compatible'],
    ['T* p, U q', 'unsigned int*', 'int', 'incompatible'],
    ['const T* p, U q', 'const int*', 'int', 'compatible'],
    ['const T* p, U q', 'const volatile int*', 'int', 'incompatible'],
    ['T* p, U* q', 'int const*', 'const int*', 'compatible'],
    ['T* p, U* q', 'int*', 'const int*', 'incompatible'],
    ['T* p, U* q', 'int* const*', 'const int**', 'incompatible'],
    ['T* p, U* q', 'int* const*', 'int* const*', 'compatible'],
    ['T* p, U* q', 'Alias*', 'int*', 'unknown'],
    ['T& p, U& q', 'int', 'long', 'incompatible'],
    ['T& p, U& q', 'const int', 'int', 'incompatible'],
    ['T& p, U& q', 'int const*', 'const int*', 'compatible'],
    ['T& p, U& q', 'int* const&', 'const int*', 'incompatible'],
    ['T& p, U& q', 'int* const&', 'int*', 'incompatible'],
    ['const T& p, U& q', 'const volatile int', 'int', 'incompatible'],
    ['const T& p, U& q', 'int* const&', 'int*', 'compatible'],
    ['T& p, U& q', 'Wrapper<int>', 'Wrapper<long>', 'unknown'],
  ])('deduces is_same_v for (%s) with %s and %s', (params, left, right, expected) => {
    const [payload] = extractConstraintPayloads(`
      #include <type_traits>
      template<class T, class U> requires std::is_same_v<T, U>
      void same(${params});
    `);
    const def: SymbolDefinition = {
      nodeId: 'fn:same',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    const argumentTypes = [left, right];
    expect(
      cppConstraintCompatibility({ arity: 2 }, def, {
        argumentTypes,
        argumentTypeClasses: argumentTypes.map((type) => classifyCppParameterType(type)),
      }),
    ).toBe(expected);
  });

  it('uses known type shapes even when the argument tokens are unavailable', () => {
    const [payload] = extractConstraintPayloads(`
      template<class T, class U> requires std::is_same_v<T, U>
      void same(T a, U b);
    `);
    const def: SymbolDefinition = {
      nodeId: 'fn:same',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    const verdict = (second: string) =>
      cppConstraintCompatibility({ arity: 2 }, def, {
        argumentTypes: ['', ''],
        argumentTypeClasses: [classifyCppParameterType('int'), classifyCppParameterType(second)],
      });
    expect(verdict('int')).toBe('compatible');
    expect(verdict('long')).toBe('incompatible');
    expect(verdict('unknown')).toBe('unknown');
  });

  it('marks multi-occurrence, nested-container, non-deduced, and forwarding-ref shapes unknown', () => {
    const payloads = extractConstraintPayloads(`
      #include <type_traits>
      #include <utility>
      #include <vector>
      template<class T> requires std::is_integral_v<T>
      void twoArgs(T a, T b);

      template<class T> requires std::is_integral_v<T>
      void samePair(std::pair<T, T> p);

      template<class T> requires std::is_integral_v<T>
      void twoLevel(std::vector<std::vector<T>> nested);

      template<class T> requires std::is_integral_v<T>
      void nonDeduced(typename T::value_type x);

      template<class T> requires std::is_reference_v<T>
      void forwardingRef(T&& x);
    `);
    expect(payloads).toHaveLength(5);
    for (const p of payloads) {
      expect(p.paramArgIndex).toEqual({});
      expect(p.paramUnwraps).toBeUndefined();
    }
  });

  it('does not deduce through a different template with the same tail', () => {
    const [payload] = extractConstraintPayloads(`
      template<class T> requires std::is_integral_v<T>
      void consume(std::vector<T> v);
    `);
    const def: SymbolDefinition = {
      nodeId: 'fn:consume',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    for (const spelling of ['other::vector<int>', 'vector<double>']) {
      expect(
        cppConstraintCompatibility({ arity: 1 }, def, {
          argumentTypes: [spelling],
          argumentTypeClasses: [classifyCppParameterType(spelling)],
        }),
      ).toBe('unknown');
    }
  });

  it('tests the deduced pointee when the argument token still includes the star', () => {
    const [payload] = extractConstraintPayloads(`
      template<class T> requires std::is_integral_v<T>
      void consume(T* p);
    `);
    const def: SymbolDefinition = {
      nodeId: 'fn:consume',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    for (const spelling of ['int*', 'int**', 'double*']) {
      expect(
        cppConstraintCompatibility({ arity: 1 }, def, {
          argumentTypes: [spelling],
          argumentTypeClasses: [classifyCppParameterType(spelling)],
        }),
      ).toBe(spelling === 'int*' ? 'compatible' : 'incompatible');
    }
  });

  it('peels pointer depth for T* parameters while keeping double pointers distinct', () => {
    const [payload] = extractConstraintPayloads(`
      #include <type_traits>
      template<class T> requires std::is_pointer_v<T>
      void derefOnce(T* p);
    `);
    const def: SymbolDefinition = {
      nodeId: 'fn:derefOnce',
      filePath: 'unit.cpp',
      type: 'Function',
      templateConstraints: payload,
    };
    const singlePtr: ParameterTypeClass = {
      base: 'int',
      cv: 'none',
      indirection: 'pointer',
      pointerDepth: 1,
    };
    const doublePtr: ParameterTypeClass = {
      base: 'int',
      cv: 'none',
      indirection: 'pointer',
      pointerDepth: 2,
    };

    // `int*` passed to `T*` -> `T = int` (not a pointer).
    expect(
      cppConstraintCompatibility({ arity: 1 }, def, {
        argumentTypes: ['int'],
        argumentTypeClasses: [singlePtr],
      }),
    ).toBe('incompatible');
    // `int**` passed to `T*` -> `T = int*` (is a pointer).
    expect(
      cppConstraintCompatibility({ arity: 1 }, def, {
        argumentTypes: ['int'],
        argumentTypeClasses: [doublePtr],
      }),
    ).toBe('compatible');
  });
});

describe('B2 — template type unifier & partial specialization ordering (#1896)', () => {
  it.each([
    ['0x100000000U', '4294967296u'],
    ['0xffffffffffffffff', '18446744073709551615u'],
    ['-4294967296ul', '18446744069414584320u'],
    ['-0xffffffffffffffffu', '-18446744073709551615u'],
  ])('round trips a deduced wide argument %s through a type spelling', (source, expected) => {
    const term = parseCppTypeTerm('Box<' + source + '>');
    if (!term) throw new Error('Expected a template-id');
    const spelling = canonicalCppTypeTerm(term);
    expect(spelling).toBe('Box<' + expected + '>');
    expect(parseCppTypeTerm(spelling)).toEqual(term);
  });

  it('keeps sizeof of a fundamental type symbolic in both source and specialization patterns', () => {
    const term = parseCppTypeTerm('Tag<sizeof(int)>', 'source');
    expect(term).not.toBeNull();
    expect(parseCppTypeTerm('Tag<sizeof(int)>')).toEqual(term);
    expect(parseCppTypeTerm('Tag<sizeof(signed)>', new Set(['T']))).toEqual(term);
    expect(parseCppTypeTerm('Tag<sizeof(T)>', new Set(['T']))).toBeNull();
    expect(parseCppTypeTerm('Tag<sizeof(unsignedint)>')).toBeNull();
    expect(parseCppTypeTerm('Tag<4>')).not.toEqual(term);
  });

  it('canonicalizes east-const and west-const pointees identically while keeping top-level pointer const distinct', () => {
    const west = parseCppTypeTerm('const int*');
    const east = parseCppTypeTerm('int const*');
    const topConstPtr = parseCppTypeTerm('int* const');

    expect(west).not.toBeNull();
    expect(east).not.toBeNull();
    expect(topConstPtr).not.toBeNull();
    expect(west && canonicalCppTypeTerm(west)).toBe('const int*');
    expect(east && canonicalCppTypeTerm(east)).toBe('const int*');
    expect(topConstPtr && canonicalCppTypeTerm(topConstPtr)).toBe('int* const');
    expect(classifyCppParameterType('std::pair<int* const, int const*>').templateArguments).toEqual(
      ['int* const', 'const int*'],
    );
  });

  it('keeps deep pointer-only arguments opaque before recursive normalization', () => {
    const pointers = 'int const' + '*'.repeat(12_000);
    expect(normalizeCppTemplateArgType(pointers)).toBe(pointers);
    expect(normalizeCppTemplateArgType('int const**')).toBe('const int**');
  });

  it('preserves inner cv and array tokens inside normalizeCppTypeName', () => {
    expect(normalizeCppTypeName('const S<const int*>&')).toBe('S<const int*>');
    expect(normalizeCppTypeName('Foo<(1 < 2)>*')).toBe('Foo<(1 < 2)>');
    expect(normalizeCppTypeName('Foo<(2 > 1), const int*>&')).toBe('Foo<(2 > 1), const int*>');
    expect(normalizeCppTypeName("Foo<'<'>*")).toBe("Foo<'<'>");
    expect(normalizeCppTypeName('Arr<int[4]>[2]')).toBe('Arr<int[4]>');
    expect(normalizeCppTypeName('const Outer<const int*>::Inner*')).toBe(
      'Outer<const int*>::Inner',
    );
  });

  it('deduces the outer bound first and preserves the inner array type', () => {
    const bindings = new Map<string, CppTypeTerm>();
    const matrix = parseCppTypeTerm('int[3][4]');
    expect(matrix && canonicalCppTypeTerm(matrix)).toBe('int[3][4]');
    expect(unifyCppTypePattern('T[N]', 'int[3][4]', new Set(['T', 'N']), bindings)).toBe(true);
    const element = bindings.get('T');
    const bound = bindings.get('N');
    expect(element && canonicalCppTypeTerm(element)).toBe('int[4]');
    expect(bound && canonicalCppTypeTerm(bound)).toBe('3');
  });

  it('unifies pointer, array-bound, nested container, and repeated-param patterns', () => {
    const b1 = new Map<string, CppTypeTerm>();
    expect(unifyCppTypePattern('T*', 'const int*', new Set(['T']), b1)).toBe(true);
    const b1T = b1.get('T');
    expect(b1T && canonicalCppTypeTerm(b1T)).toBe('const int');

    const b2 = new Map<string, CppTypeTerm>();
    expect(unifyCppTypePattern('const T*', 'int*', new Set(['T']), b2)).toBe(false);

    const b3 = new Map<string, CppTypeTerm>();
    expect(unifyCppTypePattern('T[N]', 'double[8]', new Set(['T', 'N']), b3)).toBe(true);
    const b3T = b3.get('T');
    const b3N = b3.get('N');
    expect(b3T && canonicalCppTypeTerm(b3T)).toBe('double');
    expect(b3N && canonicalCppTypeTerm(b3N)).toBe('8');

    const b4 = new Map<string, CppTypeTerm>();
    expect(unifyCppTypePattern('Pair<T, T>', 'Pair<int, int>', new Set(['T']), b4)).toBe(true);
    expect(unifyCppTypePattern('Pair<T, T>', 'Pair<int, double>', new Set(['T']), new Map())).toBe(
      false,
    );
  });

  it('orders const T* ahead of T* and Pair<T, T> ahead of Pair<T, U>, while leaving Pair<T, int> vs Pair<int, U> incomparable', () => {
    expect(isCppPatternMoreSpecialized(['const T*'], new Set(['T']), ['U*'], new Set(['U']))).toBe(
      true,
    );
    expect(isCppPatternMoreSpecialized(['U*'], new Set(['U']), ['const T*'], new Set(['T']))).toBe(
      false,
    );

    expect(
      isCppPatternMoreSpecialized(['T', 'T'], new Set(['T']), ['A', 'B'], new Set(['A', 'B'])),
    ).toBe(true);

    expect(
      isCppPatternMoreSpecialized(['T', 'int'], new Set(['T']), ['int', 'U'], new Set(['U'])),
    ).toBe(false);
    expect(
      isCppPatternMoreSpecialized(['int', 'U'], new Set(['U']), ['T', 'int'], new Set(['T'])),
    ).toBe(false);
  });

  it('keeps root-qualified specializations and bases out of same-tail nested namespaces', () => {
    const src = `
      namespace X { namespace N {
        template<class T> struct Foo;
        template<class U> struct Foo<U*> {};
        struct OnlyNested {};
        struct Base {};
      } }
      namespace Y { namespace N {
        template<class T> struct Foo;
        template<class U> struct Foo<U&> {};
      } }
      namespace N { struct Base {}; }
      namespace X { void lookup() {} }
    `;
    const parsed = extractParsedFile(cppScopeResolver.languageProvider, src, 'qualified.cpp');
    if (!parsed) throw new Error('expected parsed file');
    cppScopeResolver.populateOwners(parsed);
    const indexes = finalizeScopeModel([parsed]);
    const spelling = (name: string) =>
      resolveQualifiedClassSpelling(parsed.moduleScope, name, indexes, {
        matchTemplateSpecializations: cppScopeResolver.matchTemplateSpecializations,
      });
    const base = (name: string) =>
      resolveQualifiedInheritanceBase(parsed.moduleScope, name, indexes);
    expect(spelling('::N::Foo<int*>')).toBeUndefined();
    expect(spelling('::X::N::Foo<int*>')?.namespacePrefix).toBe('X.N');
    expect(spelling('::Y::N::Foo<int&>')?.namespacePrefix).toBe('Y.N');
    expect(base('::N::OnlyNested')).toBeUndefined();
    expect(base('::N::Base')?.namespacePrefix).toBe('N');
    const insideX = parsed.scopes.find((scope) => scope.kind === 'Function');
    if (!insideX) throw new Error('expected lookup scope');
    expect(
      resolveQualifiedInheritanceBase(insideX.id, 'N::OnlyNested', indexes)?.namespacePrefix,
    ).toBe('X.N');
  });

  it('selects explicit > most-specialized partial > ambiguous sentinel, and declines dependent use-site args', () => {
    const parsed = extractParsedFile(
      cppScopeResolver.languageProvider,
      `
      template<class Outer>
      void host() {}
      `,
      'spec.cpp',
    );
    if (parsed === null) throw new Error('expected parsed file');
    cppScopeResolver.populateOwners(parsed);
    const indexes = finalizeScopeModel([parsed]);
    const moduleScopeId = parsed.moduleScope;
    const fnScope = parsed.scopes.find((s) => s.kind === 'Function');
    if (fnScope === undefined) throw new Error('expected function scope');

    const mkSpec = (
      nodeId: string,
      templateArguments?: string[],
      typeParamNames?: string[],
    ): SymbolDefinition => ({
      nodeId,
      filePath: 'spec.cpp',
      type: 'Struct',
      qualifiedName: 'S',
      ...(templateArguments !== undefined ? { templateArguments } : {}),
      ...(typeParamNames !== undefined
        ? { typeParameters: typeParamNames.map((name) => ({ name })) }
        : {}),
    });

    const primary = mkSpec('S:primary', undefined, ['T']);
    const ptrSpec = mkSpec('S:ptr', ['T*'], ['T']);
    const constPtrSpec = mkSpec('S:const-ptr', ['const T*'], ['T']);
    const voidPtrExplicit = mkSpec('S:void-ptr', ['void*']);

    const cands = [primary, ptrSpec, constPtrSpec, voidPtrExplicit];

    const standard = mkSpec('S:std', ['std::vector<int>']);
    const custom = mkSpec('S:custom', ['vector<int>']);
    const context = { scopeId: moduleScopeId, scopes: indexes };
    const global = mkSpec('S:global', ['::X']);
    const local = mkSpec('S:local', ['X']);
    const candidates = [global, local];
    expect(matchCppTemplateSpecializations(candidates, ['::X'], context)).toEqual([global]);
    expect(matchCppTemplateSpecializations(candidates, ['X'], context)).toEqual([local]);
    expect(unifyCppTypePattern('::X', 'int', new Set(['X']), new Map())).toBe(false);
    const nested = parseCppTypeTerm('::Box<::X, ::ns::Y>');
    expect(nested && canonicalCppTypeTerm(nested)).toBe('::Box<::X, ::ns::Y>');
    expect(matchCppTemplateSpecializations([standard, custom], ['vector<int>'], context)).toEqual([
      custom,
    ]);
    expect(
      matchCppTemplateSpecializations([standard, custom], ['std::vector<int>'], context),
    ).toEqual([standard]);
    expect(
      matchCppTemplateSpecializations(
        [mkSpec('S:partial', ['std::vector<T>'], ['T'])],
        ['vector<int>'],
        context,
      ),
    ).toEqual([]);

    expect(
      matchCppTemplateSpecializations(cands, ['int*'], { scopeId: moduleScopeId, scopes: indexes }),
    ).toEqual([ptrSpec]);

    expect(
      matchCppTemplateSpecializations(cands, ['const int*'], {
        scopeId: moduleScopeId,
        scopes: indexes,
      }),
    ).toEqual([constPtrSpec]);

    expect(
      matchCppTemplateSpecializations(cands, ['void*'], {
        scopeId: moduleScopeId,
        scopes: indexes,
      }),
    ).toEqual([voidPtrExplicit]);

    // Dependent `Outer*` inside `template<class Outer> void host()` declines specialization selection.
    expect(
      matchCppTemplateSpecializations(cands, ['Outer*'], {
        scopeId: fnScope.id as ScopeId,
        scopes: indexes,
      }),
    ).toEqual([]);

    // Ambiguous partial specializations return `'ambiguous'`.
    const left = mkSpec('Dual:left', ['T', 'int'], ['T']);
    const right = mkSpec('Dual:right', ['int', 'U'], ['U']);
    expect(
      matchCppTemplateSpecializations([left, right], ['int', 'int'], {
        scopeId: moduleScopeId,
        scopes: indexes,
      }),
    ).toBe('ambiguous');
  });
});

describe('B6 — CTAD side-channel & workspace synthesis (#1896)', () => {
  function deductionAtCallsAndBindings(src: string, file: string) {
    const calls = emitCppScopeCaptures(src, file)
      .filter((match) => match['@reference.name']?.text === 'accept')
      .map(
        (match) =>
          JSON.parse(match['@reference.parameter-type-classes']?.text ?? '[]')[0]
            ?.templateArguments,
      );
    const parsed = extractParsedFile(cppScopeResolver.languageProvider, src, file);
    if (!parsed) throw new Error('expected parsed file');
    cppScopeResolver.populateOwners(parsed);
    const indexes = finalizeScopeModel([parsed]);
    cppScopeResolver.populateNamespaceSiblings?.([parsed], indexes, {
      fileContents: new Map([[file, src]]),
    });
    const binding = (name: string) =>
      parsed.scopes.find((s) => s.typeBindings.has(name))?.typeBindings.get(name)?.rawName;
    return { calls, binding };
  }

  it('selects shapes and guides together in the nearest enclosing namespace', () => {
    const src = `
      template<class T> void accept(T&);
      template<class T = long> struct Box { Box(int); };
      Box(int) -> Box<long>;
      namespace a {
        template<class T> struct Box { Box(T); };
        void test() {
          Box local{1};
          accept(local);
        }
        namespace b {
          void test() {
            Box parent{1};
            ::Box global{1};
            accept(parent);
            accept(global);
          }
        }
      }
      namespace a::b {
        void other() {
          Box compound{1};
          accept(compound);
        }
      }
      namespace k { template<class T = short> struct Y { Y(int); }; }
      namespace a {
        namespace k { template<class T> struct Y { Y(T); }; }
        namespace b {
          void relative() {
            k::Y child{2};
            ::k::Y root{2};
            accept(child);
            accept(root);
          }
        }
      }
    `;
    const { calls, binding } = deductionAtCallsAndBindings(src, 'namespaces.cpp');
    expect(calls).toEqual([['int'], ['int'], ['long'], ['int'], ['int'], ['short']]);
    expect(binding('local')).toBe('Box<int>');
    expect(binding('parent')).toBe('Box<int>');
    expect(binding('global')).toBe('Box<long>');
    expect(binding('compound')).toBe('Box<int>');
    expect(binding('child')).toBe('k::Y<int>');
    expect(binding('root')).toBe('k::Y<short>');
  });

  it.each(['void', ''])('checks guide arity before matching a copy against Box(%s)', (params) => {
    const src = `
      template<class T> void accept(T&);
      namespace boxes {
        template<class T> struct Box { Box(); };
        Box(${params}) -> Box<long>;
      }
      void check() {
        boxes::Box<int> seed;
        boxes::Box copied{seed};
        boxes::Box empty{};
        accept(copied);
        accept(empty);
      }
    `;
    const { calls, binding } = deductionAtCallsAndBindings(src, 'empty-guide.cpp');
    expect(calls).toEqual([['int'], ['long']]);
    expect(binding('copied')).toBe('boxes::Box<int>');
    expect(binding('empty')).toBe('boxes::Box<long>');
  });

  it('orders deduction guides by conversions before template tie-breaks', () => {
    const src = `
      template<class T> void accept(T&);
      template<class T> struct Box { template<class A> Box(A*); };
      Box(const void*) -> Box<void>;
      template<class T> Box(T*) -> Box<T>;
      template<class T> struct Ref { Ref(const int&); };
      Ref(const int&) -> Ref<long>;
      template<class T> Ref(T&) -> Ref<T>;
      template<class T> struct ByVal { ByVal(int); };
      ByVal(int) -> ByVal<long>;
      template<class T> ByVal(T&) -> ByVal<T>;
      template<class T> struct Forward { Forward(int); };
      Forward(const int&) -> Forward<long>;
      template<class T> Forward(T&&) -> Forward<T>;
      template<class T> struct Tie { Tie(const int&); };
      Tie(int&) -> Tie<long>;
      template<class T> Tie(T&) -> Tie<T>;
      void check() {
        int x = 2;
        const int y = 3;
        int* ptr = nullptr;
        Box a{ptr};
        Ref b{x};
        Ref c{y};
        ByVal d{x};
        Forward e{1};
        Tie f{x};
        accept(a);
        accept(b);
        accept(c);
        accept(d);
        accept(e);
        accept(f);
      }
    `;
    const { calls, binding } = deductionAtCallsAndBindings(src, 'guide-rank.cpp');
    expect(calls).toEqual([['int'], ['int'], ['long'], ['long'], ['int'], ['long']]);
    expect(binding('a')).toBe('Box<int>');
    expect(binding('b')).toBe('Ref<int>');
    expect(binding('c')).toBe('Ref<long>');
    expect(binding('d')).toBe('ByVal<long>');
    expect(binding('e')).toBe('Forward<int>');
    expect(binding('f')).toBe('Tie<long>');
  });

  it('ranks implicit and forwarding guides and declines crossed conversion sequences', () => {
    const src = `
      template<class T> void accept(T&);
      template<class T> struct Both { Both(T&); Both(const int&); };
      Both(const int&) -> Both<long>;
      template<class T> struct Cross { Cross(const int&, const int&); };
      Cross(int&, const int&) -> Cross<long>;
      template<class U> Cross(const U&, U&) -> Cross<U>;
      template<class T> struct Prefer { Prefer(const int&); };
      Prefer(const int&) -> Prefer<long>;
      template<class U> Prefer(U&&) -> Prefer<U>;
      template<class T> struct Compete { Compete(const int&); };
      Compete(int&) -> Compete<int>;
      Compete(const int&) -> Compete<long>;
      void test() {
        int x = 1;
        const int y = 2;
        Both a{x};
        Prefer b{x};
        Prefer c{y};
        Compete d{x};
        Compete e{y};
        Cross f{x, x};
        accept(a);
        accept(b);
        accept(c);
        accept(d);
        accept(e);
        accept(f);
      }
    `;
    const { calls, binding } = deductionAtCallsAndBindings(src, 'guide-comparison.cpp');
    expect(calls).toEqual([['int'], ['int&'], ['long'], ['int'], ['long'], undefined]);
    expect(binding('a')).toBe('Both<int>');
    expect(binding('b')).toBe('Prefer<int&>');
    expect(binding('c')).toBe('Prefer<long>');
    expect(binding('d')).toBe('Compete<int>');
    expect(binding('e')).toBe('Compete<long>');
    expect(binding('f')).toBe('Cross');
  });

  it('requires a unique deduction even when competing candidates yield the same type', () => {
    const src = `
      template<class T> void accept(T&);
      template<class T> struct Box { Box(T); };
      Box(int) -> Box<int>;
      Box(const int&) -> Box<int>;
      template<class T> struct Pair { Pair(T); };
      template<class U> Pair(U) -> Pair<U>;
      template<class V> Pair(const V&) -> Pair<V>;
      template<class T> struct Ctx { Ctx(T); Ctx(const T&); };
      template<class T> struct Exact { Exact(T); };
      Exact(int) -> Exact<int>;
      Exact(char) -> Exact<char>;
      template<class T> struct Ranked { Ranked(T); };
      template<class U> Ranked(U) -> Ranked<U>;
      template<class U> Ranked(U*) -> Ranked<U*>;
      void check() {
        Box a{1};
        Pair b{1};
        Ctx c{1};
        Exact d{1};
        int* ptr = nullptr;
        Ranked e{ptr};
        accept(a);
        accept(b);
        accept(c);
        accept(d);
        accept(e);
      }
    `;
    const { calls, binding } = deductionAtCallsAndBindings(src, 'ambiguous.cpp');
    // GCC rejects Box and Clang accepts it. Both reject Pair and Ctx.
    expect(calls).toEqual([undefined, undefined, undefined, ['int'], ['int*']]);
    expect(binding('a')).toBe('Box');
    expect(binding('b')).toBe('Pair');
    expect(binding('c')).toBe('Ctx');
    expect(binding('d')).toBe('Exact<int>');
    expect(binding('e')).toBe('Ranked<int*>');
  });

  it('forwards an lvalue only through a guide with its own deduced parameter', () => {
    const src = `
      template<class T> void accept(T&);
      template<class T> struct Explicit { Explicit(T&&); };
      template<class U> Explicit(U&&) -> Explicit<U>;
      template<class T> struct Implicit { Implicit(T&&); };
      void test() {
        int x = 1;
        const int z = 2;
        Explicit ref{x};
        Explicit cref{z};
        Explicit val{1};
        Implicit temporary{1};
        accept(ref);
        accept(cref);
        accept(val);
        accept(temporary);
        Implicit invalid{x};
        accept(invalid);
      }
    `;
    const { calls, binding } = deductionAtCallsAndBindings(src, 'references.cpp');
    expect(calls).toEqual([['int&'], ['const int&'], ['int'], ['int'], undefined]);
    expect(binding('ref')).toBe('Explicit<int&>');
    expect(binding('cref')).toBe('Explicit<const int&>');
    expect(binding('val')).toBe('Explicit<int>');
    expect(binding('temporary')).toBe('Implicit<int>');
    expect(binding('invalid')).toBe('Implicit');
  });

  it('compares template owners and ranks user guides against the copy candidate', () => {
    const src = `
      namespace a { template<class T> struct Box {}; }
      namespace b { template<class T> struct Box { Box(); Box(T); }; }
      template<class T> struct Wrap {
       Wrap();
       Wrap(const Wrap&) = default;
       template<class U> Wrap(const Wrap<U>&);
      };
      Wrap(Wrap<int>) -> Wrap<long>;
      namespace nested {
        template<class T> struct Item { Item(); template<class U> Item(const Item<U>&); };
        Item(Item<int>) -> Item<long>;
      }
      template<class T> struct Weak { Weak(); Weak(const Weak&) = default; template<class U> Weak(const Weak<U>&); };
      template<class T> Weak(T) -> Weak<double>;
      template<class T> struct Strong { Strong(); Strong(const Strong&) = default; template<class U> Strong(const Strong<U>&); };
      template<class T> Strong(Strong<T>) -> Strong<double>;
      template<class T> void accept(T);
      void test() {
       a::Box<int> start;
       b::Box mixed{start};
       b::Box<int> before;
       b::Box same{before};
       Wrap<int> initial;
       Wrap end{initial};
       Wrap temp{Wrap<int>{}};
       nested::Item<int> input;
       nested::Item chosen{input};
       Weak<int> weak;
       Weak weakCopy{weak};
       Strong<int> strong;
       Strong strongCopy{strong};
       accept(mixed);
       accept(same);
       accept(end);
       accept(temp);
       accept(chosen);
       accept(weakCopy);
       accept(strongCopy);
      }
    `;
    const uses = emitCppScopeCaptures(src, 'copy.cpp')
      .filter((match) => match['@reference.name']?.text === 'accept')
      .map(
        (match) =>
          JSON.parse(match['@reference.parameter-type-classes']?.text ?? '[]')[0]
            ?.templateArguments,
      );
    expect(uses).toEqual([
      ['a::Box<int>'],
      ['int'],
      ['long'],
      ['long'],
      ['long'],
      ['int'],
      ['double'],
    ]);
    const parsed = extractParsedFile(cppScopeResolver.languageProvider, src, 'copy.cpp');
    if (!parsed) throw new Error('expected parsed file');
    cppScopeResolver.populateOwners(parsed);
    const indexes = finalizeScopeModel([parsed]);
    cppScopeResolver.populateNamespaceSiblings?.([parsed], indexes, {
      fileContents: new Map([['copy.cpp', src]]),
    });
    const bindings = parsed.scopes.find((s) => s.typeBindings.has('end'))?.typeBindings;
    expect(bindings?.get('mixed')?.rawName).toBe('b::Box<a::Box<int>>');
    expect(bindings?.get('same')?.rawName).toBe('b::Box<int>');
    expect(bindings?.get('end')?.rawName).toBe('Wrap<long>');
    expect(bindings?.get('temp')?.rawName).toBe('Wrap<long>');
    expect(bindings?.get('chosen')?.rawName).toBe('nested::Item<long>');
    expect(bindings?.get('strongCopy')?.rawName).toBe('Strong<double>');
    expect(bindings?.get('weakCopy')?.rawName).toBe('Weak<int>');
  });

  it('deduces local class templates declared inside conditional compilation', () => {
    const src = `
      #ifdef ENABLE_BOX
      template<class T> struct GuardedBox { GuardedBox(T value) {} };
      template<class T> void consumeGuarded(GuardedBox<T> value) {}
      void example() { GuardedBox b{42}; consumeGuarded(b); }
      #endif
    `;
    const captures = emitCppScopeCaptures(src, 'conditional.cpp');
    const call = [...captures].find((m) => m['@reference.name']?.text === 'consumeGuarded');
    const shapes = JSON.parse(call?.['@reference.parameter-type-classes']?.text ?? '[]');
    expect(shapes[0]).toMatchObject({ base: 'GuardedBox', templateArguments: ['int'] });
  });

  it('keeps the pointer from new in the declared spelling and in later deductions', () => {
    const src = `
      template<class T> struct Box { Box(T v) {} };
      template<class T> struct Holder { Holder(T v) {} };
      void test() {
        auto* p = new Box{42};
        auto q = new Box(17);
        Holder holder{p};
        delete p;
        delete q;
      }
    `;
    const parsed = extractParsedFile(cppScopeResolver.languageProvider, src, 'new.cpp');
    if (!parsed) throw new Error('expected parsed file');
    cppScopeResolver.populateOwners(parsed);
    const indexes = finalizeScopeModel([parsed]);
    cppScopeResolver.populateNamespaceSiblings?.([parsed], indexes, {
      fileContents: new Map([['new.cpp', src]]),
    });
    const bindings = parsed.scopes.find((s) => s.typeBindings.has('p'))?.typeBindings;
    for (const name of ['p', 'q']) {
      expect(bindings?.get(name)).toMatchObject({
        rawName: 'Box<int>',
        declaredSpelling: 'Box<int>*',
      });
    }
    expect(bindings?.get('holder')?.rawName).toBe('Holder<Box<int>*>');
  });

  it('preserves character-literal types in call arguments and workspace deduction', () => {
    const src = String.raw`
      template<class T> void accept(T&);
      void check() {
        std::vector ordinary{'a'};
        accept(ordinary);
        std::vector wide{L'a'};
        accept(wide);
        std::vector utf8{u8'a'};
        accept(utf8);
        std::vector utf16{u'b'};
        accept(utf16);
        std::vector utf32{U'c'};
        accept(utf32);
        std::vector escaped{'\n'};
        accept(escaped);
        std::vector multi{'ab'};
        accept(multi);
      }
    `;
    const { calls, binding } = deductionAtCallsAndBindings(src, 'characters.cpp');
    const expected = {
      ordinary: 'char',
      wide: 'wchar_t',
      utf8: 'char8_t',
      utf16: 'char16_t',
      utf32: 'char32_t',
      escaped: 'char',
      multi: 'int',
    };
    expect(calls).toEqual(Object.values(expected).map((type) => [type]));
    for (const [name, type] of Object.entries(expected))
      expect(binding(name)).toBe(`std::vector<${type}>`);
  });

  it('decays string literals to the matching constant character pointer for by-value deduction', () => {
    const src = `
      template<class T> struct Holder { Holder(T v) {} };
      void test() {
        std::vector narrow{"x", "y"};
        std::vector wide{L"x"};
        std::vector utf8{u8"x"};
        std::vector utf16{u"x"};
        std::vector utf32{U"x"};
        std::vector raw{R"(x)"};
        std::pair pair{"a" "b", 42};
        Holder literal{"abc"};
      }
    `;
    const parsed = extractParsedFile(cppScopeResolver.languageProvider, src, 'literals.cpp');
    if (!parsed) throw new Error('expected parsed file');
    cppScopeResolver.populateOwners(parsed);
    const indexes = finalizeScopeModel([parsed]);
    cppScopeResolver.populateNamespaceSiblings?.([parsed], indexes, {
      fileContents: new Map([['literals.cpp', src]]),
    });
    const bindings = parsed.scopes.find((s) => s.typeBindings.has('narrow'))?.typeBindings;
    for (const [name, expected] of Object.entries({
      narrow: 'std::vector<const char*>',
      wide: 'std::vector<const wchar_t*>',
      utf8: 'std::vector<const char8_t*>',
      utf16: 'std::vector<const char16_t*>',
      utf32: 'std::vector<const char32_t*>',
      raw: 'std::vector<const char*>',
      pair: 'std::pair<const char*, int>',
      literal: 'Holder<const char*>',
    })) {
      expect(bindings?.get(name)?.rawName, name).toBe(expected);
    }
  });

  it('substitutes earlier deductions and defaults in declaration order', () => {
    const src = `
      template<class T, class U = T, class V = U> struct Box { Box(T) {} };
      template<class T, class U = Box<T>> struct Deep { Deep(T) {} };
      template<class T, class U = T> struct Either { Either(T, U) {} };
      template<class T = int, class U = T> struct Empty {};
      template<class T, class U = T, class V = const U*> struct Ptr { Ptr(T) {} };
      template<class T, class U = const T*, class V = U*> struct Pointers { Pointers(T) {} };
      template<class T, class U = T, class V = Box<const U*>> struct Chain { Chain(T) {} };
      template<class T, class U = typename T::element_type> struct Dependent { Dependent(T) {} };
      struct User { using element_type = long; };
      void test() {
        Box a{1}; Deep b{2}; Either c{3, 4.0}; Empty d{};
        Ptr e{1}; User user; Dependent f{user};
        Pointers p{42}; Chain chain{42};
      }
    `;
    const parsed = extractParsedFile(cppScopeResolver.languageProvider, src, 'defaults.cpp');
    if (!parsed) throw new Error('expected parsed file');
    cppScopeResolver.populateOwners(parsed);
    const indexes = finalizeScopeModel([parsed]);
    cppScopeResolver.populateNamespaceSiblings?.([parsed], indexes, {
      fileContents: new Map([['defaults.cpp', src]]),
    });
    const bindings = parsed.scopes.find((s) => s.typeBindings.has('a'))?.typeBindings;
    expect(bindings?.get('a')?.rawName).toBe('Box<int, int, int>');
    expect(bindings?.get('b')?.rawName).toBe('Deep<int, Box<int>>');
    expect(bindings?.get('c')?.rawName).toBe('Either<int, double>');
    expect(bindings?.get('d')?.rawName).toBe('Empty<int, int>');
    expect(bindings?.get('e')?.rawName).toBe('Ptr<int, int, const int*>');
    expect(bindings?.get('f')?.rawName).toBe('Dependent');
    expect(bindings?.get('p')?.rawName).toBe('Pointers<int, const int*, const int**>');
    expect(bindings?.get('chain')?.rawName).toBe('Chain<int, int, Box<const int*>>');
  });

  it('declines deduction when dependent defaults expand exponentially', () => {
    const defaults = Array.from({ length: 13 }, (_, i) => `class T${i + 1} = Pair<T${i}, T${i}>`);
    const src = `
      template<class A, class B> struct Pair {};
      template<class T0, ${defaults.join(', ')}> struct Wide { Wide(T0) {} };
      void test() { Wide wide{42}; }
    `;
    const parsed = extractParsedFile(cppScopeResolver.languageProvider, src, 'wide.cpp');
    if (!parsed) throw new Error('expected parsed file');
    cppScopeResolver.populateOwners(parsed);
    cppScopeResolver.populateNamespaceSiblings?.([parsed], finalizeScopeModel([parsed]), {
      fileContents: new Map([['wide.cpp', src]]),
    });
    const binding = parsed.scopes
      .find((scope) => scope.typeBindings.has('wide'))
      ?.typeBindings.get('wide');
    expect(binding?.rawName).toBe('Wide');
  });

  it('preserves hexadecimal digits, exponents and built-in suffixes in deduction', () => {
    const src = `
      template<class T> struct Box { Box(T value) {} };
      void use() {
        Box a{0xDEAD}; Box b{0xFF}; Box c{0xEFu};
        Box d{0x1.1p2}; Box e{0x1p2f}; Box f{1e5};
        Box g{4.0f}; Box h{99ULL};
      }
    `;
    emitCppScopeCaptures(src, 'numbers.cpp');
    expect(
      collectCppCtadSideChannel('numbers.cpp').sites.map((site) => site.args[0]?.typeSpelling),
    ).toEqual([
      'int',
      'int',
      'unsigned int',
      'double',
      'float',
      'double',
      'float',
      'unsigned long long',
    ]);
  });

  it.each([
    undefined,
    null,
    {},
    { sites: [], classShapes: 1, deductionGuides: [] },
    { sites: [null], classShapes: [], deductionGuides: [] },
  ])('drops stale deduction facts when the worker returns %j', (ctad) => {
    const file = 'restore.cpp';
    const parsed = extractParsedFile(
      cppScopeResolver.languageProvider,
      'template<class T> struct Box { Box(T) {} }; void f() { Box b{42}; }',
      file,
    );
    if (parsed === null) throw new Error('expected parsed file');
    expect(collectCppCtadSideChannel(file).sites).toHaveLength(1);
    applyCppCaptureSideChannel({ ...parsed, captureSideChannel: { kind: 'cpp', ctad } });
    expect(collectCppCtadSideChannel(file)).toEqual({
      sites: [],
      classShapes: [],
      deductionGuides: [],
    });
  });

  it('synthesizes CTAD template arguments from literals, pointers, aggregates, and guides while leaving unknown args and plain classes untouched', () => {
    const src = `
      template<class T> struct Box { Box(T v) {} Box(const char*) {} };
      Box(const char*) -> Box<double>;

      template<class A, class B> struct PairAgg { A first; B second; };
      struct Plain { Plain(int x) {} };
      int unknownFn();

      void test(int* ptr) {
        Box bInt{42};
        auto bPtr = Box{ptr};
        Box bGuide{"txt"};
        PairAgg agg{1, 2.5};
        Box bCopy{bInt};
        Box bUnknown{unknownFn()};
        Plain plain{9};
      }
    `;
    const parsed = extractParsedFile(cppScopeResolver.languageProvider, src, 'ctad.cpp');
    if (parsed === null) throw new Error('expected parsed file');
    const sideChannel = collectCppCtadSideChannel('ctad.cpp');
    expect(sideChannel.deductionGuides).toHaveLength(1);
    expect(sideChannel.classShapes).toHaveLength(2);
    expect(sideChannel.sites).toHaveLength(7);

    cppScopeResolver.populateOwners(parsed);
    const indexes = finalizeScopeModel([parsed]);
    cppScopeResolver.populateNamespaceSiblings?.([parsed], indexes, {
      fileContents: new Map([['ctad.cpp', src]]),
    });

    const testBlockScope = parsed.scopes.find((s) => s.typeBindings.has('bInt'));
    if (testBlockScope === undefined) throw new Error('expected CTAD binding scope');
    expect(testBlockScope.typeBindings.get('bInt')?.rawName).toBe('Box<int>');
    expect(testBlockScope.typeBindings.get('bPtr')?.rawName).toBe('Box<int*>');
    expect(testBlockScope.typeBindings.get('bGuide')?.rawName).toBe('Box<double>');
    expect(testBlockScope.typeBindings.get('agg')?.rawName).toBe('PairAgg<int, double>');
    expect(testBlockScope.typeBindings.get('bCopy')?.rawName).toBe('Box<int>');
    // Unknown initializer argument stays bare `Box` (primary fallback).
    expect(testBlockScope.typeBindings.get('bUnknown')?.rawName).toBe('Box');
    // Non-template class stays bare `Plain`.
    expect(testBlockScope.typeBindings.get('plain')?.rawName).toBe('Plain');
  });
});
