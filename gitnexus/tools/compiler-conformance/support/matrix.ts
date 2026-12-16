import { describe, expect, getRelationships, it, useFixture } from './fixtures.js';

/** The indexer key determines whether the terminal read or call is bound. */
export function registerIndexOperands(
  cases: readonly {
    language: 'TypeScript' | 'Vue' | 'C#';
    file: string;
    source: string;
    method: string;
    field: string;
  }[],
) {
  describe.each(cases)(
    '$language indexed member reads',
    ({ language, file, source, method, field }) => {
      const result = useFixture('indexed-member-reads', {
        [file]: source,
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
      });

      it('retains accepted method groups, property reads, and calls', () => {
        const reads = getRelationships(result(), 'ACCESSES').map(({ source, target }) => [
          source,
          target,
        ]);
        const calls = getRelationships(result(), 'CALLS').map(({ source, target }) => [
          source,
          target,
        ]);
        expect(reads).toContainEqual(['directMethod', method]);
        expect(reads).toContainEqual(['directRead', field]);
        expect(reads).toContainEqual(['validRead', field]);
        expect(calls).toContainEqual(['directCall', method]);
        expect(reads).toContainEqual(['wrongSibling', language === 'C#' ? 'Valid' : 'valid']);
        if (language !== 'Vue') {
          expect(reads).toContainEqual(['validMethod', method]);
          expect(calls).toContainEqual(['validCall', language === 'C#' ? 'Handler' : 'handler']);
        }
      });

      it('omits terminal reads and calls whose receiver has a rejected index', () => {
        const edges = [
          ...getRelationships(result(), 'ACCESSES'),
          ...getRelationships(result(), 'CALLS'),
        ];
        expect(
          edges
            .filter(
              ({ source, target }) =>
                source.startsWith('invalid') || (source === 'wrongSibling' && target === field),
            )
            .map(({ source, rel }) => [source, rel.type, rel.targetId]),
        ).toEqual([]);
      });
    },
  );
}
