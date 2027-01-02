import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import type { ParameterTypeClass, SymbolDefinition } from 'gitnexus-shared';
import { classifyCppParameterType } from '../../../../src/core/ingestion/languages/cpp/arity-metadata.js';
import {
  conflictingTemplateArguments,
  cppDeducedTemplateArgument,
} from '../../../../src/core/ingestion/languages/cpp/constraint-filter.js';
import { cppInlineNamespaceNames } from '../../../../src/core/ingestion/languages/cpp/adl.js';
import {
  clearCppInlineNamespaces,
  populateCppInlineNamespaceScopes,
} from '../../../../src/core/ingestion/languages/cpp/inline-namespaces.js';
import { cppMethodObject } from '../../../../src/core/ingestion/languages/cpp/implicit-object.js';
import {
  CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES,
  cppConversionRank,
} from '../../../../src/core/ingestion/languages/cpp/conversion-rank.js';
import {
  clearCppUserDefinedConversions,
  hasCppUserDefinedConversion,
  populateCppUserDefinedConversions,
  registerCppUserDefinedConversion,
} from '../../../../src/core/ingestion/languages/cpp/user-defined-conversions.js';
import { cppProvider } from '../../../../src/core/ingestion/languages/c-cpp.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { narrowOverloadCandidates } from '../../../../src/core/ingestion/scope-resolution/passes/overload-narrowing.js';

const value = (base: string): ParameterTypeClass => ({
  base,
  cv: 'none',
  indirection: 'value',
  pointerDepth: 0,
});

const constValue = (base: string): ParameterTypeClass => ({
  base,
  cv: 'const',
  indirection: 'value',
  pointerDepth: 0,
});

const pointer = (base: string): ParameterTypeClass => ({
  base,
  cv: 'none',
  indirection: 'pointer',
  pointerDepth: 1,
});

const constPointer = (base: string): ParameterTypeClass => ({
  base,
  cv: 'const',
  indirection: 'pointer',
  pointerDepth: 1,
});

const lvalueRef = (base: string): ParameterTypeClass => ({
  base,
  cv: 'none',
  indirection: 'lvalue-ref',
  pointerDepth: 0,
});

const constRef = (base: string): ParameterTypeClass => ({
  base,
  cv: 'const',
  indirection: 'lvalue-ref',
  pointerDepth: 0,
});

const ellipsis = (): ParameterTypeClass => ({
  base: '...',
  cv: 'unknown',
  indirection: 'unknown',
  pointerDepth: 0,
});

const mkDef = (
  nodeId: string,
  parameterTypes: readonly string[],
  parameterTypeClasses: readonly ParameterTypeClass[],
): SymbolDefinition => ({
  nodeId,
  filePath: 'service.cpp',
  type: 'Method',
  parameterCount: parameterTypes.includes('...') ? undefined : parameterTypes.length,
  requiredParameterCount: parameterTypes.includes('...')
    ? parameterTypes.indexOf('...')
    : parameterTypes.length,
  parameterTypes: [...parameterTypes],
  parameterTypeClasses: [...parameterTypeClasses],
});

afterEach(() => {
  clearCppUserDefinedConversions();
});

it.each([
  ['unsigned', 'unsigned int', false],
  ['long', 'int long', false],
  ['short int', 'signed short', false],
  ['long double', 'double long', false],
  ['char signed', 'signed char', false],
  ['signed char', 'char', true],
  ['unsigned long', 'long', true],
  ['long', 'long long', true],
  ['long double', 'double', true],
] as const)('checks fixed template slots %s and %s', (fixed, supplied, conflict) => {
  const file = extractParsedFile(
    cppProvider,
    `template<class T> void take(Pair<T, ${fixed}>);`,
    'fixed.cpp',
  );
  const take = file?.localDefs.find((def) => def.qualifiedName === 'take');
  if (!take) throw new Error('Missing template declaration');
  const pair = (first: string, second: string) => ({
    ...value('Pair'),
    templateArguments: [first, second],
  });
  expect(
    conflictingTemplateArguments(
      { ...take, parameterTypeClasses: [pair('T', fixed)] },
      { arity: 1, argumentTypeClasses: [pair('int', supplied)] },
    ),
  ).toBe(conflict);
});

it('declares the exported callable type and its comparator', () => {
  const source = readFileSync(
    new URL('../../../../src/core/ingestion/languages/cpp/conversion-rank.ts', import.meta.url),
    'utf8',
  );
  const exports = parse(source, { sourceType: 'module', plugins: ['typescript'] }).program.body;
  const bindings = exports.flatMap((statement) =>
    statement.type === 'ExportNamedDeclaration' &&
    statement.declaration?.type === 'VariableDeclaration'
      ? statement.declaration.declarations
      : [],
  );
  expect(bindings.map((binding) => binding.id)).toContainEqual(
    expect.objectContaining({
      name: 'cppConversionRank',
      typeAnnotation: expect.objectContaining({ type: 'TSTypeAnnotation' }),
    }),
  );
  expectTypeOf(cppConversionRank.compare).returns.toBeNumber();
});

