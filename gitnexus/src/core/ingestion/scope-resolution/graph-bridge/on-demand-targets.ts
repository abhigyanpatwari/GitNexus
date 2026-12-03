/**
 * Candidate lists for `ScopeResolver.onDemandImportTargets`.
 *
 * An on-demand import (a wildcard, or a module or package import) resolves to
 * every file of the module, because any of them may supply a name. The
 * provider decides which of those files the importer takes anything from.
 * Finalized imports stay complete for name resolution; only persisted
 * File→File edges are narrowed.
 *
 * A grouped statement's files are one list shared by every importer of the
 * same module, so a provider can index a list once and answer each importer
 * by looking names up in that index, instead of visiting every file per
 * importer.
 *
 * Only imports bound at the importer's module scope are considered, so a
 * provider whose imports bind in lexical scopes must select those targets
 * itself. Nothing here reads scopes or source text: the emit phase may have
 * released both.
 */

import type { ImportEdge, ParsedFile, RelationshipType } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';

/** The candidate files of `parsed`'s imports whose edge kind is in `kinds`.
 *
 * Each grouped statement contributes its own list, the same array for every
 * importer of that list (`ImportVisibility.groupTargets`); every other
 * target joins one list of the importer's own, without repeats. A file can
 * appear in more than one list. A nameless wildcard target is never a
 * statement, so when `kinds` includes `wildcard-expanded` every target is
 * read file by file. */
export function onDemandTargetLists(
  parsed: ParsedFile,
  indexes: ScopeResolutionIndexes,
  kinds: ReadonlySet<ImportEdge['kind']>,
): readonly (readonly string[])[] {
  const lists: (readonly string[])[] = [];
  const own: string[] = [];
  const seen = new Set<string>();
  const addOwn = (targetFile: string) => {
    if (seen.has(targetFile)) return;
    seen.add(targetFile);
    own.push(targetFile);
  };
  const { imports } = indexes;
  // Wildcard targets are reached only per file, through `forEachTarget`,
  // which expands each group: a provider asking for `wildcard-expanded`
  // together with a grouped kind (such as `namespace`) gets per-importer
  // lists, not the shared group arrays. No provider combines them today.
  if (kinds.has('wildcard-expanded')) {
    imports.forEachTarget(parsed.moduleScope, (targetFile, via) => {
      if (kinds.has(via.kind)) addOwn(targetFile);
    });
  } else {
    for (const edge of imports.statementsAt(parsed.moduleScope) ?? []) {
      if (!kinds.has(edge.kind)) continue;
      const group = imports.groupTargets(edge);
      if (group !== undefined) lists.push(group);
      else if (edge.targetFile !== null) addOwn(edge.targetFile);
    }
  }
  if (own.length > 0) lists.push(own);
  return lists;
}

/** Edges that record a reference resolved into another file. */
const RESOLVED_REFERENCES: readonly RelationshipType[] = [
  'CALLS',
  'ACCESSES',
  'EXTENDS',
  'IMPLEMENTS',
];
const NO_FILES: ReadonlySet<string> = new Set();

/** `resolvedFilesOf` for `ScopeResolver.onDemandImportTargets`: the files the
 *  resolved references of a file land in (its CALLS, ACCESSES, EXTENDS and
 *  IMPLEMENTS edges in `graph`). Read once, on the first call, after the run
 *  has emitted its references; a provider that never asks pays nothing. */
export function resolvedFilesReader(
  graph: KnowledgeGraph,
): (filePath: string) => ReadonlySet<string> {
  let byFile: Map<string, Set<string>> | undefined;
  return (filePath) => {
    if (byFile === undefined) {
      byFile = new Map();
      for (const type of RESOLVED_REFERENCES)
        for (const rel of graph.iterRelationshipsByType(type)) {
          const from = graph.getNode(rel.sourceId)?.properties.filePath;
          const to = graph.getNode(rel.targetId)?.properties.filePath;
          if (!from || !to || from === to) continue;
          const files = byFile.get(from);
          if (files === undefined) byFile.set(from, new Set([to]));
          else files.add(to);
        }
    }
    return byFile.get(filePath) ?? NO_FILES;
  };
}
