/**
 * Flags an import that makes `core` depend on `cli`, `mcp` or `server`,
 * directly or through other folders, unless the baseline already lists it.
 * Every import kind counts: static, `import type` and `import()`.
 * An indirect path is flagged on each of its imports, from the one that
 * leaves `core` to the last hop. Also flags relative or computed imports the scan cannot
 * follow, since both boundary rules are blind to them, and imports of a saved
 * file that does not parse.
 * Layers and baseline: gitnexus/tools/import-graph/import-boundary-baseline.ts.
 */
import { importGraphFor, rootOption } from './import-graph.ts';
import type { Rule } from 'eslint';
import { reportAtImports, type ImportReport } from './import-rule-report.ts';

type Pair = [key: string, report: ImportReport];

const rule: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep core from importing cli, mcp or server beyond the baseline.' },
    schema: [rootOption],
    messages: {
      layer: '{{edge}}: core must not reach cli, mcp or server. Move the shared code into core.',
      unresolved:
        'Import boundaries cannot follow {{specifier}}. Use a literal relative path to an existing file, e.g. ./x.js.',
      unparsed:
        '{{file}} does not parse, so import boundaries cannot check paths through it. Fix its syntax.',
    },
  },
  create(context) {
    const graph = importGraphFor(context);
    if (!graph) return {};
    const pairs: Pair[] = [
      ...graph.layer.map(
        ([target, data, kind]): Pair => [target, { messageId: 'layer', data, kind }],
      ),
      // Accepted ones first, so they take the first matching imports and the extra one is flagged.
      ...graph.unresolved
        .toSorted((a, b) => Number(b.accepted) - Number(a.accepted))
        .map(
          ({ specifier, accepted }): Pair => [
            specifier,
            { messageId: 'unresolved', data: { specifier }, silent: accepted, perImport: true },
          ],
        ),
      ...graph.unparsed.map(([target, data]): Pair => [target, { messageId: 'unparsed', data }]),
    ];
    return pairs.length === 0 ? {} : reportAtImports(context, graph, pairs);
  },
};

export default rule;
