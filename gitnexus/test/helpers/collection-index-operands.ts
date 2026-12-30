import { compareCodeUnits } from '../../tools/compiler-conformance/compare.mjs';
import type { ResolutionTests } from './resolution-matrix.js';
import { getRelationships } from './resolution-graph.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ParsedFile, ScopeId } from 'gitnexus-shared';
import type { finalizeScopeModel } from '../../src/core/ingestion/finalize-orchestrator.js';
import type { ScopeResolver } from '../../src/core/ingestion/scope-resolution/contract/scope-resolver.js';
import type { foldReceiverChain } from '../../src/core/ingestion/scope-resolution/passes/compound-receiver.js';
import type { buildWorkspaceResolutionIndex } from '../../src/core/ingestion/scope-resolution/workspace-index.js';
import type { decodeReceiverChain } from '../../src/core/ingestion/utils/receiver-chain-codec.js';
import type { isLanguageAvailable } from '../../src/core/tree-sitter/parser-loader.js';
import type {
  loadParsedFilesForPaths,
  persistParsedFileChunk,
} from '../../src/storage/parsedfile-store.js';

export interface IndexCase {
  readonly language: SupportedLanguages;
  readonly file: string;
  readonly owner?: string;
  readonly source: string;
  readonly calls: readonly string[];
  readonly readMembers?: readonly string[];
  readonly reads?: Readonly<Record<string, readonly string[]>>;
}

// The source and built providers have separate private accumulator types.
// Pair each resolver with the extractor from its own build.
interface IndexReplay<Provider> {
  file: string;
  resolver: Pick<
    ScopeResolver,
    | 'language'
    | 'applyCaptureSideChannel'
    | 'populateOwners'
    | 'populateNamespaceSiblings'
    | 'elementTypeOf'
    | 'loadResolutionConfig'
  > & { languageProvider: Provider };
  callers: readonly string[];
  expected: readonly (string | undefined)[];
  withoutFacts?: readonly (string | undefined)[];
}

// This replay supplies the provider hook and source position. Each build
// creates its own private operand checker inside foldReceiverChain.
type IndexFoldOptions = Pick<
  NonNullable<Parameters<typeof foldReceiverChain>[4]>,
  'elementTypeOf' | 'lookupPosition'
>;

interface IndexRuntime<Provider> {
  finalizeScopeModel: typeof finalizeScopeModel;
  buildWorkspaceResolutionIndex: typeof buildWorkspaceResolutionIndex;
  foldReceiverChain(
    chain: ReturnType<typeof decodeReceiverChain>,
    inScope: ScopeId,
    scopes: ReturnType<typeof finalizeScopeModel>,
    index: ReturnType<typeof buildWorkspaceResolutionIndex>,
    options: IndexFoldOptions,
  ): ReturnType<typeof foldReceiverChain>;
  decodeReceiverChain: typeof decodeReceiverChain;
  extractParsedFile(provider: Provider, source: string, file: string): ParsedFile | undefined;
  persistParsedFileChunk: typeof persistParsedFileChunk;
  loadParsedFilesForPaths: typeof loadParsedFilesForPaths;
  isLanguageAvailable: typeof isLanguageAvailable;
}

export function registerCollectionCases<
  Provider extends Pick<ScopeResolver['languageProvider'], 'collectCaptureSideChannel'>,
