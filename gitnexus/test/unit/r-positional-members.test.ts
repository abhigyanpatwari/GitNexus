/**
 * R members listed by position: `setClass("A", representation(...))`,
 * `setRefClass("A", list(...))` and `R6Class("X", list(...))`. The member list is the argument R
 * binds to `representation`, `fields` and `public`; a later unnamed argument is another formal
 * (`prototype`, `private`) and is not read. Covers the formal selection, the field and method
 * extractors and the scope query, plus a cost guard for calls with many unnamed arguments.
 */
import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import R from '@eagleoutice/tree-sitter-r';
import { SupportedLanguages } from 'gitnexus-shared';
import { rPositionalMemberFormal } from '../../src/core/ingestion/languages/r/naming-argument.js';
import { emitRScopeCaptures } from '../../src/core/ingestion/languages/r/captures.js';
import { RFieldExtractor } from '../../src/core/ingestion/field-extractors/r.js';
import { rMethodExtractor } from '../../src/core/ingestion/method-extractors/r.js';
import type { FieldExtractorContext } from '../../src/core/ingestion/field-types.js';
import type { MethodExtractorContext } from '../../src/core/ingestion/method-types.js';
import { MAX_RATIO, measureScaling } from '../helpers/r-argument-scaling.js';

const parser = new Parser();
parser.setLanguage(R as Parameters<Parser['setLanguage']>[0]);
const parse = (source: string) => parser.parse(source, undefined, { bufferSize: 1 << 24 });

/** The formal each unnamed argument of the first call named `callee` carries, in order. */
function formals(source: string, callee: string): (string | null)[] {
  const call = parse(source)
    .rootNode.descendantsOfType('call')
    .find((c) => c.childForFieldName('function')?.text.endsWith(callee));
  expect(call).toBeDefined();
  const list = call?.childForFieldName('arguments');
  return (list?.namedChildren ?? [])
    .filter((a) => a.type === 'argument' && a.childForFieldName('name') === null)
    .map((a) => rPositionalMemberFormal(a));
}

describe('R positional member formal', () => {
  it('binds the second unnamed argument of each class-declaring call', () => {
    expect(formals('setClass("A", representation(x = "numeric"))', 'setClass')).toEqual([
      null,
      'representation',
    ]);
    expect(formals('setRefClass("A", list(x = "numeric"))', 'setRefClass')).toEqual([
      null,
      'fields',
    ]);
    expect(formals('X <- R6Class("X", list(a = 1))', 'R6Class')).toEqual([null, 'public']);
    expect(formals('X <- R6::R6Class("X", list(a = 1))', 'R6Class')).toEqual([null, 'public']);
  });

  it('does not bind the third and later unnamed arguments', () => {
    expect(formals('setClass("A", representation(x = 1), list(y = 1))', 'setClass')).toEqual([
      null,
      'representation',
      null,
    ]);
    expect(formals('X <- R6Class("X", list(a = 1), list(b = 1), list(c = 1))', 'R6Class')).toEqual([
      null,
      'public',
      null,
      null,
    ]);
  });

  it('shifts to the first unnamed argument when the class name is named', () => {
    expect(formals('setClass(Class = "A", representation(x = 1))', 'setClass')).toEqual([
      'representation',
    ]);
    expect(formals('R6Class(classname = "X", list(a = 1))', 'R6Class')).toEqual(['public']);
  });

  it('binds nothing when the named form is spelled', () => {
    expect(
      formals('setClass("A", representation = representation(x = 1), list(y = 1))', 'setClass'),
    ).toEqual([null, null]);
    expect(formals('X <- R6Class("X", public = list(a = 1), list(b = 1))', 'R6Class')).toEqual([
      null,
      null,
    ]);
  });

  it('binds a member list to the position an abbreviated name leaves free', () => {
    // `rep` abbreviates `representation` (named form, not read), so the list falls to `prototype`.
    expect(formals('setClass("A", rep = 1, list(y = 1))', 'setClass')).toEqual([null, null]);
    // `proto` abbreviates `prototype`, so the list is the second formal, `representation`.
    expect(formals('setClass("A", proto = 1, list(y = 1))', 'setClass')).toEqual([
      null,
      'representation',
    ]);
  });

  it('binds nothing when an abbreviation fits two formals', () => {
    expect(formals('setClass("A", p = 1, list(y = 1))', 'setClass')).toEqual([null, null]);
  });

  it('is null for other calls', () => {
    expect(formals('list("A", list(y = 1))', 'list')).toEqual([null, null]);
    expect(formals('setMethod("A", list(y = 1))', 'setMethod')).toEqual([null, null]);
  });
});

const fieldContext = {
  filePath: 'classes.R',
  language: SupportedLanguages.R,
} as unknown as FieldExtractorContext;
const methodContext = {
  filePath: 'classes.R',
  language: SupportedLanguages.R,
} as unknown as MethodExtractorContext;