describe('cppConversionRank pointer/nullptr/ellipsis ranks (#1637)', () => {
  it('ranks promotions using the arithmetic spelling when shape metadata is absent', () => {
    expect(cppConversionRank('short', 'int')).toBe(1);
    expect(cppConversionRank('float', 'double')).toBe(1);
    expect(cppConversionRank('char8_t', 'int')).toBe(1);
    expect(cppConversionRank('char16_t', 'int')).toBe(1);
    expect(cppConversionRank('char32_t', 'unsigned int')).toBe(1);
    expect(cppConversionRank('char32_t', 'int')).toBe(2);
    expect(cppConversionRank('wchar_t', 'unsigned int')).toBe(cppConversionRank('wchar_t', 'int'));
    expect(cppConversionRank('int', 'short')).toBe(2);
  });

  it.each([
    ['int (*)(int*)', 1],
    ['int (**)(const int&)', 2],
    ['int *(*)(int (*)(short*))', 1],
  ] as const)('counts outer pointer levels on %s', (spelling, pointerDepth) => {
    expect(classifyCppParameterType(spelling)).toMatchObject({
      indirection: 'pointer',
      pointeeKind: 'function',
      pointerDepth,
    });
  });

  it('allows pointer initialization and rejects implicit bool initialization from nullptr', () => {
    expect(cppConversionRank('null', 'int', value('null'), pointer('int'))).toBe(2);
    expect(cppConversionRank('null', 'bool', value('null'), value('bool'))).toBe(Infinity);
  });

  it('ranks pointer -> bool and pointer -> void* as standard conversions', () => {
    expect(cppConversionRank('int', 'bool', pointer('int'), value('bool'))).toBe(2);
    expect(cppConversionRank('int', 'void', pointer('int'), pointer('void'))).toBe(2);
  });

  it('keeps pointer exact matches shape-aware', () => {
    expect(cppConversionRank('int', 'int', pointer('int'), pointer('int'))).toBe(0);
    expect(cppConversionRank('int', 'int', value('int'), pointer('int'))).toBe(Infinity);
  });

  it('ranks ellipsis as the worst viable conversion', () => {
    expect(cppConversionRank('int', '...', value('int'), ellipsis())).toBe(5);
  });

  it.each([
    ['int', 'signed int', 0],
    ['signed', 'int', 0],
    ['signed long int', 'long', 0],
    ['unsigned long long int', 'long long unsigned', 0],
    ['short int', 'signed int', 1],
    ['signed int', 'unsigned int', 2],
    ['signed char', 'char', 2],
  ] as const)('ranks %s to %s without type sidecars', (from, to, rank) => {
    expect(cppConversionRank(from, to)).toBe(rank);
  });
});

describe('cppConversionRank user-defined conversion ranks (#1631)', () => {
  it.each([
    ['template<int N=-1, class... Ts> Box(int, Ts...) {}', true],
    ['template<int N=0x10, class... Ts> Box(int, Ts...) {}', true],
    ['template<int N=010, class... Ts> Box(int, Ts...) {}', true],
    ["template<int N=0b10'01, class... Ts> Box(int, Ts...) {}", true],
    ['template<int N=- 0x10, class... Ts> Box(int, Ts...) {}', true],
    ['template<unsigned N=0xffffffffU, class... Ts> Box(int, Ts...) {}', true],
    ['template<int N=0x80000000, class... Ts> Box(int, Ts...) {}', false],
    ['template<unsigned N=0x100000000, class... Ts> Box(int, Ts...) {}', false],
    ['template<unsigned N=-010, class... Ts> Box(int, Ts...) {}', false],
    ['template<int N=0x1p2, class... Ts> Box(int, Ts...) {}', false],
    ['template<int N=- 2147483648, class... Ts> Box(int, Ts...) {}', true],
    ['template<int N=-2147483649, class... Ts> Box(int, Ts...) {}', false],
    ['template<unsigned N=-1, class... Ts> Box(int, Ts...) {}', false],
    ['template<class U=std::string, class... Ts> Box(int, Ts...) {}', true],
    ['template<class U=::N::Outer::Item, class... Ts> Box(int, Ts...) {}', true],
    ['template<class T=int, class U=T::Missing, class... Ts> Box(int, Ts...) {}', false],
    ['template<class... Ts> Box(int, Ts...) {}', true],
    ['template<class T, class... Ts> Box(T, Ts...) {}', true],
    ['template<typename T, typename... Ts> Box(T value, Ts... rest) {}', true],
    ['template<class T, class U, class... Ts> Box(T, Ts...) {}', false],
    ['template<class T, class... Ts> Box(T*, Ts...) {}', false],
    ['template<class T, class... Ts> explicit Box(T, Ts...) {}', false],
    ['template<class T, class... Ts> requires (sizeof...(Ts) > 0) Box(T, Ts...) {}', false],
    ['template<class T, class... Ts> Box(T, Ts...) requires (sizeof...(Ts) > 0) {}', false],
    ['template<class T, class... Ts> Box(int, Ts...) {}', false],
    ['template<class... Ts> requires (sizeof...(Ts) > 0) Box(int, Ts...) {}', false],
    ['template<class... Ts> Box(int, Ts...) requires (sizeof...(Ts) > 0) {}', false],
  ] as const)('checks the empty pack conversion for %s', (ctor, viable) => {
    const parsed = extractParsedFile(cppProvider, `struct Box { ${ctor} };`, 'pack.cpp');
    if (!parsed) throw new Error('expected parsed C++ class');
    populateCppUserDefinedConversions(parsed);
    expect(hasCppUserDefinedConversion('int', 'Box')).toBe(viable);
  });

  it('ranks registered one-step user-defined conversions after standard conversions', () => {
    clearCppUserDefinedConversions();
    registerCppUserDefinedConversion('int', 'Wrap');

    expect(cppConversionRank('int', 'Wrap', value('int'), value('Wrap'))).toBe(4);
    expect(cppConversionRank('int', 'double', value('int'), value('double'))).toBe(2);
  });

  it('keeps tied user-defined conversion candidates ambiguous', () => {
    clearCppUserDefinedConversions();
    registerCppUserDefinedConversion('int', 'WrapA');
    registerCppUserDefinedConversion('int', 'WrapB');

    const byWrapA = mkDef('h:WrapA', ['WrapA'], [value('WrapA')]);
    const byWrapB = mkDef('h:WrapB', ['WrapB'], [value('WrapB')]);

    const result = narrowOverloadCandidates([byWrapA, byWrapB], 1, ['int'], {
      argumentTypeClasses: [value('int')],
      conversionRankFn: cppConversionRank,
    });

    expect(result.map((d) => d.nodeId)).toEqual(['h:WrapA', 'h:WrapB']);
  });
});

