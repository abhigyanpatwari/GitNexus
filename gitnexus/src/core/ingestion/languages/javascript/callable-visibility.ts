import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import {
  lookupLexicalName,
  type BindingRef,
  type ParsedFile,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim, qualifiedNameFallbackIds } from '../../scope-resolution/scope/walkers.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import {
  declarationPrograms,
  indexScriptNullModes,
  visiblePrograms,
} from '../typescript/global-declarations.js';
import {
  topLevelDeclarationsAreProgramGlobal,
  type ModuleConfig,
} from '../typescript/module-exports.js';
import { declarationScope } from '../typescript/module-kind.js';
import { nodePackageType } from '../typescript/workspace-packages.js';

type ScriptLookup = (caller: ScopeId, candidate: SymbolDefinition) => boolean;
const lookups = new WeakMap<ScopeResolutionIndexes['scopeTree'], ScriptLookup>();
const configs = new WeakMap<readonly ParsedFile[], Required<ModuleConfig>>();

export function rememberJsProjects(files: readonly ParsedFile[], config?: Required<ModuleConfig>) {
  if (config) configs.set(files, config);
  else configs.delete(files);
}

/** Share project selection between constructor, free-call and receiver checks.
 * In default strict mode, defer the index until a cross-file script lookup. */
export function indexJsScriptVisibility(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
) {
  const config = configs.get(files);
  let programs = indexScriptNullModes(files, indexes, config);
  let sources: Map<string, ParsedFile> | undefined;
  lookups.set(indexes.scopeTree, (caller, candidate) => {
    sources ??= new Map(files.map((file) => [file.filePath, file]));
    const target = sources.get(candidate.filePath);
    const name = candidate.qualifiedName;
    if (!name || !target || !declarationScope(target.captureSideChannel)?.scriptUnlessConfigured)
      return false;
    const origin = sources.get(indexes.scopeTree.getScope(caller)?.filePath ?? '');
    if (!origin) return false;
    const binding = lookupLexicalName(target.moduleScope, name, { scopes: indexes.scopeTree });
    if (soleBindingDefinition(binding.bindings)?.nodeId !== candidate.nodeId) return false;
    programs ??= declarationPrograms(files, indexes, config);
    const { membership, projectOf, standalone } = programs;
    const from = membership?.get(origin);
    const to = membership?.get(target);
    if (membership && (!from || !to)) return false;
    const owner = projectOf(origin);
    const visible = visiblePrograms(owner, from, standalone);
    const projects = visible.includes(owner) ? [owner] : visible;
    return (
      projects.length > 0 &&
      projects.every(
        (project) =>
          (to ? to.has(project) : project === projectOf(target)) &&
          // With no compiler program, Node wraps each explicit CommonJS file.
          // Configured programs supply their own script detection rules.
          (typeof project !== 'string' ||
            nodePackageType(target.filePath, config?.nodeWorkspacePackages) !== false) &&
          topLevelDeclarationsAreProgramGlobal(
            target,
            config,
            typeof project === 'string' ? null : project,
          ),
      )
    );
  });
  const classes = scriptClassIds(files, indexes);
  if (classes) for (const file of files) bindScriptCallableOwners(file, indexes, classes);
}

// A nested or imported class cannot be a script global. Collect local module
// bindings once so repeated member names never rescan unrelated declarations.
function scriptClassIds(files: readonly ParsedFile[], indexes: ScopeResolutionIndexes) {
  let classes: Map<string, string[]> | undefined;
  for (const file of files) {
    if (!declarationScope(file.captureSideChannel)?.scriptUnlessConfigured) continue;
    if (indexes.nameFallbackFiles?.has(file.filePath) === false) continue;
    const module = indexes.scopeTree.getScope(file.moduleScope);
    if (!module) continue;
    for (const [name, refs] of module.bindings) {
      const def = soleBindingDefinition(refs);
      if (def?.type !== 'Class' || def.filePath !== file.filePath || def.qualifiedName !== name)
        continue;
      classes ??= new Map();
      const ids = classes.get(name) ?? [];
      ids.push(def.nodeId);
      classes.set(name, ids);
    }
  }
  return classes;
}

