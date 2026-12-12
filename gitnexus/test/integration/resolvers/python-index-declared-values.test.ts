import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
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
  'python-index-declared-values',
  { 'views.py': views, 'keys.py': keys },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('checks the imported operand declaration at the concrete list subscript', () => {
  const g = fixture();
  const saves = getRelationships(g, 'CALLS').filter((e) => e.target === 'save');
  for (const name of [
    'wrong_function',
    'wrong_enum',
    'wrong_qualified',
    'wrong_aliased',
    'wrong_constructed',
  ]) {
    expect(
      saves.some((e) => e.source === name),
      name,
    ).toBe(false);
    const line = views.split('\n').findIndex((s) => s.includes('def ' + name));
    const call = views.split('\n').findIndex((s, i) => i > line && s.includes('.save()')) + 1;
    expect(
      g.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'save' && o.range.startLine === call,
      ),
      name,
    ).toBe(true);
  }
  for (const name of [
    'good_function',
    'good_enum',
    'good_qualified_integer',
    'good_rebound',
    'good_constructed',
    'good_mutation',
  ])
    expect(
      saves.some((e) => e.source === name),
      name,
    ).toBe(true);
});