describe('cppConversionRank braced-init-list ranks (#1899)', () => {
  it('ranks homogeneous braced-init lists toward initializer_list and containers', () => {
    expect(cppConversionRank('braced-init:int:3', 'std::initializer_list<int>')).toBe(0);
    expect(cppConversionRank('braced-init:int:3', 'std::vector<int>')).toBe(4);
    expect(cppConversionRank('braced-init:int', 'int')).toBe(Infinity);
  });

  it('uses element count and type before ranking container targets', () => {
    expect(cppConversionRank('braced-init:int:1', 'int')).toBe(0);
    expect(cppConversionRank('braced-init:int:1', 'std::vector<int>')).toBe(4);
    expect(cppConversionRank('braced-init:string:2', 'std::vector<int>')).toBe(Infinity);
    expect(
      cppConversionRank('braced-init:int:3', 'std::vector', value('braced-init:int:3'), {
        ...value('std::vector'),
        templateArguments: ['int'],
      }),
    ).toBe(4);
  });

  it('suppresses unknown braced-init lists when conversion ranking finds no viable target', () => {
    const byIntList = mkDef(
      'f:int-list',
      ['std::initializer_list<int>'],
      [value('std::initializer_list')],
    );
    const byDoubleList = mkDef(
      'f:double-list',
      ['std::initializer_list<double>'],
      [value('std::initializer_list')],
    );

    const result = narrowOverloadCandidates(
      [byIntList, byDoubleList],
      1,
      ['braced-init:unknown:2'],
      {
        argumentTypeClasses: [value('braced-init:unknown:2')],
        conversionRankFn: cppConversionRank,
        conversionOnlyArgTypePrefixes: CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES,
      },
    );

    expect(result).toEqual([]);
  });

  it('keeps conversion-only suppression when a parameter slot is unknown', () => {
    const unknown = mkDef('f:unknown', [''], []);
    const byInt = mkDef('f:int', ['int'], [value('int')]);
    const argument = 'braced-init:unknown:2';

    expect(cppConversionRank(argument, '')).toBe(Infinity);
    expect(cppConversionRank(argument, 'int')).toBe(Infinity);

    const result = narrowOverloadCandidates([unknown, byInt], 1, [argument], {
      argumentTypeClasses: [value(argument)],
      conversionRankFn: cppConversionRank,
      conversionOnlyArgTypePrefixes: CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES,
    });

    expect(result).toEqual([]);
  });

  it('preserves single-candidate recall for unrankable braced-init lists', () => {
    const byIntList = mkDef(
      'f:int-list',
      ['std::initializer_list<int>'],
      [value('std::initializer_list')],
    );

    const result = narrowOverloadCandidates([byIntList], 1, ['braced-init:unknown:2'], {
      argumentTypeClasses: [value('braced-init:unknown:2')],
      conversionRankFn: cppConversionRank,
      conversionOnlyArgTypePrefixes: CPP_CONVERSION_ONLY_ARG_TYPE_PREFIXES,
    });

    expect(result.map((d) => d.nodeId)).toEqual(['f:int-list']);
  });
});

describe('narrowOverloadCandidates with C++ pointer-rank sidecars (#1637)', () => {
  it('selects pointer overload for nullptr over bool overload', () => {
    const byPointer = mkDef('f:intptr', ['int'], [pointer('int')]);
    const byBool = mkDef('f:bool', ['bool'], [value('bool')]);

    const result = narrowOverloadCandidates([byPointer, byBool], 1, ['null'], {
      argumentTypeClasses: [value('null')],
      conversionRankFn: cppConversionRank,
    });

    expect(result.map((d) => d.nodeId)).toEqual(['f:intptr']);
  });

  it('retains the pointer overload when a competing normalized parameter lacks shape metadata', () => {
    const source = `int narrow(int) { return 1; }
int narrow(int*) { return 2; }
int withPointer(int* p) { return narrow(p); }`;
    const defs = (extractParsedFile(cppProvider, source, 'ranks.cpp')?.localDefs ?? []).filter(
      (def) => def.qualifiedName === 'narrow',
    );
    const scalar = { ...defs[0], parameterTypeClasses: undefined };
    const exact = defs[1];
    for (const candidates of [
      [scalar, exact],
      [exact, scalar],
    ]) {
      const winners = narrowOverloadCandidates(candidates, 1, ['int'], {
        argumentTypeClasses: exact.parameterTypeClasses,
        conversionRankFn: cppConversionRank,
      });
      expect(winners).toEqual(candidates);
      expect(
        narrowOverloadCandidates(candidates, 1, ['int'], { conversionRankFn: cppConversionRank }),
      ).toEqual(candidates);
    }
  });

  it('preserves uncertainty between an incomplete normalized parameter and pointer-to-bool', () => {
    const incomplete = {
      ...mkDef('f:incomplete', ['int'], [value('int')]),
      parameterTypeClasses: undefined,
    };
    const byBool = mkDef('f:bool', ['bool'], [value('bool')]);
    for (const candidates of [
      [incomplete, byBool],
      [byBool, incomplete],
    ]) {
      expect(
        narrowOverloadCandidates(candidates, 1, ['int'], {
          argumentTypeClasses: [pointer('int')],
          conversionRankFn: cppConversionRank,
        }),
      ).toEqual(candidates);
    }
  });

  it('keeps a possible pointer overload when a different parameter slot lost its type', () => {
    const parsed = extractParsedFile(
      cppProvider,
      `int partial(int*, int) {return 1;}
int partial(bool, double) {return 2;}
int partialCall(int* p) {return partial(p, 1);}`,
      'partial.cpp',
    );
    const [exact, converted] = (parsed?.localDefs ?? []).filter(
      (def) => def.qualifiedName === 'partial',
    );
    const incomplete = { ...exact, parameterTypes: ['int', ''], parameterTypeClasses: undefined };
    for (const candidates of [
      [incomplete, converted],
      [converted, incomplete],
    ]) {
      expect(
        narrowOverloadCandidates(candidates, 2, ['int', 'int'], {
          argumentTypeClasses: exact.parameterTypeClasses,
          conversionRankFn: cppConversionRank,
        }),
      ).toEqual(candidates);
    }
  });

  it('does not treat normalized value and pointer types as exact matches', () => {
    const byPointer = mkDef('f:intptr', ['int'], [pointer('int')]);
    const byBool = mkDef('f:bool', ['bool'], [value('bool')]);

    const result = narrowOverloadCandidates([byPointer, byBool], 1, ['int'], {
      argumentTypeClasses: [value('int')],
      conversionRankFn: cppConversionRank,
    });

    expect(result.map((d) => d.nodeId)).toEqual(['f:bool']);
  });

  it('selects fixed-arity overload over ellipsis', () => {
    const exact = mkDef('g:int-int', ['int', 'int'], [value('int'), value('int')]);
    const variadic = mkDef('g:ellipsis', ['int', '...'], [value('int'), ellipsis()]);

    const result = narrowOverloadCandidates([exact, variadic], 2, ['int', 'int'], {
      argumentTypeClasses: [value('int'), value('int')],
      conversionRankFn: cppConversionRank,
    });

    expect(result.map((d) => d.nodeId)).toEqual(['g:int-int']);
  });

  it('keeps an ellipsis overload viable when it is the only match', () => {
    const variadic = mkDef('log:ellipsis', ['int', '...'], [value('int'), ellipsis()]);

    const result = narrowOverloadCandidates([variadic], 3, ['int', 'int', 'double'], {
      argumentTypeClasses: [value('int'), value('int'), value('double')],
      conversionRankFn: cppConversionRank,
    });

    expect(result.map((d) => d.nodeId)).toEqual(['log:ellipsis']);
  });
});