>(
  { describe, register, expect, useFixture }: ResolutionTests,
  cases: readonly IndexCase[],
  replays: readonly IndexReplay<Provider>[],
  {
    finalizeScopeModel,
    buildWorkspaceResolutionIndex,
    foldReceiverChain,
    decodeReceiverChain,
    extractParsedFile,
    persistParsedFileChunk,
    loadParsedFilesForPaths,
    isLanguageAvailable,
  }: IndexRuntime<Provider>,
) {
  for (const fixture of cases) {
    describe.skipIf(!isLanguageAvailable(fixture.language))(
      `${fixture.file} subscript receivers`,
      () => {
        const result = useFixture(
          'collection-index-operands',
          { [fixture.file]: fixture.source },
          { workerPoolSize: 1, skipGraphPhases: true },
          120_000,
        );
        register({
          title: 'reaches the element method only for supported or indeterminate keys',
          run() {
            const edges = getRelationships(result(), 'CALLS').filter(
              (edge) => edge.target === 'save',
            );
            expect(
              edges
                .map((edge) => [edge.source, edge.rel.targetId])
                .sort((left, right) => compareCodeUnits(left.join(), right.join())),
            ).toEqual(
              fixture.calls
                .map((caller) => [
                  caller,
                  `${fixture.language === SupportedLanguages.Rust ? 'Function' : 'Method'}:${fixture.file}:${fixture.owner ?? 'User'}.save#0`,
                ])
                .sort((left, right) => compareCodeUnits(left.join(), right.join())),
            );
          },
        });
        const reads = fixture.reads;
        if (reads) {
          register({
            title: 'preserves valid member reads and removes those beyond a rejected index',
            run() {
              const accesses = getRelationships(result(), 'ACCESSES').filter(
                (edge) => fixture.readMembers?.includes(edge.target) ?? true,
              );
              for (const [caller, expected] of Object.entries(reads)) {
                const targets = accesses
                  .filter((edge) => edge.source === caller)
                  .map((edge) => edge.rel.targetId.split(':').at(-1)?.split('#')[0])
                  .sort(compareCodeUnits);
                expect(targets, caller).toEqual(expected);
              }
            },
          });
        }
      },
    );
  }

  function foldedIndexOwners(
    file: ParsedFile,
    resolver: IndexReplay<Provider>['resolver'],
    callers: readonly string[],
  ) {
    resolver.applyCaptureSideChannel?.(file);
    resolver.populateOwners(file);
    const scopes = finalizeScopeModel([file]);
    resolver.populateNamespaceSiblings?.([file], scopes, { fileContents: new Map() });
    const workspace = buildWorkspaceResolutionIndex([file]);
    return callers.map((name) => {
      const range = file.localDefs.find((def) => def.qualifiedName === name)?.declarationRange;
      const site = file.referenceSites.find(
        (ref) =>
          ref.kind === 'call' &&
          ref.name === 'save' &&
          range &&
          ref.atRange.startLine >= range.startLine &&
          ref.atRange.endLine <= range.endLine,
      );
      if (!site) throw new Error(`Missing save call in ${file.filePath}:${name}`);
      if (!site.receiverChain) return undefined;
      const chain = decodeReceiverChain(site.receiverChain);
      return foldReceiverChain(chain, site.inScope, scopes, workspace, {
        elementTypeOf: resolver.elementTypeOf,
        lookupPosition: site.atRange,
      })?.qualifiedName;
    });
  }

  for (const row of replays) {
    register({
      skip: !isLanguageAvailable(row.resolver.language),
      title: `restores the index evidence for ${row.file} from parsed-file storage`,
      async run() {
        const fixture = cases.find(({ file }) => file === row.file);
        if (!fixture) throw new Error('Missing fixture for ' + row.file);
        const resolver = row.resolver;
        const dir = await mkdtemp(path.join(tmpdir(), 'gitnexus-index-shard-'));
        try {
          const provider = resolver.languageProvider;
          const extracted = extractParsedFile(provider, fixture.source, row.file);
          if (!extracted) throw new Error('Missing parsed result for ' + row.file);
          const cold = {
            ...extracted,
            captureSideChannel: provider.collectCaptureSideChannel?.(row.file),
          };
          await persistParsedFileChunk(dir, 'index-operands', [cold]);
          expect(foldedIndexOwners(cold, resolver, row.callers)).toEqual(row.expected);

          const stored = await loadParsedFilesForPaths(dir, new Set([row.file]));
          const warm = stored.get(row.file);
          if (!warm) throw new Error('Missing persisted result for ' + row.file);
          await resolver.loadResolutionConfig?.(dir);
          if (row.withoutFacts) {
            expect(
              foldedIndexOwners(
                { ...structuredClone(warm), captureSideChannel: undefined },
                resolver,
                row.callers,
              ),
            ).toEqual(row.withoutFacts);
          }
          expect(foldedIndexOwners(warm, resolver, row.callers)).toEqual(row.expected);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    });
  }
}
