import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { getRelationships, useFixture } from './helpers.js';

type Binding = readonly [caller: string, member: string, target: string];
type Refusal = readonly [caller: string, member: string, reason: string, detail: string];

function checkInvocations(
  directory: string,
  filenames: readonly string[],
  bindings: readonly Binding[],
  refusals: readonly Refusal[] = [],
): void {
  describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp))(directory, () => {
    const files = Object.fromEntries(
      filenames.map((file) => [
        file,
        readFileSync(
          new URL(
            `../../fixtures/csharp-extension-invocation/${directory}/${file}`,
            import.meta.url,
          ),
          'utf8',
        ),
      ]),
    );
    const result = useFixture(directory, files);
    function targets(caller: string, member: string) {
      return getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === caller && edge.target === member)
        .map((edge) => edge.rel.targetId);
    }
    it.each(bindings)('%s calls %s on its declaring type', (caller, member, target) => {
      expect(targets(caller, member)).toEqual([target]);
    });
    it.each(refusals)('%s refuses %s', (caller, member, reason, detail) => {
      const outcome = result().resolutionOutcomes?.find(
        (entry) =>
          entry.kind === 'suppressed' &&
          entry.siteKind === 'call' &&
          entry.name === member &&
          entry.callerId?.includes('.' + caller + '#'),
      );
      expect({ targets: targets(caller, member), outcome }).toEqual({
        targets: [],
        outcome: expect.objectContaining({ reason, detail }),
      });
    });
  });
}

checkInvocations(
  'arrays',
  ['Program.cs', 'Rejected.cs'],
  [
    ['ExactArray', 'Exact', 'Method:Program.cs:Ext.Exact#2'],
    ['NormalParams', 'Covariant', 'Method:Program.cs:Ext.Covariant'],
    ['ExpandedParams', 'Covariant', 'Method:Program.cs:Ext.Covariant'],
    ['BestArray', 'Ranked', 'Method:Program.cs:Ext.Ranked#2~Receiver,Child[,]'],
  ],
  [
    ['WrongRank', 'Exact', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
    ['WrongElement', 'Exact', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
  ],
);

checkInvocations(
  'boxing',
  ['Program.cs', 'Rejected.cs'],
  [
    ['StructBox', 'Box', 'Method:Program.cs:Ext.Box#2'],
    ['RecordStructBox', 'Box', 'Method:Program.cs:Ext.Box#2'],
    ['RecordClassObject', 'Box', 'Method:Program.cs:Ext.Box#2'],
  ],
  [['RefStructBox', 'Box', 'overload-inapplicable', 'csharp-extension-method-inapplicable']],
);
