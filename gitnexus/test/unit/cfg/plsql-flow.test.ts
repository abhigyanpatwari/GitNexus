import { beforeAll, describe, expect, it } from 'vitest';
import { createKnowledgeGraph } from '../../../src/core/graph/graph.js';
import { reachableBlocks } from '../../../src/core/ingestion/cfg/cfg-builder.js';
import type { FunctionCfg } from '../../../src/core/ingestion/cfg/types.js';
import { plsqlProvider } from '../../../src/core/ingestion/languages/plsql.js';
import { processPlSql } from '../../../src/core/ingestion/plsql-processor.js';
import {
  loadPlSqlParser,
  plsqlFactsForFile,
  resetPlSqlFactsStore,
} from '../../../src/core/ingestion/plsql/facts-store.js';

// The parser loads lazily (the phase awaits it); tests calling the hook directly preload it.
beforeAll(loadPlSqlParser);

const collect = (source: string, cap = 0, filePath = 'demo.sql') =>
  plsqlProvider.collectSourceCfgs!(source, filePath, cap);

/** The CFG of a standalone procedure whose body is `statements`. */
const flowOf = (statements: string): FunctionCfg => {
  const { cfgs, skipped } = collect(
    `CREATE OR REPLACE PROCEDURE p(x IN NUMBER) IS\n  v NUMBER;\nBEGIN\n${statements}\nEND p;\n/\n`,
  );
  expect(skipped).toEqual({ tooManyLines: 0, tooDeeplyNested: 0, buildError: 0 });
  expect(cfgs).toHaveLength(1);
  return cfgs[0]!;
};

/** `source text -> target text: kind`, with ENTRY/EXIT for the synthetic blocks. */
const edgesOf = (cfg: FunctionCfg): string[] => {
  const name = (index: number) =>
    index === cfg.entryIndex ? 'ENTRY' : index === cfg.exitIndex ? 'EXIT' : cfg.blocks[index]!.text;
  return cfg.edges.map((e) => `${name(e.from)} -> ${name(e.to)}: ${e.kind}`);
};

