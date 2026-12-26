/**
 * Puts each report on the import it is about: the import specifier that
 * resolves to the imported file, or the `import()` / `require()` whose target is computed. Shared by `import-layer-boundary` and
 * `no-static-import-cycle`.
 */
import type { TSESTree } from '@typescript-eslint/types';
import type { Rule } from 'eslint';
import type * as ESTree from 'estree';
import type { ImportKind } from '../gitnexus/tools/import-graph/source-import-graph.ts';
import type { ImportGraph } from './import-graph.ts';

type Node = TSESTree.Node;

/** One message to place on an import; see `reportAtImports`. */
export interface ImportReport {
  messageId: string;
  data: Record<string, string>;
  kind?: ImportKind;
  perImport?: boolean;
  silent?: boolean;
  placed?: boolean;
}

/** Compile-time string from a literal, template without holes, or `+` chain, as the scanner reads it. */
function staticString(node: Node): string | undefined {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = staticString(node.left);
    const right = staticString(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

/**
 * Visitors reporting `{ messageId, data, kind?, perImport? }` for each
 * `[key, report]` pair on every import that `graph.resolve` maps to that key
 * (an imported file, or an unresolved specifier), and on a computed `import()`
 * or `require()` for `graph.computedImport` / `graph.computedRequire`. A report with a `kind` goes only on imports of
 * that kind. A `perImport` report takes one import: equal ones go one per
 * matching import, in order. Whatever is left goes on the first line.
 */
export function reportAtImports(
  context: Rule.RuleContext,
  graph: ImportGraph,
  pairs: [key: string, report: ImportReport][],
): Rule.RuleListener {
  const reportsByKey = new Map<string, ImportReport[]>();
  for (const [key, report] of pairs) {
    reportsByKey.set(key, [...(reportsByKey.get(key) ?? []), report]);
  }
  // A `silent` report takes its import without reporting it: a baseline-accepted one.
  const emit = (
    where: { node: Node } | { loc: { line: number; column: number } },
    { messageId, data, silent }: ImportReport,
  ): void => {
    if (silent) return;
    // A TypeScript node is an ESTree node with extra fields; ESLint's type names only ESTree.
    if ('node' in where) context.report({ messageId, data, node: where.node as ESTree.Node });
    else context.report({ messageId, data, loc: where.loc });
  };
  const reportAt = (node: Node, key: string, kind: ImportKind): void => {
    const left: ImportReport[] = [];
    const seen = new Set();
    for (const report of reportsByKey.get(key) ?? []) {
      const id = JSON.stringify([report.messageId, report.data]);
      if (seen.has(id) || (report.kind && report.kind !== kind)) {
        left.push(report);
        continue;
      }
      seen.add(id);
      emit({ node }, report);
      if (!report.perImport) left.push({ ...report, placed: true });
    }
    if (left.length > 0) reportsByKey.set(key, left);
    else reportsByKey.delete(key);
  };
  // Only loads the scanner reads, with the kind it gives. Only import specifiers
  // take a report: an ordinary string that looks like a path must not.
  const atLoad = (load: Node, source: Node | null | undefined, commonJs?: boolean): void => {
    const kind = graph.kindAt(load.range[0], load.range[1]);
    if (!kind || !source) return;
    const specifier = staticString(source);
    // A computed target is reported on the `import()` or `require()` itself.
    if (specifier === undefined) {
      reportAt(load, commonJs ? graph.computedRequire : graph.computedImport, kind);
      return;
    }
    if (specifier.startsWith('.')) reportAt(source, graph.resolve(specifier, commonJs), kind);
  };
  const listener = {
    ImportDeclaration: (node: TSESTree.ImportDeclaration) => atLoad(node, node.source),
    ExportNamedDeclaration: (node: TSESTree.ExportNamedDeclaration) => atLoad(node, node.source),
    ExportAllDeclaration: (node: TSESTree.ExportAllDeclaration) => atLoad(node, node.source),
    // ESM resolution even in a .cts file.
    ImportExpression: (node: TSESTree.ImportExpression) => atLoad(node, node.source, false),
    // `require('./x')` or a createRequire() alias, resolved by CommonJS rules in any file.
    CallExpression: (node: TSESTree.CallExpression) =>
      atLoad(node, node.arguments[0] ?? node, true),
    TSImportEqualsDeclaration: (node: TSESTree.TSImportEqualsDeclaration) => {
      if (node.moduleReference.type === 'TSExternalModuleReference') {
        atLoad(node, node.moduleReference.expression, true);
      }
    },
    // `import('./x.js').T` in a type; older parsers name the literal `argument`.
    TSImportType: (node: TSESTree.TSImportType & { source?: Node }) =>
      atLoad(node, node.source ?? (node.argument as TSESTree.TSLiteralType | undefined)?.literal),
    'Program:exit': () => {
      for (const reports of reportsByKey.values()) {
        for (const report of reports) {
          if (!report.placed) emit({ loc: { line: 1, column: 0 } }, report);
        }
      }
    },
  };
  // The visitors take TypeScript nodes, which ESLint's own listener type does not name.
  return listener as unknown as Rule.RuleListener;
}
