import { describe, it, expect } from 'vitest';
import { buildScopeTree, type ParsedFile } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { conversionType } from '../../../../src/core/ingestion/languages/csharp/conversion-type.js';
import { installExtensionFacts } from '../../../../src/core/ingestion/languages/csharp/extension-facts.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { csharpProvider } from '../../../../src/core/ingestion/languages/csharp.js';
import { populateClassOwnedMembers } from '../../../../src/core/ingestion/scope-resolution/scope/walkers.js';
import { populateCsharpNamespacePrefixes } from '../../../../src/core/ingestion/languages/csharp/qualified-type-names.js';

function parse(src: string, filePath: string): ParsedFile {
  const parsed = extractParsedFile(csharpProvider, src, filePath);
  if (parsed === undefined) throw new Error(`extractParsedFile returned undefined for ${filePath}`);
  populateClassOwnedMembers(parsed);
  populateCsharpNamespacePrefixes(parsed);
  const captureSideChannel = csharpProvider.collectCaptureSideChannel?.(filePath);
  return captureSideChannel === undefined ? parsed : { ...parsed, captureSideChannel };
}

it('resolves a delegate from a top-level statement in the importing module', () => {
  const file = parse('using Api; Handler run = () => {}; run();', 'Main.cs');
  const api = parse('namespace Api { public delegate void Handler(); }', 'Api.cs');
  const scopes = {
    scopeTree: buildScopeTree([...file.scopes, ...api.scopes]),
  } as ScopeResolutionIndexes;
  installExtensionFacts(scopes, [file, api]);
  expect(conversionType(file.moduleScope, 'Handler', scopes)).toMatchObject({
    type: 'Delegate',
    filePath: 'Api.cs',
  });
});

describe('populateCsharpNamespacePrefixes', () => {
  it('stamps a file-scoped namespace on the sidecar without touching qualifiedName', () => {
    const parsed = parse(`namespace B;\npublic class Foo { public Foo() {} }`, 'B/Foo.cs');
    const foo = parsed.localDefs.find(
      (d) => d.type === 'Class' && d.qualifiedName?.endsWith('Foo'),
    );
    expect(foo?.namespacePrefix).toBe('B');
    expect(foo?.qualifiedName).toBe('Foo');
  });

  it('stamps a block-scoped nested namespace path', () => {
    const parsed = parse(`namespace A.B { public class Foo { public Foo() {} } }`, 'A/B/Foo.cs');
    const foo = parsed.localDefs.find(
      (d) => d.type === 'Class' && d.qualifiedName?.endsWith('Foo'),
    );
    expect(foo?.namespacePrefix).toBe('A.B');
    expect(foo?.qualifiedName).toBe('Foo');
  });

  it('leaves a namespace-free type untagged', () => {
    const parsed = parse(`public class Foo { public Foo() {} }`, 'Foo.cs');
    const foo = parsed.localDefs.find((d) => d.type === 'Class');
    expect(foo?.namespacePrefix).toBeUndefined();
  });
});