describe('PL/SQL control-flow graphs', () => {
  it('coalesces straight-line statements into one block', () => {
    const cfg = flowOf('  v := 1;\n  v := v + x;\n  NULL;');
    expect(cfg.blocks.filter((b) => b.kind === 'normal')).toMatchObject([
      { startLine: 4, endLine: 6, text: 'v := 1\nv := v + x\nNULL' },
    ]);
    expect(edgesOf(cfg)).toEqual([
      'ENTRY -> v := 1\nv := v + x\nNULL: seq',
      'v := 1\nv := v + x\nNULL -> EXIT: seq',
    ]);
  });

  it('branches IF / ELSIF / ELSE and joins after END IF', () => {
    const cfg = flowOf(
      '  IF x > 0 THEN\n    v := 1;\n  ELSIF x < 0 THEN\n    v := 2;\n  ELSE\n    v := 3;\n  END IF;\n  v := 4;',
    );
    expect(edgesOf(cfg)).toEqual([
      'ENTRY -> IF x > 0 THEN: seq',
      'IF x > 0 THEN -> v := 1: cond-true',
      'IF x > 0 THEN -> ELSIF x < 0 THEN: cond-false',
      'ELSIF x < 0 THEN -> v := 2: cond-true',
      'ELSIF x < 0 THEN -> v := 3: cond-false',
      'v := 1 -> v := 4: seq',
      'v := 2 -> v := 4: seq',
      'v := 3 -> v := 4: seq',
      'v := 4 -> EXIT: seq',
    ]);
  });

  it('lets an IF without ELSE fall through on the false leg', () => {
    const cfg = flowOf('  IF x > 0 THEN\n    RETURN;\n  END IF;\n  v := 1;');
    expect(edgesOf(cfg)).toEqual([
      'ENTRY -> IF x > 0 THEN: seq',
      'IF x > 0 THEN -> RETURN: cond-true',
      'RETURN -> EXIT: return',
      'IF x > 0 THEN -> v := 1: cond-false',
      'v := 1 -> EXIT: seq',
    ]);
  });

  it('gives WHILE and FOR loops a conditional header and an END LOOP latch', () => {
    const cfg = flowOf(
      '  WHILE v < 3 LOOP\n    v := v + 1;\n  END LOOP;\n  FOR i IN 1 .. x LOOP\n    NULL;\n  END LOOP;',
    );
    expect(edgesOf(cfg)).toEqual([
      'ENTRY -> WHILE v < 3 LOOP: seq',
      'WHILE v < 3 LOOP -> v := v + 1: cond-true',
      'v := v + 1 -> END LOOP: seq',
      'END LOOP -> WHILE v < 3 LOOP: loop-back',
      'WHILE v < 3 LOOP -> FOR i IN 1 .. x LOOP: cond-false',
      'FOR i IN 1 .. x LOOP -> NULL: cond-true',
      'NULL -> END LOOP: seq',
      'END LOOP -> FOR i IN 1 .. x LOOP: loop-back',
      'FOR i IN 1 .. x LOOP -> EXIT: cond-false',
    ]);
  });

  it('leaves a basic LOOP only through EXIT, and routes CONTINUE to the header', () => {
    const cfg = flowOf(
      '  LOOP\n    v := v + 1;\n    CONTINUE WHEN v = 2;\n    EXIT WHEN v > 5;\n  END LOOP;\n  v := 0;',
    );
    expect(edgesOf(cfg)).toEqual([
      'ENTRY -> LOOP: seq',
      'LOOP -> v := v + 1\nCONTINUE WHEN v = 2: seq',
      'v := v + 1\nCONTINUE WHEN v = 2 -> LOOP: continue',
      'v := v + 1\nCONTINUE WHEN v = 2 -> EXIT WHEN v > 5: cond-false',
      'EXIT WHEN v > 5 -> END LOOP: cond-false',
      'END LOOP -> LOOP: loop-back',
      'EXIT WHEN v > 5 -> v := 0: break',
      'v := 0 -> EXIT: seq',
    ]);
  });

  it('resolves a labelled EXIT against the named outer loop', () => {
    const cfg = flowOf(
      '  <<outer>>\n  LOOP\n    LOOP\n      EXIT outer;\n    END LOOP;\n  END LOOP outer;\n  v := 0;',
    );
    expect(edgesOf(cfg)).toContain('EXIT outer -> v := 0: break');
    // The inner loop has no exit of its own, so its latch is unreachable.
    const reachable = reachableBlocks(cfg);
    const latches = cfg.blocks.filter((b) => b.text.startsWith('END LOOP'));
    expect(latches.map((b) => reachable.has(b.index))).toEqual([false, false]);
  });

  it('dispatches a simple CASE to every arm and raises when no ELSE matches', () => {
    const cfg = flowOf('  CASE x\n    WHEN 1 THEN v := 1;\n    WHEN 2 THEN v := 2;\n  END CASE;');
    expect(edgesOf(cfg)).toEqual([
      'ENTRY -> CASE x: seq',
      'CASE x -> WHEN 1 THEN: switch-case',
      'WHEN 1 THEN -> v := 1: seq',
      'CASE x -> WHEN 2 THEN: switch-case',
      'WHEN 2 THEN -> v := 2: seq',
      'CASE x -> EXIT: throw',
      'v := 1 -> EXIT: seq',
      'v := 2 -> EXIT: seq',
    ]);
  });

  it('tests the arms of a searched CASE in order', () => {
    const cfg = flowOf(
      '  CASE\n    WHEN x > 0 THEN v := 1;\n    WHEN x < 0 THEN v := 2;\n    ELSE v := 3;\n  END CASE;',
    );
    expect(edgesOf(cfg)).toEqual([
      'ENTRY -> CASE: seq',
      'CASE -> WHEN x > 0 THEN: seq',
      'WHEN x > 0 THEN -> v := 1: cond-true',
      'WHEN x > 0 THEN -> WHEN x < 0 THEN: cond-false',
      'WHEN x < 0 THEN -> v := 2: cond-true',
      'WHEN x < 0 THEN -> v := 3: cond-false',
      'v := 1 -> EXIT: seq',
      'v := 2 -> EXIT: seq',
      'v := 3 -> EXIT: seq',
    ]);
  });

  it('resolves GOTO forwards and backwards, and sends an unknown label to EXIT', () => {
    const cfg = flowOf(
      '  <<again>>\n  v := v + 1;\n  IF v < 3 THEN\n    GOTO again;\n  END IF;\n  IF v = 3 THEN\n    GOTO done;\n  END IF;\n  GOTO nowhere;\n  <<done>>\n  NULL;',
    );
    const edges = edgesOf(cfg);
    expect(edges).toContain('GOTO again -> v := v + 1\nIF v < 3 THEN: seq');
    expect(edges).toContain('GOTO done -> NULL: seq');
    expect(edges).toContain('GOTO nowhere -> EXIT: seq');
  });

  it('routes RAISE and every protected block to the handlers of the enclosing block', () => {
    const cfg = flowOf(
      '  BEGIN\n    v := 1;\n    RAISE no_data_found;\n  EXCEPTION\n    WHEN no_data_found THEN\n      v := 2;\n  END;\n  v := 3;',
    );
    expect(edgesOf(cfg)).toEqual([
      'ENTRY -> v := 1\nRAISE no_data_found: seq',
      'v := 1\nRAISE no_data_found -> EXCEPTION: throw',
      'EXCEPTION -> WHEN no_data_found THEN: switch-case',
      'WHEN no_data_found THEN -> v := 2: seq',
      // No WHEN OTHERS: an exception no handler names leaves the subprogram.
      'EXCEPTION -> EXIT: throw',
      'v := 2 -> v := 3: seq',
      'v := 3 -> EXIT: seq',
    ]);
    expect(cfg.blocks.find((b) => b.text === 'EXCEPTION')).toMatchObject({
      startLine: 7,
      endLine: 7,
    });
  });

  it('keeps handlers outside their own region: a re-raise goes to the outer handlers', () => {
    const cfg = flowOf(
      '  BEGIN\n    v := 1;\n  EXCEPTION\n    WHEN OTHERS THEN\n      RAISE;\n  END;\nEXCEPTION\n  WHEN OTHERS THEN\n    v := 9;',
    );
    const edges = edgesOf(cfg);
    const dispatch = cfg.blocks.filter((b) => b.text === 'EXCEPTION');
    expect(dispatch).toHaveLength(2);
    const [outer, inner] = dispatch.map((b) => b.index);
    const edge = (from: number, to: number, kind: string) =>
      cfg.edges.some((e) => e.from === from && e.to === to && e.kind === kind);
    const reraise = cfg.blocks.find((b) => b.text === 'RAISE')!.index;
    expect(edge(reraise, outer!, 'throw')).toBe(true);
    expect(edge(reraise, inner!, 'throw')).toBe(false);
    // WHEN OTHERS catches everything: neither dispatch block throws onwards.
    expect(edges.filter((e) => e.startsWith('EXCEPTION -> ') && e.endsWith(': throw'))).toEqual([]);
  });

  it('reaches EXIT from ENTRY in an ordinary subprogram', () => {
    const cfg = flowOf(
      '  FOR i IN 1 .. 3 LOOP\n    IF i = 2 THEN\n      RETURN;\n    END IF;\n  END LOOP;',
    );
    expect(reachableBlocks(cfg).has(cfg.exitIndex)).toBe(true);
    for (const e of cfg.edges) {
      expect(cfg.blocks[e.from]).toBeDefined();
      expect(cfg.blocks[e.to]).toBeDefined();
    }
  });
});

