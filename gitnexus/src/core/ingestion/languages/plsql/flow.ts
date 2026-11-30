/**
 * Control-flow graphs for PL/SQL on a `--pdg` run.
 *
 * The graphs are built from the ANTLR parse tree together with the facts (see
 * `plsql/flow.ts`); on a pipeline run the `plsql` phase has already built
 * them, so this hook only binds each one to its file and graph node. Called on
 * its own it extracts the source first.
 */

import type { CollectedCfgs } from '../../cfg/collect.js';
import type { FunctionCfg } from '../../cfg/types.js';
import { takePlSqlFlows } from '../../plsql/facts-store.js';
import { plsqlBodyNodeId } from '../../plsql-processor.js';

export function collectPlSqlSourceCfgs(
  sourceText: string,
  filePath: string,
  maxFunctionLines = 0,
): CollectedCfgs {
  const { facts, flowFacts } = takePlSqlFlows(filePath, sourceText);
  const cfgs: FunctionCfg[] = [];
  let tooManyLines = 0;
  for (const { definitionIndex, cfg } of flowFacts.flows) {
    const def = facts.definitions[definitionIndex]!;
    if (maxFunctionLines > 0 && def.endLine - def.startLine + 1 > maxFunctionLines) {
      tooManyLines++;
      continue;
    }
    cfgs.push({ ...cfg, filePath, ownerId: plsqlBodyNodeId(filePath, def, facts.definitions) });
  }
  return {
    cfgs,
    skipped: {
      tooManyLines,
      tooDeeplyNested: flowFacts.tooDeeplyNested,
      buildError: flowFacts.buildError,
    },
  };
}
