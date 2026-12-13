import path from 'node:path';
import assert from 'node:assert/strict';
import {
  beforeAll,
  describe,
  expect,
  it,
  FIXTURES,
  getNodesByLabel,
  getRelationships,
} from '../../../support/fixtures.js';
import type { SymbolDefinition } from 'gitnexus-shared';
import { runPipelineFromRepo } from '../../../../../dist/core/ingestion/pipeline.js';
import { csharpVariadicOverloads } from '../../../../../dist/core/ingestion/languages/csharp/variadic-overloads.js';
import { csharpConversionRank } from '../../../../../dist/core/ingestion/languages/csharp/extension-methods.js';
import { narrowOverloadCandidates } from '../../../../../dist/core/ingestion/scope-resolution/passes/overload-narrowing.js';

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
    ['Dynamic', 'Read'],
    ['Constrained', 'Choose'],
    ['Constrained', 'Read'],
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
  'receiver-aliases': [
    ['DynamicAlias', 'Read', 'Names.cs:T.Read#0'],
    ['EscapedAlias', 'Read', 'Names.cs:T.Read#0'],
    ['OtherAlias', 'Read', 'Names.cs:dynamic.Read#0'],
    ['PlainAlias', 'Read', 'Names.cs:T.Read#0'],
    ['Qualified', 'Read', 'Names.cs:dynamic.Read#0'],
    ['Unaliased', 'Read', 'Names.cs:T.Read#0'],
    ['Neighbor', 'Read', 'Names.cs:T.Read#0'],
  ],
  'invalid-receiver-alias': [['Wrong', 'Read']],
  'receiver-scope': [
    ['NamedDynamic', 'Read', 'Names.cs:dynamic.Read#0'],
    ['NamedType', 'Read', 'Names.cs:T.Read#0'],
    ['LateBound', 'Read'],
    ['Open', 'Read'],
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
  let outcomes: Awaited<ReturnType<typeof runPipelineFromRepo>>['resolutionOutcomes'];
  let callers: { name: string; path: string; start: number; end: number }[];
  beforeAll(async () => {
    const result = await runPipelineFromRepo(
      path.resolve(FIXTURES, '../csharp-member-params', fixture),
      () => {},
    );
    edges = getRelationships(result, 'CALLS');
    methods = getNodesByLabel(result, 'Method');
    outcomes = result.resolutionOutcomes;
    callers = [...result.graph.iterNodes()]
      .filter((node) => node.label === 'Method')
      .map(({ properties: { name, filePath, startLine, endLine } }) => {
        assert.ok(typeof startLine === 'number', name);
        assert.ok(typeof endLine === 'number', name);
        return { name, path: filePath, start: startLine + 1, end: endLine + 1 };
      });
  });
  it.each(expected)('%s calls %s', (caller, method, target) => {
    expect(methods).toContain(caller);
    expect(methods).toContain(method);
    const targets = edges.filter((e) => e.source === caller && e.target === method);
    expect(targets.map((e) => e.rel.targetId)).toEqual(target ? ['Method:' + target] : []);
    if (!target) {
      const ranges = callers.filter((node) => node.name === caller);
      expect(
        outcomes?.some(
          (outcome) =>
            outcome.kind === 'suppressed' &&
            outcome.name === method &&
            outcome.siteKind === 'call' &&
            ranges.some(
              ({ path, start, end }) =>
                outcome.filePath === path &&
                outcome.range.startLine >= start &&
                outcome.range.endLine <= end,
            ),
        ),
      ).toBe(true);
    }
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

it('ranks params elements and returns the unchanged declaration in both forms', () => {
  const methods = ['long[]', 'object[]'].map(
    (type) =>
      ({
        nodeId: 'Pick:' + type,
        parameterTypes: [type, 'params'],
        declaredParameterTypes: [type, 'params'],
      }) as SymbolDefinition,
  );
  const select = (...args: string[]) =>
    narrowOverloadCandidates(methods, args.length, args, {
      conversionRankFn: csharpConversionRank,
    });
  expect(select('int', 'int', 'int')).toEqual([methods[0]]);
  expect(select('int')[0]).toBe(methods[0]);
  expect(select('long[]')[0]).toBe(methods[0]);
  expect(select('string[]')).toEqual([methods[1]]);
  expect(select('')).toEqual(methods);
  expect(methods[0].declaredParameterTypes).toEqual(['long[]', 'params']);
});
