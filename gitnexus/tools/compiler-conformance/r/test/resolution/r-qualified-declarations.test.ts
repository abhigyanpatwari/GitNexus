/**
 * R: `methods::setClass(...)`, `methods::setRefClass(...)`, `methods::setGeneric(...)`,
 * `methods::setMethod(...)` and `base::library(...)` / `base::require(...)` do what the bare calls
 * do. An unambiguous abbreviation of a formal (`Cla = "A"`, `sig = "A"`) names the formal; an
 * ambiguous one binds nothing. A function of another package that is called `setClass` is not the
 * methods one.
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

beforeAll(() => stubEnv('GITNEXUS_WORKER_READY_TIMEOUT_MS', '60000'));
afterAll(() => restoreEnv());

describe('R qualified declarations and abbreviated formals', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'r-qualified-declarations'), () => {});
  }, 60000);

  const names = (label: string): string[] => {
    const found: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === label && n.properties.filePath === 'scripts/classes.R') {
        found.push(String(n.properties.name));
      }
    });
    return found.sort();
  };

  const owned = (type: 'HAS_METHOD' | 'HAS_PROPERTY'): string[] =>
    getRelationships(result, type)
      .map((e) => `${e.source}->${e.target}`)
      .sort();

  it('declares a qualified class like the bare one, abbreviations included', () => {
    expect(names('Class')).toEqual(['AbbrevS4', 'BareRef', 'BareS4', 'QualRef', 'QualS4']);
  });

  it('gives a qualified class the properties and methods of its bare twin', () => {
    expect(owned('HAS_PROPERTY')).toEqual([
      'AbbrevS4->y',
      'BareRef->a',
      'BareS4->x',
      'QualRef->a',
      'QualS4->x',
    ]);
    expect(owned('HAS_METHOD')).toEqual([
      'AbbrevS4->area',
      'BareRef->go',
      'BareS4->area',
      'QualRef->go',
      'QualS4->perimeter',
    ]);
  });

  it('declares a qualified generic like the bare one', () => {
    expect(names('Function')).toEqual(['area', 'perimeter']);
  });

  it('declares no class from an ambiguous abbreviation', () => {
    expect(names('Class')).not.toContain('AmbiguousS4');
  });

  it('does not read mypkg::setClass as the methods constructor', () => {
    const classes: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Class') classes.push(String(n.properties.name));
    });
    expect(classes).not.toContain('NotAClass');
    expect(
      getRelationships(result, 'CALLS')
        .filter((e) => e.source === 'use_own')
        .map((e) => `${e.targetFilePath}:${e.rel.reason}`),
    ).toEqual(['mypkg/R/own.R:import-resolved']);
  });

  it('imports the package of base::library and base::require like library', () => {
    const edges = (source: string) =>
      getRelationships(result, 'CALLS')
        .filter((e) => e.source === source)
        .map((e) => `${e.targetFilePath}:${e.rel.reason}:${e.rel.confidence}`);
    expect(edges('call_bare')).toEqual(['pkgk/R/k.R:import-resolved:0.85']);
    expect(edges('call_base_library')).toEqual(edges('call_bare'));
    expect(edges('call_base_require')).toEqual(edges('call_bare'));
  });
});