describe('PL/SQL executable regions', () => {
  const PACKAGE = `CREATE OR REPLACE PACKAGE app AS
  PROCEDURE run(x IN NUMBER);
  FUNCTION ext(x IN NUMBER) RETURN NUMBER;
END app;
/
CREATE OR REPLACE PACKAGE BODY app AS
  FUNCTION ext(x IN NUMBER) RETURN NUMBER AS LANGUAGE JAVA NAME 'Ext.run(int) return int';
  PROCEDURE run(x IN NUMBER) IS
    PROCEDURE inner IS
    BEGIN
      NULL;
    END inner;
  BEGIN
    inner;
  END run;
END app;
/
`;

  it('builds one graph per body, none for declarations or call specifications', () => {
    const { cfgs, skipped } = collect(PACKAGE, 0, 'app.pkb');
    expect(skipped).toEqual({ tooManyLines: 0, tooDeeplyNested: 0, buildError: 0 });
    // The nested procedure has its own graph and is not part of its parent's.
    expect(
      cfgs.map((c) => [c.functionStartLine, c.blocks.filter((b) => b.kind === 'normal')[0]!.text]),
    ).toEqual([
      [8, 'inner'],
      [9, 'NULL'],
    ]);
    expect(cfgs.every((c) => c.filePath === 'app.pkb' && c.bindings === undefined)).toBe(true);
  });

  it('names the graph node the processor creates for each body', () => {
    const graph = createKnowledgeGraph();
    processPlSql(graph, [{ path: 'app.pkb', content: PACKAGE }]);
    const { cfgs } = collect(PACKAGE, 0, 'app.pkb');
    for (const cfg of cfgs) {
      const owner = graph.getNode(cfg.ownerId!);
      expect(owner?.label).toBe('Function');
      expect(owner!.properties.startLine! + 1).toBe(cfg.functionStartLine);
    }
  });

  it('enters a compound trigger at any of its timing points', () => {
    const { cfgs } = collect(
      `CREATE OR REPLACE TRIGGER trg FOR INSERT ON t COMPOUND TRIGGER
  BEFORE STATEMENT IS
  BEGIN
    NULL;
  END BEFORE STATEMENT;
  AFTER EACH ROW IS
  BEGIN
    log_it;
  END AFTER EACH ROW;
END trg;
/
`,
      0,
      'trg.trg',
    );
    expect(cfgs).toHaveLength(1);
    expect(edgesOf(cfgs[0]!)).toEqual([
      'ENTRY -> NULL: switch-case',
      'ENTRY -> log_it: switch-case',
      'NULL -> EXIT: seq',
      'log_it -> EXIT: seq',
    ]);
  });

  it('skips a body longer than the line cap and counts it', () => {
    const source = 'CREATE OR REPLACE PROCEDURE p IS\nBEGIN\n  NULL;\n  NULL;\nEND p;\n/\n';
    expect(collect(source, 5).cfgs).toHaveLength(1);
    const capped = collect(source, 4);
    expect(capped.cfgs).toEqual([]);
    expect(capped.skipped.tooManyLines).toBe(1);
  });

  it('counts a body lost to a syntax error as a build error and keeps its neighbours', () => {
    const { cfgs, skipped } = collect(
      'CREATE OR REPLACE PACKAGE BODY broken AS\n  PROCEDURE ok IS\n  BEGIN\n    NULL;\n  END ok;\n  PROCEDURE lost IS\n  BEGIN\n    v := := 1;\n    IF THEN THEN;\n  END lost\nEND broken;\n/\n',
      0,
      'broken.pkb',
    );
    expect(cfgs.map((c) => c.functionStartLine)).toEqual([2]);
    expect(skipped).toEqual({ tooManyLines: 0, tooDeeplyNested: 0, buildError: 1 });
  });
});

