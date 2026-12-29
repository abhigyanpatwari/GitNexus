/** Adapt the shared import graph's findings to ESLint source locations. */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createJiti } from 'jiti';
import type { Rule, SourceCode } from 'eslint';
import type * as Editor from '../gitnexus/tools/import-graph/editor.ts';

// Load the NodeNext sources without wrapping each Babel helper in a proxy.
// Defer a missing CLI install error so other packages can lint with just the root install.
async function loadEditor() {
  try {
    // A root-only install can resolve a transitive Babel 7 parser. Its AST
    // represents import() differently, which silently loses awaited imports.
    const fromTools = createRequire(
      new URL('../gitnexus/tools/parse-typescript-source.ts', import.meta.url),
    );
    const { version } = fromTools('@babel/parser/package.json') as { version: string };
    if (!version.startsWith('8.')) throw new Error(`Expected Babel 8, found ${version}`);
    return await createJiti(import.meta.url, { interopDefault: false }).import<typeof Editor>(
      '../gitnexus/tools/import-graph/editor.ts',
    );
  } catch (cause) {
    return new Error(
      'Import boundary rules require the CLI dependencies. Run `npm ci` in gitnexus/.',
      { cause },
    );
  }
}
const editor = await loadEditor();

// The ESLint CLI writes fixes after lintFiles finishes. Only its own entry
// point can reuse the disk snapshot across files. Editors and API callers
// may save dependencies between any two passes.
const localRequire = createRequire(import.meta.url);
const eslintRoot = path.dirname(localRequire.resolve('eslint/package.json'));
const mode =
  localRequire.main?.filename === path.join(eslintRoot, 'bin', 'eslint.js') ? 'batch' : 'editor';

// Only a cross-file fix needs a lookup. Ask once per batch, even if the
// barrel is linted before its importer. Missing evidence keeps the report.
const batches = new Map<string, Set<string>>();

function batchFixes(
  file: string,
  candidates: string[],
  id: string,
  description: string,
  root?: string,
) {
  if (mode !== 'batch' || !process.argv.some((arg) => arg === '--fix' || arg === '--fix-dry-run'))
    return false;
  const key = JSON.stringify({ id, description, root, candidates });
  let owners = batches.get(key);
  if (!owners) {
    const script = path.resolve(
      import.meta.dirname,
      '../gitnexus/tools/import-graph/eslint-batch.ts',
    );
    const result = spawnSync(
      process.execPath,
      ['--experimental-strip-types', script, ...process.argv.slice(2)],
      {
        input: key,
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    owners = new Set<string>();
    if (result.status === 0) {
      try {
        const paths: string[] = JSON.parse(result.stdout);
        for (const path of paths) owners.add(path);
      } catch {
        // A config can also print to stdout. No verified owners in that case.
      }
    }
    batches.set(key, owners);
  }
  return owners.has(file);
}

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
      messages: { ...messages, incomplete: 'Import analysis incomplete. {{detail}}' },
    },
    create(context) {
      const root = (context.options[0] as { root?: string } | undefined)?.root;
      const source = context.sourceCode;
      let result = pending.get(source);
      if (!result || result.root !== root) {
        const graph =
          editor instanceof Error
            ? editor
            : editor.importGraphFor(context.filename, source, root, mode);
        result = { root, graph };
        pending.set(source, result);
      }
      const { graph } = result;
      return {
        Program(program) {
          pending.delete(source);
          // ESLint applies inline disables and severity separately to each rule.
          const error = graph instanceof Error ? graph : check === 'cycles' && graph?.cycleError;
          if (error)
            context.report({
              node: program,
              messageId: 'incomplete',
              data: { detail: error.message },
            });
          if (!graph || graph instanceof Error) return;
          for (const { site, messageId, data, edits, fixedBy } of graph[check]) {
            if (
              fixedBy &&
              batchFixes(fixedBy, graph.fixableImporters, context.id, description, root)
            )
              continue;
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
