/**
 * R: the member list of a class declaration may be passed by position.
 * `setClass("A", representation(...))`, `setRefClass("A", list(...))` and
 * `R6Class("X", list(...))` bind it to `representation`, `fields` and `public`, and give the
 * members the named forms give. A positional argument that is not a list-like call, or that R
 * binds to another formal, adds nothing.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  stubEnv,
  restoreEnv,
  FIXTURES,
  getRelationships,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'path';

// Cold worker-pool startups otherwise flake against the 5s default ready budget
// on a loaded runner, failing for reasons unrelated to R parsing or resolution.
// Safe under `pool: 'forks'`: the env stub is process-global, but each file gets its own process.
beforeAll(() => stubEnv('GITNEXUS_WORKER_READY_TIMEOUT_MS', '60000'));
afterAll(() => restoreEnv());

describe('R members listed by position', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'r-positional-members'), () => {});
  }, 60000);

  const owned = (type: 'HAS_METHOD' | 'HAS_PROPERTY'): string[] =>
    getRelationships(result, type)
      .map((e) => `${e.source}->${e.target}`)
      .sort();

  it('gives a positional class the properties its named twin has', () => {
    const properties = owned('HAS_PROPERTY');
    for (const [positional, named] of [
      ['PosS4', 'NamS4'],
      ['PosRef', 'NamRef'],
      ['PosR6', 'NamR6'],
    ] as const) {
      const members = (cls: string) =>
        properties.filter((p) => p.startsWith(`${cls}->`)).map((p) => p.split('->')[1]);
      expect(members(positional), positional).not.toEqual([]);
      expect(members(positional), positional).toEqual(members(named));
    }
  });

  it('lists every property by position, and nothing else', () => {
    expect(owned('HAS_PROPERTY')).toEqual([
      'BareR6->total',
      'Mixed->own',
      'NamR6->count',
      'NamRef->a',
      'NamRef->b',
      'NamS4->x',
      'NamS4->y',
      'PosR6->count',
      'PosRef->a',
      'PosRef->b',
      'PosS4->x',
      'PosS4->y',
      'ShiftS4->z',
      'ThirdArg->kept',
      'VecRef->p',
      'VecRef->q',
    ]);
  });

  it('gives a positional R6 class the methods its named twin has', () => {
    expect(owned('HAS_METHOD')).toEqual([
      'BareR6->bump',
      'BareR6->step',
      'Mixed->hidden',
      'NamR6->add',
      'NamR6->helper',
      'PosR6->add',
      'PosR6->helper',
    ]);
  });

  it('types self in a positional R6 method as its class', () => {
    const calls = getRelationships(result, 'CALLS')
      .map((e) => `${e.source}->${e.target}`)
      .sort();
    expect(calls).toEqual(['add->helper', 'add->helper', 'bump->step']);
  });
});
