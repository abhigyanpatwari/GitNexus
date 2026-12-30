import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { emitDartScopeCaptures } from '../../../src/core/ingestion/languages/dart/captures.js';
import { decodeReceiverChain } from '../../../src/core/ingestion/utils/receiver-chain-codec.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Dart))('Dart postfix captures', () => {
  it.each([
    ['0xA', 'int'],
    ['1.5', 'double'],
    ['false', 'bool'],
    ['true', 'bool'],
    ['null', 'Null'],
    ["'key'", 'String'],
  ])('preserves the type of an index literal %s through a null assertion', (key, value) => {
    const matches = emitDartScopeCaptures(
      `void run(List<User?> users) { users[${key}]!.save(); }`,
      'app.dart',
    );
    const call = matches.find((m) => m['@reference.name']?.text === 'save');
    expect(decodeReceiverChain(call?.['@reference.receiver-chain']?.text)).toEqual({
      baseReceiverName: 'users',
      steps: [{ kind: 'index', operand: { kind: 'literal', value } }],
      truncated: false,
    });
  });

  it('publishes the list type once for a named closure parameter', () => {
    const matches = emitDartScopeCaptures(
      'void run() { var fn = (List<User> users) { users[0].save(); }; }',
      'app.dart',
    );
    expect(
      matches.filter((m) => m['@type-binding.parameter']).map((m) => m['@type-binding.type']?.text),
    ).toEqual(['List<User>']);
  });
});