describe('narrowOverloadCandidates with C++ template partial ordering (#1635)', () => {
  it('selects T* over T for pointer arguments', () => {
    const byValue = mkDef('pick:T', ['T'], [value('T')]);
    const byPointer = mkDef('pick:T*', ['T'], [pointer('T')]);

    const result = narrowOverloadCandidates([byValue, byPointer], 1, ['int'], {
      argumentTypeClasses: [pointer('int')],
    });

    expect(result.map((d) => d.nodeId)).toEqual(['pick:T*']);
  });

  it('keeps const T& versus T ambiguous for value arguments', () => {
    const byValue = mkDef('pick:T', ['T'], [value('T')]);
    const byReference = mkDef('pick:const-T-ref', ['T'], [constRef('T')]);

    const result = narrowOverloadCandidates([byValue, byReference], 1, ['int'], {
      argumentTypeClasses: [value('int')],
    });

    expect(result.map((d) => d.nodeId)).toEqual([]);
  });

  it('suppresses when any surviving candidate cannot participate in ordering', () => {
    const concreteSlot = mkDef('pick:T-int', ['T', 'int'], [value('T'), value('int')]);
    const pointerSlot = mkDef('pick:T-T*', ['T', 'T'], [value('T'), pointer('T')]);

    const result = narrowOverloadCandidates([concreteSlot, pointerSlot], 2, ['int', 'int'], {
      argumentTypeClasses: [pointer('int'), pointer('int')],
    });

    expect(result.map((d) => d.nodeId)).toEqual([]);
  });

  it('suppresses when a surviving candidate lacks parameter sidecars', () => {
    const withoutSidecar: SymbolDefinition = {
      ...mkDef('pick:no-sidecar', ['T'], [value('T')]),
      parameterTypeClasses: undefined,
    };
    const byPointer = mkDef('pick:T*', ['T'], [pointer('T')]);

    const result = narrowOverloadCandidates([withoutSidecar, byPointer], 1, ['int'], {
      argumentTypeClasses: [pointer('int')],
    });

    expect(result.map((d) => d.nodeId)).toEqual([]);
  });

  it('leaves lowercase template placeholders ambiguous rather than guessing', () => {
    const byValue = mkDef('pick:t', ['t'], [value('t')]);
    const byPointer = mkDef('pick:t*', ['t'], [pointer('t')]);

    const result = narrowOverloadCandidates([byValue, byPointer], 1, ['int'], {
      argumentTypeClasses: [pointer('int')],
    });

    expect(result.map((d) => d.nodeId)).toEqual(['pick:t', 'pick:t*']);
  });

  it('keeps crossed template shapes ambiguous', () => {
    const pointerThenValue = mkDef('pick:T*-T', ['T', 'T'], [pointer('T'), value('T')]);
    const valueThenPointer = mkDef('pick:T-T*', ['T', 'T'], [value('T'), pointer('T')]);

    const result = narrowOverloadCandidates(
      [pointerThenValue, valueThenPointer],
      2,
      ['int', 'int'],
      {
        argumentTypeClasses: [pointer('int'), pointer('int')],
      },
    );

    expect(result.map((d) => d.nodeId)).toEqual(['pick:T*-T', 'pick:T-T*']);
  });
});

