import { describe, expect, it } from 'vitest';
import {
  createEagerImportVisibility,
  createGroupedImportVisibility,
  type ImportEdge,
  type ParsedFile,
  type ScopeId,
} from 'gitnexus-shared';
import { onDemandTargetLists } from '../../../src/core/ingestion/scope-resolution/graph-bridge/on-demand-targets.js';
import type { ScopeResolutionIndexes } from '../../../src/core/ingestion/model/scope-resolution-indexes.js';

const MODULE = 'module:App/View.swift' as ScopeId;
const OTHER = 'module:App/Other.swift' as ScopeId;
const importer = { filePath: 'App/View.swift', moduleScope: MODULE } as ParsedFile;
const edge = (kind: ImportEdge['kind'], targetFile: string): ImportEdge => ({
  kind,
  localName: 'Mod',
  targetExportedName: 'Mod',
  targetFile,
});
const NAMESPACE = new Set<ImportEdge['kind']>(['namespace']);
const indexesWith = (imports: ScopeResolutionIndexes['imports']) =>
  ({ imports }) as unknown as ScopeResolutionIndexes;
const via: ImportEdge = {
  kind: 'namespace',
  localName: 'Mod',
  targetExportedName: 'Mod',
  targetFile: null,
  groupsFiles: true,
};

describe('onDemandTargetLists', () => {
  it('lists each grouped statement by its shared array, then the per-file targets once', () => {
    const modList = ['Mod/A.swift', 'Mod/B.swift'];
    const restList = ['Mod/C.swift', 'Mod/D.swift'];
    const indexes = indexesWith(
      createGroupedImportVisibility(
        new Map([
          [
            MODULE,
            [
              { via, targetFiles: modList },
              edge('namespace', 'Mod/Mod.swift'),
              { via: { ...via }, targetFiles: restList },
              edge('namespace', 'Mod/Mod.swift'),
              edge('named', 'Mod/Named.swift'),
            ],
          ],
          [OTHER, [{ via: { ...via }, targetFiles: modList }]],
        ]),
      ),
    );
    const lists = onDemandTargetLists(importer, indexes, NAMESPACE);
    expect(lists).toEqual([modList, restList, ['Mod/Mod.swift']]);
    // The same array for every importer of the list: a provider can index it
    // once.
    expect(lists[0]).toBe(modList);
    const other = { filePath: 'App/Other.swift', moduleScope: OTHER } as ParsedFile;
    expect(onDemandTargetLists(other, indexes, NAMESPACE)[0]).toBe(lists[0]);
  });

  it('lists per-file targets of the given kinds only, without repeats', () => {
    const indexes = indexesWith(
      createEagerImportVisibility(
        new Map([
          [
            MODULE,
            [
              edge('namespace', 'Mod/A.swift'),
              edge('namespace', 'Mod/B.swift'),
              edge('named', 'Mod/C.swift'),
              edge('namespace', 'Mod/A.swift'),
            ],
          ],
        ]),
      ),
    );
    expect(onDemandTargetLists(importer, indexes, NAMESPACE)).toEqual([
      ['Mod/A.swift', 'Mod/B.swift'],
    ]);
  });

  it('reads nameless wildcard targets file by file: they are never a statement', () => {
    const wildcard: ImportEdge = {
      kind: 'wildcard-expanded',
      localName: '',
      targetExportedName: '',
      targetFile: null,
    };
    const indexes = indexesWith(
      createGroupedImportVisibility(
        new Map([[MODULE, [{ via: wildcard, targetFiles: ['Pkg/A.java', 'Pkg/B.java'] }]]]),
      ),
    );
    expect(
      onDemandTargetLists(importer, indexes, new Set<ImportEdge['kind']>(['wildcard-expanded'])),
    ).toEqual([['Pkg/A.java', 'Pkg/B.java']]);
    expect(onDemandTargetLists(importer, indexes, NAMESPACE)).toEqual([]);
  });
});
