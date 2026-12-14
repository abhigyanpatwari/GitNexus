/**
 * Cross-language matrix for #4483: a local or loop variable that reuses a
 * parameter's name must not keep the parameter's type.
 *
 * Every fixture declares two classes with the SAME method names (`before`,
 * `after`, `save`), so only the receiver's type can pick the target — a
 * name-only fallback cannot make a row pass. Each row names one caller and the
 * exact set of CALLS targets it emits.
 *
 * Kotlin limits a block local to the end of its block. PHP variables are
 * function-scoped. A branch or a loop can leave the previous receiver in
 * place, so both the body and the join need independent assertions.
 *
 * A `known-gap` row records what the resolver emits today, with a one-line
 * reason and a comment naming the target it should reach. It is asserted
 * exactly, so a fix turns it red and must flip it to `resolves`. Each loop,
 * `with` or `catch` gap sits beside a control row without shadowing, which
 * separates a #4483 gap from a binder the language never types.
 */
import type { SupportedLanguages } from 'gitnexus-shared';
import { compareCodeUnits } from '../../tools/compiler-conformance/compare.mjs';
import { getRelationships } from './resolution-graph.js';
import type { ResolutionTests } from './resolution-matrix.js';

interface Row {
  readonly name: string;
  /** Exact node id of the function holding the calls. */
  readonly callerId: string;
  /** Every distinct CALLS target id, sorted. */
  readonly targets: readonly string[];
  readonly status: 'resolves' | 'known-gap';
  /** Why a `known-gap` row does not resolve yet. */
  readonly reason?: string;
}

export interface LanguageCase {
  readonly language: `${SupportedLanguages}`;
  readonly file: string;
  readonly source: string;
  readonly rows: readonly Row[];
}

export function registerParameterShadowing(
  { describe, expect, register, useFixture }: ResolutionTests,
  cases: readonly LanguageCase[],
): void {
  for (const { language, file, source, rows } of cases) {
    describe(`${language} parameter-name shadowing (#4483)`, () => {
      const read = useFixture(
        `shadow-${language}`,
        { [file]: source },
        { skipGraphPhases: true },
        600_000,
      );

      // A missing caller would turn an empty comparison into a false pass.
      register({
        title: 'every row has a live caller node',
        run() {
          const { graph } = read();
          expect(rows.filter((row) => graph.getNode(row.callerId) === undefined)).toEqual([]);
        },
      });

      for (const row of rows) {
        const label = row.status === 'resolves' ? 'resolves' : `KNOWN GAP (${row.reason})`;
        register({
          title: `${row.name}: ${label}`,
          run() {
            const targets = getRelationships(read(), 'CALLS')
              .filter((edge) => edge.rel.sourceId === row.callerId)
              .map((edge) => edge.rel.targetId);
            expect([...new Set(targets)].sort(compareCodeUnits)).toEqual(
              [...row.targets].sort(compareCodeUnits),
            );
          },
        });
      }
    });
  }
}
