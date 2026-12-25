/**
 * Flags each import in a cycle of static imports that the baseline does not
 * list. Type-only and deferred (`import()`) imports never close a cycle,
 * except an `await import()` at the top level, which waits for its target.
 * Baseline: gitnexus/tools/import-graph/import-boundary-baseline.ts.
 */
import { importGraphFor, rootOption } from './import-graph.ts';
import type { Rule } from 'eslint';
import { reportAtImports, type ImportReport } from './import-rule-report.ts';

const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Forbid static import cycles beyond the baseline.' },
    schema: [rootOption],
    messages: {
      cycle: 'Static import cycle: {{cycle}}. Break it, or import one side lazily with import().',
    },
  },
  create(context) {
    const graph = importGraphFor(context);
    if (!graph || graph.cycles.length === 0) return {};
    const pairs: [string, ImportReport][] = graph.cycles.map(([target, data]) => [
      target,
      // Only a static import is part of the cycle; a type-only one before it is not.
      { messageId: 'cycle', data, kind: 'static' },
    ]);
    return reportAtImports(context, graph, pairs);
  },
};

export default rule;