function fieldsOf(source: string) {
  const root = parse(source).rootNode;
  const owner = new RFieldExtractor();
  for (const node of root.descendantsOfType(['call', 'binary_operator'])) {
    if (!owner.isTypeDeclaration(node)) continue;
    const extracted = owner.extract(node, fieldContext);
    return extracted === null
      ? null
      : { owner: extracted.ownerFqn, fields: extracted.fields.map((f) => f.name) };
  }
  return undefined;
}

function methodsOf(source: string) {
  const root = parse(source).rootNode;
  for (const node of root.descendantsOfType(['call', 'binary_operator'])) {
    if (!rMethodExtractor.isTypeDeclaration(node)) continue;
    const extracted = rMethodExtractor.extract(node, methodContext);
    return extracted === null
      ? null
      : { owner: extracted.ownerName, methods: extracted.methods.map((m) => m.name) };
  }
  return undefined;
}

describe('R field extractor: members by position', () => {
  it('reads the positional member list like the named one', () => {
    const named = fieldsOf(
      'setClass("A", representation = representation(x = "numeric", y = "character"))',
    );
    expect(fieldsOf('setClass("A", representation(x = "numeric", y = "character"))')).toEqual(
      named,
    );
    expect(named).toEqual({ owner: 'A', fields: ['x', 'y'] });
    expect(fieldsOf('setRefClass("A", list(x = "numeric"))')).toEqual({
      owner: 'A',
      fields: ['x'],
    });
    expect(fieldsOf('X <- R6Class("X", list(a = 1, f = function() 1))')).toEqual({
      owner: 'X',
      fields: ['a'],
    });
  });

  it('reads an unnamed character vector as RefClass fields, not as a superclass list', () => {
    expect(fieldsOf('setRefClass("A", c("p", "q"))')).toEqual({ owner: 'A', fields: ['p', 'q'] });
    expect(fieldsOf('setClass("A", c("p", "q"))')).toBeNull();
    expect(fieldsOf('setClass("A", representation("Base"))')).toBeNull();
  });

  it('reads nothing from an argument that is not the member list', () => {
    expect(fieldsOf('setClass("A", "numeric")')).toBeNull();
    expect(fieldsOf('setClass("A", representation(x = 1), list(y = 1))')).toEqual({
      owner: 'A',
      fields: ['x'],
    });
    expect(fieldsOf('X <- R6Class("X", list(a = 1), list(b = 1))')).toEqual({
      owner: 'X',
      fields: ['a'],
    });
    expect(fieldsOf('X <- R6Class("X", NULL, list(b = 1))')).toBeNull();
  });
});

describe('R method extractor: R6 methods by position', () => {
  it('reads the positional public list like the named one', () => {
    const named = methodsOf('X <- R6Class("X", public = list(a = function() 1, v = 1))');
    expect(methodsOf('X <- R6Class("X", list(a = function() 1, v = 1))')).toEqual(named);
    expect(named).toEqual({ owner: 'X', methods: ['a'] });
  });

  it('does not read the third positional list', () => {
    expect(methodsOf('X <- R6Class("X", list(v = 1), list(a = function() 1))')).toBeNull();
  });
});

/** The `@declaration.method` captures of the scope query (the methods it declares). */
function declaredMethods(source: string): string[] {
  return emitRScopeCaptures(source, 'fixture.R')
    .filter((m) => m['@declaration.method'] !== undefined)
    .map((m) => m['@declaration.name']?.text)
    .filter((t): t is string => t !== undefined);
}

describe('R scope query: R6 methods by position', () => {
  it('declares the methods of the positional public list', () => {
    expect(declaredMethods('X <- R6Class("X", list(a = function() 1))')).toEqual(['a']);
    expect(declaredMethods('X <- R6::R6Class("X", list(a = function() 1))')).toEqual(['a']);
    expect(declaredMethods('X <- R6Class(classname = "X", list(a = function() 1))')).toEqual(['a']);
  });

  it('declares nothing from a list R binds to another formal', () => {
    expect(declaredMethods('X <- R6Class("X", list(), list(a = function() 1))')).toEqual([]);
    expect(declaredMethods('X <- R6Class("X", public = list(), list(a = function() 1))')).toEqual(
      [],
    );
    expect(declaredMethods('X <- R6Class("X", lock = 1, list(), list(a = function() 1))')).toEqual(
      [],
    );
  });

  it('declares the named public list once', () => {
    expect(declaredMethods('X <- R6Class("X", public = list(a = function() 1))')).toEqual(['a']);
  });
});

describe('R positional members: cost is linear in the argument count', () => {
  const trailing = (n: number) =>
    Array.from({ length: n }, (_, k) => `list(m${k} = function() ${k})`).join(', ');
  const build = (n: number) => `X <- R6Class("X", list(first = function() 0), ${trailing(n)})`;
  const run = (source: string) => () => declaredMethods(source);

  it('many unnamed lists after the public list', () => {
    const { small, large, ratio } = measureScaling(run, build);
    expect(small).toEqual(['first']);
    expect(large).toEqual(['first']);
    expect(ratio).toBeLessThan(MAX_RATIO);
  }, 120_000);
});
