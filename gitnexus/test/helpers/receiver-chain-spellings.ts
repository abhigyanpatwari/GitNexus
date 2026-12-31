/**
 * Receiver chains over callee and receiver spellings the chain walk used to
 * misread (#3498 shape arm).
 *
 * `extractMixedChain` turns the receiver of `x.save()` into a chain of steps the
 * resolver folds into a type. Each row below is a spelling where the walk read
 * the wrong name, stopped early, or never started, so the call either lost its
 * edge or vanished without a recorded drop:
 *
 * - explicit type arguments inside the callee (`svc.GetTyped<User>()`,
 *   `svc.get_typed::<User>()`, `svc->getTyped<User>()`);
 * - wrappers that denote exactly their operand: C# `svc!` and Swift's
 *   one-element tuple, which is how Swift parses `(x)`;
 * - C# null-conditional access (`svc?.GetUser()`, `user?.Address`,
 *   `repos?[0]`), which splits the receiver and the member across two nodes;
 * - subscripts spelled as other node types: Ruby's `element_reference`, and
 *   Swift's call with a bracketed argument list.
 *
 * A row lists every CALLS target of `member` from `source`, and every
 * `receiver-unresolved` call drop recorded for `member` in that method. A row
 * with no target and one drop is a KNOWN GAP: the chain is now built and
 * visible, but folding it needs something this change does not add (noted on
 * the row).
 */
import type { ResolutionTests } from './resolution-matrix.js';
import { compareCodeUnits } from '../../tools/compiler-conformance/compare.mjs';
import { getRelationships, getResolutionOutcomes } from './resolution-graph.js';
import type { PipelineResult } from '../../src/types/pipeline.js';
import type { SupportedLanguages } from 'gitnexus-shared';

export interface Row {
  readonly language: string;
  /** Name of the function or method holding the chained call. */
  readonly source: string;
  /** Member called at the end of the chain. */
  readonly member: string;
  /** Every CALLS target id of `member` from `source`, sorted. */
  readonly targets: readonly string[];
  /** Every `receiver-unresolved` call drop for `member` in `source`, as `file:line`. */
  readonly drops: readonly string[];
}

export interface LanguageCase {
  readonly language: SupportedLanguages;
  readonly files: Readonly<Record<string, string>>;
  readonly rows: readonly Row[];
}

/** Every function or method named `name`, with its 1-based line span. */
function definitionsNamed(
  result: PipelineResult,
  name: string,
): Array<{ filePath: string; firstLine: number; lastLine: number }> {
  const found: Array<{ filePath: string; firstLine: number; lastLine: number }> = [];
  result.graph.forEachNode((node) => {
    if (node.label !== 'Function' && node.label !== 'Method') return;
    if (node.properties.name !== name) return;
    // Graph node lines are 0-based; resolution outcome ranges are 1-based.
    found.push({
      filePath: String(node.properties.filePath),
      firstLine: Number(node.properties.startLine) + 1,
      lastLine: Number(node.properties.endLine) + 1,
    });
  });
  return found;
}

export function registerReceiverChains(
  { describe, register, expect, useFixture }: ResolutionTests,
  CASES: readonly LanguageCase[],
  isLanguageAvailable: (language: SupportedLanguages) => boolean,
) {
  for (const { language, files, rows } of CASES) {
    describe(`receiver chain spellings (${language})`, () => {
      describe.skipIf(!isLanguageAvailable(language))('with the grammar loaded', () => {
        const result = useFixture(`chain-spellings-${language}`, files, {}, 180_000);
        for (const { language, source, member, targets, drops } of rows) {
          register({
            title: `${language}: ${member} called from ${source} reaches ${JSON.stringify(targets)} with drops ${JSON.stringify(drops)}`,
            run() {
              const reached = getRelationships(result(), 'CALLS')
                .filter((edge) => edge.source === source && edge.target === member)
                .map((edge) => edge.rel.targetId)
                .sort(compareCodeUnits);
              expect(reached).toEqual(targets);

              const definitions = definitionsNamed(result(), source);
              expect(definitions).toHaveLength(1);
              const [definition] = definitions;
              const dropped = getResolutionOutcomes(result())
                .filter((outcome) => outcome.kind === 'suppressed')
                .filter(
                  (outcome) =>
                    outcome.reason === 'receiver-unresolved' &&
                    outcome.siteKind === 'call' &&
                    outcome.name === member &&
                    outcome.filePath === definition.filePath &&
                    outcome.range.startLine >= definition.firstLine &&
                    outcome.range.startLine <= definition.lastLine,
                )
                .map((outcome) => `${outcome.filePath}:${outcome.range.startLine}`)
                .sort(compareCodeUnits);
              expect(dropped).toEqual(drops);
            },
          });
        }
      });
    });
  }
}
