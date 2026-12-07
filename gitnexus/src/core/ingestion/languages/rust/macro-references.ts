import {
  type ParsedFile,
  type ReferenceSite,
  type Resolution,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { createReferenceLookup } from '../../resolve-references.js';
import { referenceSitesInScope } from '../../scope-extractor.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  findAllCallableBindingsInScope,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { rustProvider } from '../rust.js';
import { synthesizeRustMacroArgumentCalls } from './captures.js';
import { standardMacro, type MacroEvaluation } from './macro-evaluation.js';
import { rustLayoutCrateRootOf, rustMacroFactsOf } from './import-target.js';
import { resolveRustQualifiedFreeCall } from './qualified-call.js';

const key = (position: { startLine: number; startCol: number }) =>
  position.startLine + ':' + position.startCol;

function visibleImports(file: ParsedFile, indexes: ScopeResolutionIndexes, start: ScopeId) {
  const scopes = new Set<ScopeId>();
  for (const id of [start, ...indexes.scopeTree.getAncestors(start)]) {
    scopes.add(id);
    // A child module has its own item imports. Textual macro_rules! scope is
    // handled separately by the registry.
    if (indexes.scopeTree.getScope(id)?.kind === 'Namespace') break;
  }
  return file.parsedImports.filter((imp) => scopes.has(imp.declaredAtScope ?? file.moduleScope));
}

interface MacroLookup {
  readonly lookup: ReturnType<typeof createReferenceLookup>;
  readonly definitions: ReadonlyMap<string, MacroEvaluation>;
  readonly imports: ParsedFile['parsedImports'];
  readonly indexes: ScopeResolutionIndexes;
  readonly declarations: ReadonlyMap<string, readonly SymbolDefinition[]>;
  readonly implicitPrelude: boolean;
  readonly standardRoot: boolean;
}

const STD_PATH = /^(?:::)?std::(?:r#)?(\w+)$/u;

function standardFromPath(path: string, context: MacroLookup): MacroEvaluation | undefined {
  const match = STD_PATH.exec(path);
  const visible = path.startsWith('::') ? context.implicitPrelude : context.standardRoot;
  if (match && visible) return standardMacro(match[1]);
}

function importedStandard(name: string, context: MacroLookup): MacroEvaluation | undefined {
  const sources = context.imports.filter((imp) => 'localName' in imp && imp.localName === name);
  if (sources.length) {
    return sources.length === 1 ? standardFromPath(sources[0].targetRaw, context) : undefined;
  }
  if (context.implicitPrelude && !context.imports.some((imp) => imp.kind === 'wildcard'))
    return standardMacro(name);
}

/** Registry name fallbacks do not establish macro visibility. In a textual scope
 * the last preceding definition wins, including two definitions on one line. */
function resolveEvaluation(
  path: string,
  site: ReferenceSite,
  file: ParsedFile,
  context: MacroLookup,
): MacroEvaluation | undefined {
  if (path.includes('::') && !path.startsWith('crate::')) return standardFromPath(path, context);
  const name = path.replace(/^r#/u, '');
  const candidates = context
    .lookup({ ...site, kind: 'macro', name })
    .filter((candidate) =>
      candidate.evidence.some(({ kind }) => kind === 'local' || kind === 'import'),
    );
  if (!candidates.length) return importedStandard(name, context);
  const def = selectedMacro(candidates, file, name, site);
  if (!def || !def.declarationRange) {
    // A later textual declaration cannot shadow a prelude macro yet. A name
    // also declared elsewhere may still arrive from an outer textual scope.
    const all = context.declarations.get(name) ?? [];
    if (
      all.length &&
      all.every(
        (d) =>
          d.filePath === file.filePath &&
          d.declarationRange &&
          precedes(site.atRange, d.declarationRange),
      )
    )
      return importedStandard(name, context);
    return;
  }
  if (!importsPermitMacro(name, def, context)) return;
  const evaluation = context.definitions.get(def.filePath + ':' + key(def.declarationRange));
  if (!evaluation || 'rules' in evaluation) return evaluation;
  const visible = evaluation.absolute ? context.implicitPrelude : context.standardRoot;
  return visible ? evaluation : undefined;
}

function importsPermitMacro(name: string, def: SymbolDefinition, context: MacroLookup): boolean {
  const sources = context.imports.filter((imp) => 'localName' in imp && imp.localName === name);
  if (!sources.length) {
    // A macro glob and the macro prelude can make an unqualified name ambiguous (E0659).
    if (name.startsWith('crate::')) return true;
    for (const imp of context.imports) {
      if (imp.kind !== 'wildcard') continue;
      const at = imp.atRange;
      if (!at || !imp.declaredAtScope || standardMacro(name)) return false;
      const edges = context.indexes.imports.edgesAt(imp.declaredAtScope) ?? [];
      if (
        !edges.some(
          (edge) =>
            edge.atRange &&
            key(edge.atRange) === key(at) &&
            edge.targetFile !== null &&
            edge.linkStatus !== 'unresolved',
        )
      )
        return false;
    }
    return true;
  }
  return sources.every(
    (imp) =>
      imp.declaredAtScope &&
      context.indexes.bindings
        .get(imp.declaredAtScope)
        ?.get(name)
        ?.some(
          (binding) =>
            binding.def.nodeId === def.nodeId &&
            binding.via?.atRange &&
            binding.via.linkStatus !== 'unresolved' &&
            imp.atRange &&
            key(binding.via.atRange) === key(imp.atRange),
        ),
  );
}

function selectedMacro(
  candidates: readonly Resolution[],
  file: ParsedFile,
  name: string,
  site: ReferenceSite,
) {
  const local = candidates.every(
    ({ def, evidence }) =>
      def.filePath === file.filePath &&
      def.qualifiedName?.split('.').at(-1) === name &&
      evidence.some(({ kind }) => kind === 'local'),
  );
  if (!local) return candidates.length === 1 ? candidates[0].def : undefined;
  let latest: SymbolDefinition | undefined;
  for (const { def } of candidates) {
    const at = def.declarationRange;
    if (
      at &&
      precedes(at, site.atRange) &&
      (!latest?.declarationRange || precedes(latest.declarationRange, at))
    )
      latest = def;
  }
  return latest;
}

const precedes = (a: ReferenceSite['atRange'], b: ReferenceSite['atRange']) =>
  a.startLine < b.startLine || (a.startLine === b.startLine && a.startCol < b.startCol);

/** Promote evaluated expressions only after textual and imported macro bindings are available. */
export const resolveRustMacroArguments: NonNullable<ScopeResolver['resolveDependentReferences']> = (
  files,
  indexes,
  workspace,
  paths,
) => {
  const replacements = new Map<string, readonly ReferenceSite[]>();
  const definitions = new Map<string, MacroEvaluation>();
  const declarations = new Map<string, SymbolDefinition[]>();
  const lookup = createReferenceLookup({ scopes: indexes, ownedMembersByOwner: () => [] });
  const crateOf = (file: ParsedFile) =>
    rustLayoutCrateRootOf(file.filePath, { parsedFiles: files }, paths);
  const opaqueCrates = new Set(
    files.filter((file) => rustMacroFactsOf(file).uncertainPrelude).map(crateOf),
  );
  const unexpandedCrates = new Set(
    files.filter((file) => rustMacroFactsOf(file).unexpandedItems).map(crateOf),
  );
  for (const file of files) {
    for (const def of file.localDefs) {
      const name = def.type === 'Macro' && def.qualifiedName?.split('.').at(-1);
      if (name) {
        const defs = declarations.get(name) ?? [];
        defs.push(def);
        declarations.set(name, defs);
      }
    }
    for (const [at, behavior] of Object.entries(rustMacroFactsOf(file).definitions ?? {}))
      definitions.set(file.filePath + ':' + at, behavior);
  }

  for (const file of files) {
    if (
      unexpandedCrates.size &&
      (unexpandedCrates.has(null) || unexpandedCrates.has(crateOf(file)))
    )
      continue;
    const inputs = rustMacroFactsOf(file).invocations;
    const implicitPrelude =
      !opaqueCrates.size || (!opaqueCrates.has(null) && !opaqueCrates.has(crateOf(file)));
    const additions: ReferenceSite[] = [];
    const importsByScope = new Map<ScopeId, ParsedFile['parsedImports']>();
    function importsAt(scope: ScopeId) {
      let imports = importsByScope.get(scope);
      if (!imports) {
        imports = visibleImports(file, indexes, scope);
        importsByScope.set(scope, imports);
      }
      return imports;
    }
    const rootIsStd = (site: ReferenceSite) =>
      implicitPrelude &&
      lookupNameClaim(site.inScope, 'std', indexes, { position: site.atRange, purpose: 'type' })
        .status === 'absent' &&
      !importsAt(site.inScope).some(
        (imp) => imp.kind === 'wildcard' || ('localName' in imp && imp.localName === 'std'),
      );
    const qualified = (site: ReferenceSite) =>
      resolveRustQualifiedFreeCall(site, file, indexes, workspace, paths);

    const ordinary = file.referenceSites.filter(
      (site) =>
        !(
          site.kind === 'call' &&
          /^(?:::)?std\s*::/u.test(site.rawQualifiedName ?? '') &&
          rootIsStd(site) &&
          !qualified(site)
        ),
    );
    for (const site of ordinary) {
      const input = site.kind === 'macro' && inputs?.[key(site.atRange)];
      if (!input) continue;
      const context = {
        lookup,
        definitions,
        declarations,
        indexes,
        imports: importsAt(site.inScope),
        implicitPrelude,
        standardRoot: rootIsStd(site),
      };
      const captures = synthesizeRustMacroArgumentCalls(input, (path) =>
        resolveEvaluation(path, site, file, context),
      );
      additions.push(
        ...referenceSitesInScope(
          captures,
          file.filePath,
          site.inScope,
          rustProvider,
          indexes.scopeTree,
        ),
      );
    }
    const proven = additions.filter((site) => {
      if (site.rawQualifiedName) return qualified(site) !== undefined;
      if (site.callForm !== 'free') return true;
      return (
        findAllCallableBindingsInScope(site.inScope, site.name, indexes, {
          position: site.atRange,
          purpose: 'value',
          callee: true,
        }).length === 1
      );
    });
    if (proven.length || ordinary.length !== file.referenceSites.length)
      replacements.set(file.filePath, ordinary.concat(proven));
  }
  return replacements;
};
