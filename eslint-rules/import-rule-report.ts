/** Adapt the shared import graph's findings to ESLint source locations. */
import { createRequire } from 'node:module';
import path from 'node:path';
import { createJiti } from 'jiti';
import type { Rule, SourceCode } from 'eslint';
import type * as Editor from '../gitnexus/tools/import-graph/editor.ts';

// Load the NodeNext sources without wrapping each Babel helper in a proxy.
// Defer a missing CLI install error so other packages can lint with just the root install.
const editor = await createJiti(import.meta.url, { interopDefault: false })
  .import<typeof Editor>('../gitnexus/tools/import-graph/editor.ts')
  .catch(
    (cause: unknown) =>
      new Error('Import boundary rules require the CLI dependencies. Run `npm ci` in gitnexus/.', {
        cause,
      }),
  );

// The ESLint CLI writes fixes after lintFiles finishes. Only its own entry
// point can reuse the disk snapshot across files. Editors and API callers
// may save dependencies between any two passes.
const localRequire = createRequire(import.meta.url);
const eslintRoot = path.dirname(localRequire.resolve('eslint/package.json'));
const mode =
  localRequire.main?.filename === path.join(eslintRoot, 'bin', 'eslint.js') ? 'batch' : 'editor';

// ESLint creates every rule before visiting Program. Share the work for that
// pass only, since Linter.verify can reuse a SourceCode after a dependency save.
const pending = new WeakMap<
  SourceCode,
  { root?: string; graph: ReturnType<typeof Editor.importGraphFor> }
>();

export function importRule(
  check: 'layer' | 'cycles',
  description: string,
  messages: Record<string, string>,
): Rule.RuleModule {
  return {
    meta: {
      type: 'problem',
      fixable: check === 'cycles' ? 'code' : undefined,
      docs: { description },
      schema: [
        { type: 'object', properties: { root: { type: 'string' } }, additionalProperties: false },
      ],
      messages,
    },
    create(context) {
      if (editor instanceof Error) throw editor;
      const root = (context.options[0] as { root?: string } | undefined)?.root;
      const source = context.sourceCode;
      let result = pending.get(source);
      if (!result || result.root !== root) {
        result = { root, graph: editor.importGraphFor(context.filename, source, root, mode) };
        pending.set(source, result);
      }
      const reports = result.graph?.[check] ?? [];
      return {
        Program() {
          pending.delete(source);
          for (const { site, messageId, data, edits } of reports) {
            const first = source.getNodeByRangeIndex(site.start);
            // Preserve the node type even for a folded string or a computed call.
            const node =
              first &&
              [first, ...source.getAncestors(first).reverse()].find(
                (part) => part.range?.[0] === site.start && part.range[1] === site.end,
              );
            const fix =
              edits &&
              ((fixer: Rule.RuleFixer) =>
                edits.map(({ start, end, text }) => fixer.replaceTextRange([start, end], text)));
            if (node) context.report({ messageId, data, node, fix });
            else {
              const start = source.getLocFromIndex(site.start);
              const end = source.getLocFromIndex(site.end);
              context.report({ messageId, data, loc: { start, end } });
            }
          }
        },
      };
    },
  };
}