function scriptMemberOwners(file: ParsedFile, classes: ReadonlyMap<string, readonly string[]>) {
  let names: Set<string> | undefined;
  for (const fact of file.callableFlowSites ?? []) {
    let path: string | undefined;
    if (fact.kind === 'seed') path = fact.targetQualifiedName;
    else if ('source' in fact) path = fact.source.qualifiedName;
    if (!path) continue;
    const dot = path.indexOf('.');
    if (dot <= 0 || dot !== path.lastIndexOf('.')) continue;
    const name = path.slice(0, dot);
    if (!classes.has(name)) continue;
    names ??= new Set();
    names.add(name);
  }
  return names;
}

// A saved method or callback argument needs the same script visibility
// evidence as a direct call. Local bindings retain their own receiver.
function bindScriptCallableOwners(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  classes: ReadonlyMap<string, readonly string[]>,
) {
  if (indexes.nameFallbackFiles?.has(file.filePath) === false) return;
  const names = scriptMemberOwners(file, classes);
  if (!names) return;
  const additions = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  for (const name of names) {
    const claim = lookupNameClaim(file.moduleScope, name, indexes, { purpose: 'value' });
    if (claim.status !== 'absent' || claim.typeBinding) continue;
    const def = visibleScriptClass(
      classes.get(name) ?? [],
      file.moduleScope,
      file.filePath,
      indexes,
    );
    if (!def) continue;
    const bucket = additions.get(file.moduleScope) ?? new Map<string, BindingRef[]>();
    bucket.set(name, [{ def, origin: 'namespace' }]);
    additions.set(file.moduleScope, bucket);
  }
}

export function jsScriptVisible(
  caller: ScopeId,
  candidate: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): boolean {
  return lookups.get(indexes.scopeTree)?.(caller, candidate) ?? false;
}

/** A classic script can share a class with other scripts in its program.
 * A module's unimported exports never supply the base of a derived class. */
export const visibleScriptBase: NonNullable<ScopeResolver['resolveImplicitInheritanceBase']> = (
  name,
  owner,
  scopes,
  site,
) => {
  if (site)
    return visibleScriptClass(
      qualifiedNameFallbackIds(name, site.inScope, scopes),
      site.inScope,
      owner.filePath,
      scopes,
    );
};

function visibleScriptClass(
  ids: readonly string[],
  caller: ScopeId,
  file: string,
  scopes: ScopeResolutionIndexes,
) {
  let result: SymbolDefinition | undefined;
  for (const id of ids) {
    const candidate = scopes.defs.get(id);
    if (candidate?.type !== 'Class' || candidate.filePath === file) continue;
    if (!jsScriptVisible(caller, candidate, scopes)) continue;
    if (result) return;
    result = candidate;
  }
  return result;
}

/** A named expression or nested declaration is callable only from its lexical scope.
 * Cross-file fallback requires a real global binding in a shared classic script. */
export const isJsSelfBoundCallableFallbackPlausible: NonNullable<
  ScopeResolver['isGlobalNameFallbackPlausible']
> = ({ scopes, callerParsed, candidate, parsedFileOf, site }) => {
  const parsed = parsedFileOf(candidate.filePath);
  if (!parsed) return true;
  if (callerParsed.filePath !== candidate.filePath)
    return !!site.inScope && !!scopes && jsScriptVisible(site.inScope, candidate, scopes);
  const tree = scopes?.scopeTree ?? {
    getScope: (id: ScopeId) => parsed.scopes.find((scope) => scope.id === id),
  };
  const binding = lookupLexicalName(
    site.inScope ?? parsed.moduleScope,
    simpleQualifiedName(candidate) ?? site.name,
    { scopes: tree },
    {
      purpose: 'value',
      callee: true,
      skipEnclosingClasses: true,
    },
  );
  return soleBindingDefinition(binding.bindings)?.nodeId === candidate.nodeId;
};