describe('PL/SQL graphs and the facts store', () => {
  const SOURCE = 'CREATE OR REPLACE PROCEDURE p IS\nBEGIN\n  NULL;\nEND p;\n/\n';

  it('builds graphs only when asked, and hands them out once', () => {
    resetPlSqlFactsStore(1);
    expect(plsqlFactsForFile('p.sql', SOURCE).flowFacts).toBeUndefined();
    // A cached entry without graphs is extracted again when they are asked for.
    const withGraphs = plsqlFactsForFile('p.sql', SOURCE, { cfgs: true });
    expect(withGraphs.flowFacts?.flows).toHaveLength(1);
    expect(plsqlFactsForFile('p.sql', SOURCE)).toBe(withGraphs);
    expect(collect(SOURCE, 0, 'p.sql').cfgs).toHaveLength(1);
    // Taken: the store keeps the facts and drops the graphs.
    expect(plsqlFactsForFile('p.sql', SOURCE).flowFacts).toBeUndefined();
    expect(plsqlFactsForFile('p.sql', SOURCE).definitions).toEqual(withGraphs.definitions);
  });

  it('reuses the graphs the processor built on a --pdg run', () => {
    processPlSql(createKnowledgeGraph(), [{ path: 'p.sql', content: SOURCE }], undefined, {
      cfgs: true,
    });
    const cached = plsqlFactsForFile('p.sql', SOURCE);
    expect(cached.flowFacts?.flows).toHaveLength(1);
    expect(collect(SOURCE, 0, 'p.sql').cfgs[0]).toMatchObject({
      ...cached.flowFacts!.flows[0]!.cfg,
      filePath: 'p.sql',
    });
  });
});
