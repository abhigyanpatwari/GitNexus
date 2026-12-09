import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { SymbolDefinition } from 'gitnexus-shared';
import { runPipelineFromRepo } from '../../../src/core/ingestion/pipeline.js';
import { csharpVariadicOverloads } from '../../../src/core/ingestion/languages/csharp/variadic-overloads.js';
import { FIXTURES, getNodesByLabel, getRelationships } from './helpers.js';

type Call = readonly [caller: string, method: string, target?: string];

const calls: Record<string, Call[]> = {
  valid: [
    ['ConstantName', 'Choose', 'Calls.cs:Calls.Choose#1~string'],
    ['ConstantInt', 'Number', 'Calls.cs:Calls.Number#1~byte'],
    ['ReadonlyInt', 'Number', 'Calls.cs:Calls.Number#1~double'],
    ...[
      'NoArgs',
      'One',
      'Expanded',
      'Normal',
      'OptionalPrefix',
      'OmittedPrefix',
      'NestedNullable',
      'NestedNull',
      'NestedNumbers',
      'NestedJagged',
      'BoxedArray',
      'Object',
      'Interface',
    ].map((caller): Call => [caller, 'Choose', 'Calls.cs:Calls.Choose#1~string']),
    ['Dynamic', 'Choose'],
    ['Constrained', 'Choose'],
    ['Span', 'Choose', 'Calls.cs:Calls.Choose#1~string'],
    ['Span', 'SpanItems', 'Calls.cs:Source.SpanItems'],
    ['Object', 'Objects', 'Calls.cs:Source.Objects'],
    ['NullableNumbers', 'Many', 'Calls.cs:Calls.Many'],
    ['NullableNormal', 'Many', 'Calls.cs:Calls.Many'],
    ['NullableZero', 'Many', 'Calls.cs:Calls.Many'],
    ['LiftedNumbers', 'Tail', 'Calls.cs:Calls.Tail'],
    ...['Closed', 'Constructed', 'Qualified', 'AliasMatch', 'ConstructedAlias'].map(
      (caller): Call => [caller, 'Pick', 'Catalogue.cs:Api.Pick#1~List<T>'],
    ),
    ...[
      'ConstraintList',
      'MethodShadow',
      'OpenMethod',
      'TypeShadow',
      'Distinct',
      'AliasDistinct',
      'ConstructedDistinct',
    ].map((caller): Call => [caller, 'Pick', 'Catalogue.cs:Api.Pick#1~object']),
  ],
  extension: ['Expanded', 'Normal', 'Zero', 'NamedArray', 'NamedScalar'].map((caller) => [
    caller,
    'Spread',
    'Arrays.cs:Extensions.Spread',
  ]),
  'bad-extension': [
    ['Duplicate', 'Spread'],
    ['AfterNamed', 'Spread'],
    ['Incompatible', 'Spread'],
  ],
  span: [
    'Zero',
    'Expanded',
    'Normal',
    'Array',
    'Null',
    'Mutable',
    'SpanReadOnly',
    'ExpandedMutable',
  ].map((caller) => [caller, 'Select', 'Spans.cs:Pass.Select#1~string']),
  'span-bad': [
    ['Text', 'Select'],
    ['Text', 'Numbers'],
    ['WrongElement', 'Select'],
    ['WrongElement', 'Numbers'],
  ],
  'number-member': [
    ['Literal', 'Choose', 'Numbers.cs:Nested.Choose#1~string'],
    ['Literal', 'Inner', 'Numbers.cs:Receiver.Inner#1'],
    ['Variable', 'Inner', 'Numbers.cs:Extensions.Inner#2'],
    ['OutOfRange', 'Inner', 'Numbers.cs:Extensions.Inner#2'],
    ['Variable', 'Choose'],
    ['OutOfRange', 'Choose'],
  ],
  'bad-number-member': [
    ['Variable', 'Choose'],
    ['VariableLong', 'Choose'],
    ['Variable', 'Wide'],
    ['VariableLong', 'Wide'],
  ],
  negative: [
    ['InstanceConst', 'Choose'],
    ['Incompatible', 'Choose'],
    ['MissingPrefix', 'Choose'],
    ['ArrayType', 'Choose'],
    ['Incompatible', 'Word'],
    ['MissingPrefix', 'Prefix'],
    ['ArrayType', 'Word'],
  ],
};

describe.each(Object.entries(calls))('C# %s member and list arguments', (fixture, expected) => {
  let edges: ReturnType<typeof getRelationships>;
  let methods: string[];
  beforeAll(async () => {
    const result = await runPipelineFromRepo(
      path.resolve(FIXTURES, '../csharp-member-params', fixture),
      () => {},
    );
    edges = getRelationships(result, 'CALLS');
    methods = getNodesByLabel(result, 'Method');
  });
  it.each(expected)('%s calls %s', (caller, method, target) => {
    expect(methods).toContain(caller);
    expect(methods).toContain(method);
    const targets = edges.filter((e) => e.source === caller && e.target === method);
    expect(targets.map((e) => e.rel.targetId)).toEqual(target ? ['Method:' + target] : []);
  });
});

it('expands a nullable params array while preserving its nullable elements', () => {
  const declaration = {
    parameterTypes: ['int?[]?', 'params'],
    declaredParameterTypes: ['int?[]?', 'params'],
  } as SymbolDefinition;
  const [expanded] = csharpVariadicOverloads([declaration], ['int', 'int']);
  expect(expanded.declaredParameterTypes).toEqual(['int?', 'int?']);
  const [normal] = csharpVariadicOverloads([declaration], ['int?[]']);
  expect(normal.declaredParameterTypes).toEqual(['int?[]']);
  const [empty] = csharpVariadicOverloads([declaration], []);
  expect(empty.declaredParameterTypes).toEqual([]);
});
