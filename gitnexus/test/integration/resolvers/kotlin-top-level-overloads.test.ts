import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from 'gitnexus-shared';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';
import { getRelationships, useFixture } from './helpers.js';

describe.skipIf(optionalGrammarGate(SupportedLanguages.Kotlin).skip)(
  'Kotlin top-level function overloads (#4563)',
  () => {
    const read = useFixture('kotlin-top-level-overloads', {
      'Format.kt': `package fmt
fun first() = 1
fun second() = 2
fun third() = 3
fun kfmt(x: Int): Int = first()
fun kfmt(x: Int, y: Int): Int = second()
fun kfmt(x: String): Int = third()
fun kfmt(x: Long): Int = 4
fun kfmt(x: Double): Int = 5
fun kfmt(x: Float): Int = 6
fun useKt() = kfmt(1) + kfmt(1, 2) + kfmt("ok") + kfmt(1L) + kfmt(1.0) + kfmt(1.0f)
`,
      'Caller.kt': `package app
import fmt.kfmt
fun callInt() = kfmt(2)
fun callTwo() = kfmt(2, 3)
fun callText() = kfmt("text")
fun callLong() = kfmt(2L)
fun callFloat() = kfmt(2.0F)
fun passText(value: String) = kfmt(value)
fun shadow(value: String): Int {
    val value: Int = 2
    return kfmt(value)
}
`,
      'Alias.kt': `package app
import fmt.kfmt as render
fun callAlias() = render("text")
`,
      'Visible.kt': `package fmt
private fun select(x: String) = 1
fun select(x: Any) = 2
fun localCall() = select("local")
`,
      'Hidden.kt': `package fmt
private fun select(x: Int) = 3
`,
      'Client.kt': `package app
import fmt.select
fun publicCall() = select("external")
fun publicInt() = select(1)
`,
    });

    const callsFrom = (id: string) =>
      getRelationships(read(), 'CALLS')
        .filter(({ rel }) => rel.sourceId === id)
        .map(({ rel }) => rel.targetId)
        .sort();

    it('keeps a distinct node and call target for each signature in one file', () => {
      const ids = [...read().graph.iterNodes()]
        .filter((node) => node.label === 'Function' && node.properties.name === 'kfmt')
        .map((node) => node.id)
        .sort();
      expect(ids).toEqual([
        'Function:Format.kt:kfmt#1~Double',
        'Function:Format.kt:kfmt#1~Float',
        'Function:Format.kt:kfmt#1~Int',
        'Function:Format.kt:kfmt#1~Long',
        'Function:Format.kt:kfmt#1~String',
        'Function:Format.kt:kfmt#2~Int,Int',
      ]);
      expect(callsFrom('Function:Format.kt:useKt#0')).toEqual(ids);
    });

    it.each([
      ['callInt', '1~Int', 'first'],
      ['callTwo', '2~Int,Int', 'second'],
      ['callText', '1~String', 'third'],
    ])('links %s through the imported overload to its own helper', (caller, signature, helper) => {
      const overload = `Function:Format.kt:kfmt#${signature}`;
      expect(callsFrom(`Function:Caller.kt:${caller}#0`)).toEqual([overload]);
      expect(callsFrom(overload)).toEqual([`Function:Format.kt:${helper}#0`]);
    });

    it.each([
      ['callLong#0', 'Long'],
      ['callFloat#0', 'Float'],
      ['passText#1~String', 'String'],
      ['shadow#1~String', 'Int'],
    ])('uses the argument type at the call in %s', (caller, type) => {
      expect(callsFrom(`Function:Caller.kt:${caller}`)).toEqual([
        `Function:Format.kt:kfmt#1~${type}`,
      ]);
    });

    it('preserves the overload set under an import alias', () => {
      expect(callsFrom('Function:Alias.kt:callAlias#0')).toEqual([
        'Function:Format.kt:kfmt#1~String',
      ]);
    });

    it('keeps a private overload visible only inside its declaring file', () => {
      expect(callsFrom('Function:Visible.kt:localCall#0')).toEqual([
        'Function:Visible.kt:select#1~String',
      ]);
      expect(callsFrom('Function:Client.kt:publicCall#0')).toEqual([
        'Function:Visible.kt:select#1~Any',
      ]);
      expect(callsFrom('Function:Client.kt:publicInt#0')).toEqual([
        'Function:Visible.kt:select#1~Any',
      ]);
    });
  },
);
