import { expect, it } from 'vitest';
import { finalizeScopeModel } from '../../../../src/core/ingestion/finalize-orchestrator.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { cppScopeResolver } from '../../../../src/core/ingestion/languages/cpp/scope-resolver.js';
import {
  cppNamespaceAliasCall,
  populateCppTypeAliasScopes,
} from '../../../../src/core/ingestion/languages/cpp/type-aliases.js';
import { populateCppUsingBindings } from '../../../../src/core/ingestion/languages/cpp/using-bindings.js';

it('indexes each inline namespace once and finds a function through the outer alias', () => {
  const depth = 32;
  const source = Array.from(
    { length: depth },
    (_, i) => `${i ? 'inline ' : ''}namespace n${i} { void f${i}();`,
  );
  const name = `f${depth - 1}`;
  source.push('}'.repeat(depth), 'namespace api = n0;', `void caller() { api::${name}(); }`);
  const parsed = extractParsedFile(
    cppScopeResolver.languageProvider,
    source.join('\n'),
    'deep.cpp',
  );
  if (!parsed) throw new Error('Expected a C++ file');
  cppScopeResolver.populateOwners(parsed);
  const indexes = finalizeScopeModel([parsed]);
  populateCppUsingBindings([parsed], indexes);

  // Count namespace scans during index construction, independent of wall time.
  // Copying each function to every ancestor takes depth * (depth + 1) / 2 scans.
  let scans = 0;
  const scopes = parsed.scopes.map((scope) => ({
    ...scope,
    get bindings() {
      if (scope.kind === 'Namespace') scans++;
      return scope.bindings;
    },
  }));
  populateCppTypeAliasScopes([{ ...parsed, scopes }], indexes);
  expect(scans).toBe(depth);

  const call = parsed.referenceSites.find((site) => site.kind === 'call' && site.name === name);
  if (!call) throw new Error('Expected a call through api');
  const hit = cppNamespaceAliasCall('api', name, call.inScope, indexes, call.atRange);
  expect(
    hit?.declarations.filter(hit.visible).map((def) => def.declarationRange?.startLine),
  ).toEqual([depth]);
});
