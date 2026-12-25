import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describe, it, useFixture } from '../../../support/fixtures.js';
import { getProviderForFile } from '../../../../../dist/core/ingestion/languages/index.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { checkCallSyntax, checkMethodIdentity } from './call-syntax.js';

describe('Tagged calls in app.ts', () => {
  for (const [title, body] of Object.entries(checkCallSyntax('app.ts'))) it(title, body);
});

checkMethodIdentity('app.ts');

test('literal evidence starts at slot one for tags and slot zero for ordinary calls', () => {
  const file = 'evidence.ts';
  const provider = getProviderForFile(file);
  assert.ok(provider);
  const tagged = 'tag`a${"ok"}b${123}`;';
  const ordinary = 'tag(`a`, 123);';
  const array = 'tag(["text"], 123);';
  const constructed = 'tag(new TemplateStringsArray(), 123);';
  const parsed = extractParsedFile(
    provider,
    ['class TemplateStringsArray {}', tagged, ordinary, array, constructed].join('\n'),
    file,
  );
  assert.ok(parsed);
  const facts = provider.collectCaptureSideChannel?.(file);
  assert.deepEqual(
    facts && typeof facts === 'object' && 'callArguments' in facts && facts.callArguments,
    {
      [`2:0-2:${tagged.length - 1}`]: [{ templateObject: true }, '"ok"', '123'],
      [`3:0-3:${ordinary.length - 1}`]: ['"a"', '123'],
      [`4:0-4:${array.length - 1}`]: [null, '123'],
      [`5:0-5:${constructed.length - 1}`]: [null, '123'],
    },
  );
});

describe('shadowed template type', () => {
  const statuses: string[] = [];
  useFixture(
    'shadowed-template-type',
    {
      'local.ts': [
        'export {};',
        'type TemplateStringsArray = { fake: true };',
        "function choose(parts: TemplateStringsArray, value: 'right'): number;",
        "function choose(parts: unknown, value: 'right'): number;",
        'function choose(parts: unknown, value: string) { return 1; }',
        "function fromTag() { choose`a${'right'}`; }",
        "function fromArray() { choose(['a'], 'right'); }",
      ].join('\n'),
    },
    {
      skipDerivedGraphPhases: true,
      workerPoolSize: 1,
      onScopeResolved({ parsedFiles, referenceBindings }) {
        for (const site of parsedFiles[0].referenceSites) {
          if (site.kind === 'call' && site.name === 'choose')
            statuses.push(referenceBindings.get(site)?.status ?? 'missing');
        }
      },
    },
  );
  it('cannot select an overload from a same-named local declaration', () => {
    assert.deepEqual(statuses, ['unresolved', 'unresolved']);
  });
});