describe('cppConversionRank cv-qualifier ranking (#1893 A4)', () => {
  it('scores cv-preserving matches ahead of added const and rejects cv loss', () => {
    expect(cppConversionRank('int', 'int', lvalueRef('int'), lvalueRef('int'))).toBe(0);
    expect(cppConversionRank('int', 'int', lvalueRef('int'), constRef('int'))).toBeLessThan(1);
    expect(cppConversionRank('int', 'int', lvalueRef('int'), constRef('int'))).toBeGreaterThan(0);
    // Top-level const on a pointer parameter/local (int* const p) is discarded on copy,
    // while reference-to-const-pointer (int* const& p) preserves the const qualifier.
    expect(classifyCppParameterType('int', '* const p', 'int* const p')).toEqual(pointer('int'));
    expect(classifyCppParameterType('int', '* const& p', 'int* const& p')).toEqual({
      ...constPointer('int'),
      referenceKind: 'lvalue-ref',
      pointerCv: 'const',
      cvLevels: ['none'],
    });
    expect(
      cppConversionRank(
        'int',
        'int',
        classifyCppParameterType('int', '* const p', 'int* const p'),
        pointer('int'),
      ),
    ).toBe(0);
    expect(cppConversionRank('int', 'int', constValue('int'), lvalueRef('int'))).toBe(Infinity);
    expect(cppConversionRank('int', 'int', constPointer('int'), pointer('int'))).toBe(Infinity);
    expect(cppConversionRank('int', 'int', pointer('int'), constPointer('int'))).toBeGreaterThan(0);
    expect(cppConversionRank('int', 'int', pointer('int'), constPointer('int'))).toBeLessThan(1);
    // Copying a const value into a by-value parameter does not lose cv on the caller's object.
    expect(cppConversionRank('int', 'int', constValue('int'), value('int'))).toBe(0);
    // const T* cannot lose const when converting to void*, only const void*.
    expect(cppConversionRank('int', 'void', constPointer('int'), pointer('void'))).toBe(Infinity);
    expect(cppConversionRank('int', 'void', constPointer('int'), constPointer('void'))).toBe(2);
    // Multi-level pointer cv additions (int** -> const int**) are invalid in C++ [conv.qual],
    // while identical multi-level cv (const int** -> const int**) remains exact.
    const dblPtr = classifyCppParameterType('int', '** p', 'int** p');
    const dblConstPtr = classifyCppParameterType('int', '** p', 'const int** p');
    expect(cppConversionRank('int', 'int', dblPtr, dblConstPtr)).toBe(Infinity);
    expect(cppConversionRank('int', 'int', dblConstPtr, dblConstPtr)).toBe(0);
    expect(cppConversionRank('int', 'void', dblPtr, constPointer('void'))).toBe(2.25);
  });

  it('selects int& vs const int& and T* vs const T* overloads accurately', () => {
    const byRef = mkDef('f:ref', ['int'], [lvalueRef('int')]);
    const byConstRef = mkDef('f:cref', ['int'], [constRef('int')]);
    const byDouble = mkDef('f:double', ['double'], [value('double')]);

    // Explicitly model an lvalue reference argument (non-const lvalue binds to int&).
    expect(
      narrowOverloadCandidates([byRef, byConstRef], 1, ['int'], {
        argumentTypeClasses: [lvalueRef('int')],
        conversionRankFn: cppConversionRank,
      }).map((d) => d.nodeId),
    ).toEqual(['f:ref']);

    expect(
      narrowOverloadCandidates([byRef, byConstRef], 1, ['int'], {
        argumentTypeClasses: [constValue('int')],
        conversionRankFn: cppConversionRank,
      }).map((d) => d.nodeId),
    ).toEqual(['f:cref']);

    // Added const qualification still beats standard conversion (double).
    expect(
      narrowOverloadCandidates([byConstRef, byDouble], 1, ['int'], {
        argumentTypeClasses: [lvalueRef('int')],
        conversionRankFn: cppConversionRank,
      }).map((d) => d.nodeId),
    ).toEqual(['f:cref']);

    // cv loss (const int -> int&) is skipped in favour of arithmetic conversion (double).
    expect(
      narrowOverloadCandidates([byRef, byDouble], 1, ['int'], {
        argumentTypeClasses: [constValue('int')],
        conversionRankFn: cppConversionRank,
      }).map((d) => d.nodeId),
    ).toEqual(['f:double']);

    const byPtr = mkDef('p:ptr', ['int'], [pointer('int')]);
    const byConstPtr = mkDef('p:cptr', ['int'], [constPointer('int')]);
    const topConstPtr = classifyCppParameterType('int', '* const p', 'int* const p');
    expect(
      narrowOverloadCandidates([byPtr, byConstPtr], 1, ['int'], {
        argumentTypeClasses: [pointer('int')],
        conversionRankFn: cppConversionRank,
      }).map((d) => d.nodeId),
    ).toEqual(['p:ptr']);
    expect(
      narrowOverloadCandidates([byPtr, byConstPtr], 1, ['int'], {
        argumentTypeClasses: [topConstPtr],
        conversionRankFn: cppConversionRank,
      }).map((d) => d.nodeId),
    ).toEqual(['p:ptr']);
    expect(
      narrowOverloadCandidates([byPtr, byConstPtr], 1, ['int'], {
        argumentTypeClasses: [constPointer('int')],
        conversionRankFn: cppConversionRank,
      }).map((d) => d.nodeId),
    ).toEqual(['p:cptr']);
  });
});

describe('conversion operator UDC registration (#1893 A3)', () => {
  it('preserves every qualifier of a deeply nested inline namespace', () => {
    const outer = Array.from({ length: 68 }, (_, i) => `level${i}`);
    const source =
      outer.map((name) => `namespace ${name} {`).join('\n') +
      '\ninline namespace v1 { struct Item {}; }\n' +
      '}'.repeat(outer.length);
    const parsed = extractParsedFile(cppProvider, source, 'deep-inline.cpp');
    if (!parsed) throw new Error('expected parsed namespaces');
    try {
      populateCppInlineNamespaceScopes(parsed);
      expect([...cppInlineNamespaceNames([parsed])]).toEqual([[...outer, 'v1'].join('.')]);
    } finally {
      clearCppInlineNamespaces();
    }
  });

  it('registers implicit operator T() conversions and skips explicit or deleted ones', () => {
    const parsed = extractParsedFile(
      cppProvider,
      `
        struct Celsius {
          operator double() const { return 1.0; }
          operator const char*() const { return "c"; }
          operator int*() const { return nullptr; }
        };
        struct ExplicitCelsius {
          explicit operator double() const { return 2.0; }
        };
        struct DeletedCelsius {
          operator int() const = delete;
        };
      `,
      'conv.cpp',
    );
    if (parsed === undefined) throw new Error('expected parsed file');
    populateCppUserDefinedConversions(parsed);

    expect(hasCppUserDefinedConversion('Celsius', 'double', value('double'))).toBe(true);
    expect(
      hasCppUserDefinedConversion('Celsius', 'double', {
        base: 'double',
        cv: 'const',
        indirection: 'lvalue-ref',
        pointerDepth: 0,
      }),
    ).toBe(true);
    expect(
      hasCppUserDefinedConversion('Celsius', 'double', {
        base: 'double',
        cv: 'none',
        indirection: 'lvalue-ref',
        pointerDepth: 0,
      }),
    ).toBe(false);
    expect(cppConversionRank('Celsius', 'double', value('Celsius'), value('double'))).toBe(4);
    expect(hasCppUserDefinedConversion('Celsius', 'char', constPointer('char'))).toBe(true);
    expect(hasCppUserDefinedConversion('Celsius', 'char', pointer('char'))).toBe(false);
    expect(hasCppUserDefinedConversion('Celsius', 'char', value('char'))).toBe(false);
    expect(hasCppUserDefinedConversion('Celsius', 'int', pointer('int'))).toBe(true);
    expect(
      hasCppUserDefinedConversion('Celsius', 'int', {
        base: 'int',
        cv: 'none',
        indirection: 'pointer',
        pointerDepth: 2,
      }),
    ).toBe(false);
    expect(hasCppUserDefinedConversion('ExplicitCelsius', 'double', value('double'))).toBe(false);
    expect(hasCppUserDefinedConversion('DeletedCelsius', 'int', value('int'))).toBe(false);
  });
});

