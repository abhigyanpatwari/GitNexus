import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pythonProvider } from '../../../../src/core/ingestion/languages/python.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import {
  decodeReceiverChain,
  hasRejectedIndexOperand,
} from '../../../../src/core/ingestion/utils/receiver-chain-codec.js';
import { getRelationships, useFixture } from '../support/fixtures.js';
import { ordered } from '../support/ordered.mjs';

describe('Python generic subscript results', () => {
  const fixture = useFixture(
    'inline/generic-subscript-result',
    {
      'views.py': `class User:
    def save(self): pass
class Box[T]: pass

def standard(xs: list[User]): xs[0].save()
def missing(xs: "Missing[User]"): xs[0].save()
def unindexable(xs: Box[User]): xs[0].save()
`,
      'imports.py': `from __future__ import annotations
import ast
import typing as types
from typing import List as Rows
from ast import List
class Widget:
    def save(self): pass
def custom(xs: ast.List[Widget]): xs[0].save()
def unrelated(xs: List[Widget]): xs[0].save()
def standard_alias(xs: types.List[Widget]): xs[0].save()
def standard_named(xs: Rows[Widget]): xs[0].save()
`,
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('requires a known container or an indexer before dispatching on the type argument', () => {
    const calls = getRelationships(fixture(), 'CALLS');
    assert.deepEqual(
      ordered(calls.filter((edge) => edge.target === 'save').map((edge) => edge.source)),
      ['standard', 'standard_alias', 'standard_named'],
    );
  });
});

describe('Python iteration and subscripting', () => {
  const fixture = useFixture(
    'inline/iterable-subscript',
    {
      'views.py': `from collections.abc import Iterable, Iterator, Sequence, Generator
class User:
    def save(self): pass
def sequence(xs: Sequence[User]): xs[0].save()
def iterable(xs: Iterable[User]): xs[0].save()
def iterator(xs: Iterator[User]): xs[0].save()
def unique(xs: set[User]): xs[0].save()
def generated(xs: Generator[User]): xs[0].save()
`,
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('only follows the indexed element of a sequence', () => {
    const calls = getRelationships(fixture(), 'CALLS');
    assert.deepEqual(
      calls.filter((edge) => edge.target === 'save').map((edge) => edge.source),
      ['sequence'],
    );
  });
});

describe('Python slices of concrete collections', () => {
  const source = `class User:
    score: int = 73
    def save(self): return self.score
    def count(self, value): return -1

def slice_field():
    xs: list[User] = [User()]
    return xs[:].score
def slice_method():
    xs: list[User] = [User()]
    return xs[:].save
def slice_builtin():
    xs: list[User] = [User()]
    return xs[:].count(None)
def slice_then_element():
    xs: list[User] = [User()]
    return xs[:][0].save()
def repeated_slice():
    xs: list[User] = [User()]
    return xs[:][:].score
def invalid_after_slice():
    xs: tuple[User] = (User(),)
    return xs[:][lambda: 0].save()
def bad_stride():
    xs: list[User] = [User()]
    return xs[::False][0].save()
def bad_bound():
    xs: list[User] = [User()]
    return xs[:1.5][0].save()
def reverse_slice():
    xs: list[User] = [User()]
    return xs[None:None:-1][0].save()
`;
  const fixture = useFixture(
    'inline/concrete-slice-members',
    { 'Views.py': source },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('keeps element members off a concrete list slice until another subscript selects an element', () => {
    const graph = fixture();
    const reads = getRelationships(graph, 'ACCESSES');
    const calls = getRelationships(graph, 'CALLS');
    for (const [caller, field] of [
      ['slice_field', 'score'],
      ['slice_method', 'save'],
      ['repeated_slice', 'score'],
    ]) {
      assert.ok(!reads.some((edge) => edge.source === caller && edge.target === field), caller);
    }
    assert.ok(!calls.some((edge) => edge.source === 'slice_builtin' && edge.target === 'count'));
    const refused = graph.resolutionOutcomes?.flatMap((outcome) =>
      outcome.kind === 'suppressed' && outcome.name === 'save' ? [outcome.range.startLine] : [],
    );
    const saves = new Set(
      calls.filter((edge) => edge.target === 'save').map((edge) => edge.source),
    );
    for (const [caller, line] of [
      ['invalid_after_slice', 23],
      ['bad_stride', 26],
      ['bad_bound', 29],
    ] as const) {
      assert.ok(!saves.has(caller), caller);
      assert.ok(refused?.includes(line), caller);
    }
    assert.ok(saves.has('reverse_slice'));
    assert.ok(saves.has('slice_then_element'));
  });
});

describe('Python declared subscript operands', () => {
  const keys = `from enum import Enum, IntEnum
class Kind(Enum): value=0
class IntegerKind(IntEnum): value=0
import enum
class Qualified(enum.Enum): value=0
import enum as kinds
class Aliased(kinds.Enum): value=0
class QualifiedInt(kinds.IntEnum): value=0
class Replacement: Enum=IntEnum
kinds = Replacement
class Rebound(kinds.Enum): value=0
class Key: pass
class Mutable: pass
class Index:
    def __index__(self): return 0

def idx(): return 0
`;
  const views = `from keys import Kind, IntegerKind, Qualified, Aliased, QualifiedInt, Rebound, Key, Mutable, Index, idx
class User:
    def save(self): return 'User.save'
class Other:
    def save(self): return 'Other.save'

def wrong_function():
    xs:list[User]=[User()]
    return xs[idx].save()
def wrong_enum():
    xs:list[User]=[User()]
    return xs[Kind.value].save()
def wrong_qualified():
    xs:list[User]=[User()]
    return xs[Qualified.value].save()
def wrong_aliased():
    xs:list[User]=[User()]
    return xs[Aliased.value].save()
def good_qualified_integer():
    xs:list[User]=[User()]
    return xs[QualifiedInt.value].save()
def good_rebound():
    xs:list[User]=[User()]
    return xs[Rebound.value].save()
def wrong_constructed():
    key=Key()
    xs:list[User]=[User()]
    return xs[key].save()
def good_function(idx=0):
    xs:list[User]=[User()]
    return xs[idx].save()
def good_enum():
    xs:list[User]=[User()]
    return xs[IntegerKind.value].save()
def good_constructed():
    key=Index()
    xs:list[User]=[User()]
    return xs[key].save()
def good_mutation():
    Mutable.__index__=lambda self:0
    key=Mutable()
    xs:list[User]=[User()]
    return xs[key].save()
`;
  const fixture = useFixture(
    'inline/index-declared-values',
    { 'views.py': views, 'keys.py': keys },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('checks the imported operand declaration at the concrete list subscript', () => {
    const graph = fixture();
    const calls = getRelationships(graph, 'CALLS');
    const saves = calls.filter((edge) => edge.target === 'save');
    assert.ok(!calls.some((edge) => edge.source === 'good_mutation' && edge.target === 'Mutable'));
    const lines = views.split('\n');
    for (const name of [
      'wrong_function',
      'wrong_enum',
      'wrong_qualified',
      'wrong_aliased',
      'wrong_constructed',
    ]) {
      assert.ok(!saves.some((edge) => edge.source === name), name);
      const line = lines.findIndex((text) => text.includes('def ' + name));
      const call = lines.findIndex((text, i) => i > line && text.includes('.save()')) + 1;
      assert.ok(
        graph.resolutionOutcomes?.some(
          (o) => o.kind === 'suppressed' && o.name === 'save' && o.range.startLine === call,
        ),
        name,
      );
    }
    for (const name of [
      'good_function',
      'good_enum',
      'good_qualified_integer',
      'good_rebound',
      'good_constructed',
      'good_mutation',
    ]) {
      assert.ok(
        saves.some((edge) => edge.source === name),
        name,
      );
    }
  });
});

describe('Python constructor-initialized containers', () => {
  const source = `class User:
 def save(self): return 'User.save'
class Other:
 def save(self): return 'Other.save'
class Custom(list):
 def __getitem__(self,k): return User()
class Holder:
 values:list[User]
 def __init__(self): self.values=[User()]
 def get(self)->list[User]: return self.values
class MapHolder:
 def __init__(self): self.values={0:User()}
 def get(self): return self.values
class Alternate:
 def __init__(self): self.values=Custom()
 def get(self): return self.values
def wrong_field():
 h=Holder()
 return h.values['x'].save()
def wrong_result():
 h=Holder()
 return h.get()[lambda:0].save()
def wrong_map():
 h=MapHolder()
 return h.get()[[]].save()
def good_result():
 h=Holder()
 return h.get()[0].save()
def good_custom():
 h=Alternate()
 return h.values['x'].save()
def good_shadow(Holder=Alternate):
 h=Holder()
 return h.get()['x'].save()
`;
  const fixture = useFixture(
    'inline/index-initialized-fields',
    { 'views.py': source },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('refuses keys on the concrete display initialized by the local constructor', () => {
    const graph = fixture();
    const saves = getRelationships(graph, 'CALLS').filter((edge) => edge.target === 'save');
    const lines = source.split('\n');
    const callLine = (name: string) => lines.findIndex((text) => text.includes('def ' + name)) + 3;
    for (const name of ['wrong_field', 'wrong_result', 'wrong_map']) {
      assert.ok(!saves.some((edge) => edge.source === name), name);
      assert.ok(
        graph.resolutionOutcomes?.some(
          (o) =>
            o.kind === 'suppressed' && o.name === 'save' && o.range.startLine === callLine(name),
        ),
        name,
      );
    }
    assert.ok(saves.some((edge) => edge.source === 'good_result'));
    assert.ok(!getRelationships(graph, 'CALLS').some((edge) => edge.source === 'good_shadow'));
    for (const [name, line] of [
      ['save', 31],
      ['get', 34],
      ['save', 34],
    ] as const) {
      assert.ok(
        graph.resolutionOutcomes?.some(
          (outcome) =>
            outcome.kind === 'suppressed' &&
            outcome.reason === 'receiver-unresolved' &&
            outcome.name === name &&
            outcome.range.startLine === line,
        ),
        `${name} at line ${line}`,
      );
    }
    const sites = extractParsedFile(pythonProvider, source, 'views.py')?.referenceSites;
    for (const name of ['good_custom', 'good_shadow']) {
      const site = sites?.find((s) => s.name === 'save' && s.atRange.startLine === callLine(name));
      const chain = decodeReceiverChain(site?.receiverChain);
      assert.ok(chain, name);
      assert.equal(hasRejectedIndexOperand(chain), false, name);
    }
  });
});
