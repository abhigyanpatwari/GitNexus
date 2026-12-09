import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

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
  'python-concrete-slice-members',
  { 'Views.py': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('keeps element members off a concrete list slice until another subscript selects an element', () => {
  const graph = fixture();
  const reads = getRelationships(graph, 'ACCESSES');
  const calls = getRelationships(graph, 'CALLS');
  expect
    .soft(reads.some((edge) => edge.source === 'slice_field' && edge.target === 'score'))
    .toBe(false);
  expect
    .soft(reads.some((edge) => edge.source === 'slice_method' && edge.target === 'save'))
    .toBe(false);
  expect
    .soft(calls.some((edge) => edge.source === 'slice_builtin' && edge.target === 'count'))
    .toBe(false);
  expect
    .soft(reads.some((edge) => edge.source === 'repeated_slice' && edge.target === 'score'))
    .toBe(false);
  expect
    .soft(calls.some((edge) => edge.source === 'invalid_after_slice' && edge.target === 'save'))
    .toBe(false);
  const refused = graph.resolutionOutcomes
    ?.filter((outcome) => outcome.kind === 'suppressed' && outcome.name === 'save')
    .map((outcome) => outcome.range.startLine);
  expect.soft(refused).toEqual(expect.arrayContaining([23, 26, 29]));
  for (const name of ['bad_stride', 'bad_bound'])
    expect.soft(calls.some((edge) => edge.source === name && edge.target === 'save')).toBe(false);
  expect
    .soft(calls.some((edge) => edge.source === 'reverse_slice' && edge.target === 'save'))
    .toBe(true);
  expect(calls.some((edge) => edge.source === 'slice_then_element' && edge.target === 'save')).toBe(
    true,
  );
});