describe('overloaded operator names are distinct from conversion functions', () => {
  // These synthetic declarations exercise the name guard in isolation.
  // Supply a return type even for operator tokens that lack one in the parse.
  const spellings = [
    'operator not',
    'operator compl',
    'operator and',
    'operator not_eq',
    'operator +',
    'operator !',
    'operator ->',
    'operator ()',
    'operator ""',
    'operator new',
    'operator co_await',
  ];
  const typedParsed = (members: string) => {
    const parsed = extractParsedFile(cppProvider, `struct Holder { ${members} };`, 'ops.cpp');
    if (parsed === undefined) throw new Error('expected parsed file');
    return {
      ...parsed,
      scopes: parsed.scopes.map((scope) => ({
        ...scope,
        ownedDefs: scope.ownedDefs.map((def) =>
          def.type === 'Method' ? { ...def, returnType: 'int' } : def,
        ),
      })),
    };
  };

  it.each(spellings)('does not register %s as a conversion to its return type', (spelling) => {
    const parsed = typedParsed(`int ${spelling}() const { return 1; }`);
    expect(
      parsed.scopes.flatMap((scope) => scope.ownedDefs).some((def) => def.type === 'Method'),
    ).toBe(true);
    populateCppUserDefinedConversions(parsed);
    expect(hasCppUserDefinedConversion('Holder', 'int', value('int'))).toBe(false);
  });

  it('still registers a conversion function that is spelled with a type name', () => {
    populateCppUserDefinedConversions(typedParsed('operator int() const { return 1; }'));
    expect(hasCppUserDefinedConversion('Holder', 'int', value('int'))).toBe(true);
  });
});

describe('conversion-function type-ids', () => {
  const members = [
    ...'+ - * & ~ ! ++ -- co_await not compl bitand'
      .split(' ')
      .map((op) => `int operator ${op}() const;`),
    ...'+ - * / % ^ & | = < > += -= *= /= %= ^= &= |= << >> >>= <<= == != <= >= <=> && || , ->* and and_eq bitor not_eq or or_eq xor xor_eq'
      .split(' ')
      .map((op) => `int operator ${op}(int);`),
    'int* operator ->();',
    'int operator ()();',
    'int operator [](int);',
    'void* operator new(__SIZE_TYPE__);',
    'void operator delete(void*);',
    'void* operator new[](__SIZE_TYPE__);',
    'void operator delete[](void*);',
  ];
  it.each(members)('excludes the operator declaration %s', (member) => {
    const source = `struct Tokens { ${member} };
int pick(int) { return 1; }
int pick(...) { return 2; }
int probe() { return pick(Tokens{}); }`;
    const parsed = extractParsedFile(cppProvider, source, 'tokens.cpp')!;
    populateCppUserDefinedConversions(parsed);
    expect(hasCppUserDefinedConversion('Tokens', 'int')).toBe(false);
    expect(hasCppUserDefinedConversion('Tokens', 'void')).toBe(false);
  });

  it('keeps a literal operator outside conversion-function registration', () => {
    const source = `struct Token { constexpr operator bool() const { return true; } };
constexpr int operator""_x(unsigned long long) { return 7; }
int probe() { return 1_x; }`;
    const parsed = extractParsedFile(cppProvider, source, 'literal.cpp')!;
    const literal = parsed.localDefs.find((def) => def.qualifiedName === 'operator""_x');
    const conversion = parsed.localDefs.find(
      (def) => def.qualifiedName === 'operator bool() const',
    );
    if (!literal?.declarationRange || !conversion)
      throw new Error('expected both operator declarations');
    expect(cppMethodObject(conversion)).toMatchObject({ isConversionFunction: true });
    expect(cppMethodObject(literal)).toBeUndefined();
    populateCppUserDefinedConversions(parsed);
    expect(hasCppUserDefinedConversion('Token', 'bool')).toBe(true);
    expect(hasCppUserDefinedConversion('Token', 'int')).toBe(false);
  });

  it('accepts a qualified conversion-type-id without whitespace after operator', () => {
    const source = `struct T {};
struct Casts { operator bool() const; operator const char*() const; operator::T&() const; };`;
    const parsed = extractParsedFile(cppProvider, source, 'casts.cpp')!;
    populateCppUserDefinedConversions(parsed);
    expect(hasCppUserDefinedConversion('Casts', 'bool', value('bool'))).toBe(true);
    expect(hasCppUserDefinedConversion('Casts', 'char', constPointer('char'))).toBe(true);
    expect(hasCppUserDefinedConversion('Casts', '::T', lvalueRef('::T'))).toBe(true);
  });
});

describe('C++ qualification conversion through pointer levels ([conv.qual], g++ -std=c++20)', () => {
  const cls = (written: string) => classifyCppParameterType('int', '', `${written} p`);

  it('records the qualifiers of each pointer level, innermost first', () => {
    expect(cls('int* const*').cvLevels).toEqual(['none', 'const']);
    expect(cls('const int**').cvLevels).toEqual(['const', 'none']);
    expect(cls('int const * volatile *').cvLevels).toEqual(['const', 'volatile']);
    expect(cls('const int* const* const').cvLevels).toEqual(['const', 'const']);
    expect(cls('int* const* volatile* const').cvLevels).toEqual(['none', 'const', 'volatile']);
    expect(cls('int**&').cvLevels).toEqual(['none', 'none']);
    expect(cls('const int* volatile* const&&')).toMatchObject({
      cvLevels: ['const', 'volatile'],
      referenceKind: 'rvalue-ref',
      pointerCv: 'const',
    });
    // `cv` is unchanged, so `int* const*` and `const int**` still share it.
    expect(cls('int* const*').cv).toBe('const');
    expect(cls('const int**').cv).toBe('const');
  });

  it('deduces a nested argument through a reference to a multi-level pointer', () => {
    const written = 'Wrap<Wrap<T>>**&';
    const file = extractParsedFile(
      cppProvider,
      `template<class T> T make(${written});`,
      'deduction.cpp',
    );
    const make = file?.localDefs.find((d) => d.qualifiedName === 'make');
    if (!make) throw new Error('Missing make declaration');
    const param = classifyCppParameterType(written);
    expect(param).toEqual(make.parameterTypeClasses?.[0]);
    const deduce = (type: string) =>
      cppDeducedTemplateArgument(
        'T',
        { ...make, parameterTypeClasses: [param] },
        {
          arity: 1,
          argumentTypeClasses: [{ ...classifyCppParameterType(type), valueCategory: 'lvalue' }],
        },
      );
    expect(deduce('Wrap<Wrap<Widget>>**')).toBe('Widget');
    expect(deduce('const Wrap<Wrap<Widget>>**')).toBeNull();
    expect(deduce('Wrap<Wrap<Widget>>*')).toBeNull();
  });

  it('leaves the levels out for shapes without a multi-level pointer chain', () => {
    expect(cls('int*').cvLevels).toBeUndefined();
    expect(cls('int** a[]').cvLevels).toBeUndefined();
    expect(cls('int (**cb)(int)').cvLevels).toBeUndefined();
    expect(cls('std::map<int*, int*> *').cvLevels).toBeUndefined();
    expect(classifyCppParameterType('int', '** p', 'int** p = nullptr').cvLevels).toEqual([
      'none',
      'none',
    ]);
  });

  it('allows added qualifiers only when every level above is const', () => {
    const cost = (arg: string, param: string) =>
      cppConversionRank('int', 'int', cls(arg), cls(param));
    // g++ accepts these
    expect(cost('int**', 'int* const*')).toBe(0.25);
    expect(cost('int**', 'const int* const*')).toBe(0.5);
    expect(cost('int***', 'int* const* const*')).toBe(0.5);
    expect(cost('int***', 'int** const*')).toBe(0.25);
    expect(cost('int* const*', 'int* const*')).toBe(0);
    expect(cost('int* const*', 'const int* const*')).toBe(0.25);
    // g++ rejects these
    expect(cost('int**', 'const int**')).toBe(Infinity);
    expect(cost('int***', 'int* const**')).toBe(Infinity);
    expect(cost('const int* const*', 'int* const*')).toBe(Infinity);
    expect(cost('const int**', 'int**')).toBe(Infinity);
    expect(cost('int* const*', 'int**')).toBe(Infinity);
    expect(cost('int* const*', 'const int**')).toBe(Infinity);
  });

  it('falls back to the single qualifier when a class has no levels', () => {
    const noLevels = (c: ParameterTypeClass): ParameterTypeClass => ({ ...c, cvLevels: undefined });
    expect(
      cppConversionRank('int', 'int', noLevels(cls('int**')), noLevels(cls('const int**'))),
    ).toBe(Infinity);
    expect(cppConversionRank('int', 'int', cls('int**'), noLevels(cls('int* const*')))).toBe(
      Infinity,
    );
  });

  it('does not convert a pointer to a non-bool arithmetic type', () => {
    expect(cppConversionRank('int', 'double', pointer('int'), value('double'))).toBe(Infinity);
    expect(cppConversionRank('char', 'int', pointer('char'), value('int'))).toBe(Infinity);
    expect(cppConversionRank('int', 'bool', pointer('int'), value('bool'))).toBe(2);
  });

  it('picks the qualification-adjusted pointer over double, and nothing when g++ rejects it', () => {
    const toConstInner = mkDef('f:cpp', ['int'], [cls('int* const*')]);
    const toDouble = mkDef('f:double', ['double'], [value('double')]);
    const arg = { ...cls('int**'), valueCategory: 'lvalue' as const };
    expect(
      narrowOverloadCandidates([toConstInner, toDouble], 1, ['int'], {
        argumentTypeClasses: [arg],
        conversionRankFn: cppConversionRank,
      }).map((d) => d.nodeId),
    ).toEqual(['f:cpp']);
    const toBad = mkDef('f:bad', ['int'], [cls('const int**')]);
    expect(
      narrowOverloadCandidates([toBad, toDouble], 1, ['int'], {
        argumentTypeClasses: [arg],
        conversionRankFn: cppConversionRank,
      }).map((d) => d.nodeId),
    ).toEqual(['f:bad', 'f:double']);
  });
});

describe('C++ reference to a pointer prefers the least qualified pointer (g++ -std=c++20)', () => {
  const cls = (written: string) => classifyCppParameterType('int', '', `${written} p`);
  // g++ picks the first listed overload of every pair below for the given argument.
  const pick = (
    arg: string,
    params: readonly string[],
    category?: 'lvalue' | 'rvalue',
    pointerCv?: 'const',
  ): readonly string[] => {
    const defs = params.map((written, i) => mkDef(`f:${i}`, ['int'], [cls(written)]));
    const argClass = {
      ...cls(arg),
      ...(category === undefined ? {} : { valueCategory: category }),
      ...(pointerCv === undefined ? {} : { pointerCv }),
    };
    return narrowOverloadCandidates(defs, 1, ['int'], {
      argumentTypeClasses: [argClass],
      conversionRankFn: cppConversionRank,
    }).map((d) => d.nodeId);
  };

  it('ranks the exact pointer reference ahead of a reference to a const pointer', () => {
    expect(pick('int*', ['int*&', 'int* const&'], 'lvalue')).toEqual(['f:0']);
    expect(pick('const int*', ['const int*&', 'const int* const&'], 'lvalue')).toEqual(['f:0']);
    expect(pick('int*', ['int* const&', 'int* const volatile&'], 'lvalue')).toEqual(['f:0']);
    expect(pick('int*', ['int*&&', 'int* const&&'], 'rvalue')).toEqual(['f:0']);
  });

  it('keeps the reference to a const pointer when the argument is a const pointer', () => {
    // A declared `int* const` variable records the qualifier of the pointer itself.
    expect(pick('int*', ['int*&', 'int* const&'], 'lvalue', 'const')).toEqual(['f:1']);
  });

  it('does not guess between the two references when the value category is unknown', () => {
    expect(pick('int*', ['int*&', 'int* const&'])).toEqual(['f:0', 'f:1']);
  });
});

describe('C++ reference binding by value category (g++ -std=c++20)', () => {
  const rvalueRef = (base: string, cv: 'none' | 'const' = 'none'): ParameterTypeClass => ({
    base,
    cv,
    indirection: 'rvalue-ref',
    pointerDepth: 0,
  });
  const arg = (category?: 'lvalue' | 'rvalue'): ParameterTypeClass => ({
    ...value('int'),
    ...(category !== undefined ? { valueCategory: category } : {}),
  });
  const pick = (
    params: readonly ParameterTypeClass[],
    argClass: ParameterTypeClass,
  ): readonly string[] => {
    const defs = params.map((p, i) => mkDef(`f:${i}`, ['int'], [p]));
    return narrowOverloadCandidates(defs, 1, ['int'], {
      argumentTypeClasses: [argClass],
      conversionRankFn: cppConversionRank,
    }).map((d) => d.nodeId);
  };

  it('ranks reference parameters for an lvalue, an rvalue and an unknown argument', () => {
    expect(cppConversionRank('int', 'int', arg('rvalue'), lvalueRef('int'))).toBe(Infinity);
    expect(cppConversionRank('int', 'int', arg('lvalue'), lvalueRef('int'))).toBe(0);
    expect(cppConversionRank('int', 'int', arg(), lvalueRef('int'))).toBe(0.25);
    expect(cppConversionRank('int', 'int', arg('lvalue'), rvalueRef('int'))).toBe(Infinity);
    expect(cppConversionRank('int', 'int', arg('rvalue'), rvalueRef('int'))).toBe(0);
    expect(cppConversionRank('int', 'int', arg(), rvalueRef('int'))).toBe(0.25);
    // a named lvalue reference and a call returning one are lvalues
    expect(cppConversionRank('int', 'int', lvalueRef('int'), lvalueRef('int'))).toBe(0);
  });

  it('picks the overload g++ picks for r(int&)/r(const int&) and r(int&&)/r(const int&)', () => {
    expect(pick([lvalueRef('int'), constRef('int')], arg('rvalue'))).toEqual(['f:1']);
    expect(pick([lvalueRef('int'), constRef('int')], arg('lvalue'))).toEqual(['f:0']);
    expect(pick([rvalueRef('int'), constRef('int')], arg('rvalue'))).toEqual(['f:0']);
    expect(pick([rvalueRef('int'), constRef('int')], arg('lvalue'))).toEqual(['f:1']);
    expect(pick([rvalueRef('int', 'const'), constRef('int')], arg('rvalue'))).toEqual(['f:0']);
    expect(pick([rvalueRef('int', 'const'), constRef('int')], arg('lvalue'))).toEqual(['f:1']);
  });

  it.each([
    ['template<class T> int f(T&&);', true],
    ['template<class T> T f(T&&);', true],
    ['template<class T> int f(T&&, T&&);', false],
    ['template<class T, class U> int f(T&&);', false],
    ['template<class T> requires false int f(T&&);', false],
    ['template<class T> int f(T&&) requires false;', false],
    ['template<class T> typename T::missing f(T&&);', false],
  ] as const)('checks independent forwarding deduction for %s', (source, supported) => {
    const file = extractParsedFile(cppProvider, source, 'deduction.cpp');
    const parameter = file?.localDefs.find((d) => d.qualifiedName === 'f')
      ?.parameterTypeClasses?.[0];
    expect(parameter?.forwardingReference).toBe(true);
    expect(Boolean(parameter?.singleArgumentDeduction)).toBe(supported);
  });

  it('keeps the reference and cv of a forwarded lvalue but not of a temporary', () => {
    const file = extractParsedFile(cppProvider, 'template<class T> T make(T&&);', 'deduction.cpp');
    const make = file?.localDefs.find((d) => d.qualifiedName === 'make');
    if (!make) throw new Error('Missing make declaration');
    const deduce = (
      shape: ParameterTypeClass,
      valueCategory?: ParameterTypeClass['valueCategory'],
    ) =>
      cppDeducedTemplateArgument('T', make, {
        argumentTypes: [shape.base],
        argumentTypeClasses: [{ ...shape, valueCategory }],
      });
    expect(deduce(value('Widget'), 'lvalue')).toBe('Widget&');
    expect(deduce(constValue('Widget'), 'lvalue')).toBe('const Widget&');
    expect(deduce(pointer('Widget'), 'lvalue')).toBe('Widget*&');
    expect(deduce(lvalueRef('Widget'), 'lvalue')).toBe('Widget&');
    expect(deduce(value('Widget'), 'rvalue')).toBe('Widget');
    expect(deduce(value('Widget'))).toBeNull();
  });

  it('does not guess when the category is unknown', () => {
    expect(pick([lvalueRef('int'), constRef('int')], arg())).toEqual(['f:0', 'f:1']);
    expect(pick([rvalueRef('int'), constRef('int')], arg())).toEqual(['f:0', 'f:1']);
  });

  it('requires deduction evidence even when a class and a template parameter are both named T', () => {
    const source = { ...value('T'), valueCategory: 'lvalue' as const };
    const target: ParameterTypeClass = { ...rvalueRef('T'), forwardingReference: true };
    const argument = { ...source, singleArgumentDeduction: true as const };
    const parameter = { ...target, singleArgumentDeduction: true as const };
    expect(cppConversionRank('T', 'T', source, target)).toBeNaN();
    expect(cppConversionRank('T', 'T', argument, target)).toBeNaN();
    expect(cppConversionRank('T', 'T', source, parameter)).toBeNaN();
    expect(cppConversionRank('T', 'T', argument, parameter)).toBe(0);
    for (const indirection of ['lvalue-ref', 'rvalue-ref'] as const) {
      const namedReference = { ...argument, indirection };
      expect(cppConversionRank('T', 'T', namedReference, parameter)).toBe(0);
      expect(cppConversionRank('T', 'T', namedReference, target)).toBeNaN();
    }
  });

  it('forwards an external class without requiring a conversion registration', () => {
    clearCppUserDefinedConversions();
    const parameter: ParameterTypeClass = {
      ...rvalueRef('T'),
      forwardingReference: true,
      singleArgumentDeduction: true,
    };
    const external: ParameterTypeClass = { ...value('External'), singleArgumentDeduction: true };
    for (const valueCategory of ['lvalue', 'rvalue'] as const) {
      expect(cppConversionRank('External', 'T', { ...external, valueCategory }, parameter)).toBe(0);
    }
    expect(cppConversionRank('External', 'T', external, parameter)).toBeNaN();
    expect(
      cppConversionRank(
        'External',
        'T',
        { ...external, valueCategory: 'lvalue' },
        { ...rvalueRef('T'), forwardingReference: true },
      ),
    ).toBeNaN();
  });
});
