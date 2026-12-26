import {
  lookupLexicalName,
  soleBindingDefinition,
  type ParsedFile,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ScopeResolver } from '../../scope-resolution/contract/scope-resolver.js';
import { qualifiedNameFallbackIds } from '../../scope-resolution/scope/walkers.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import { declarationPrograms, visiblePrograms } from '../typescript/global-declarations.js';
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
 * Defer the index until a cross-file script name actually needs it. */
export function indexJsScriptVisibility(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
) {
  const config = configs.get(files);
  let programs: ReturnType<typeof declarationPrograms> | undefined;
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
  if (!site) return;
  let result: SymbolDefinition | undefined;
  for (const id of qualifiedNameFallbackIds(name, site.inScope, scopes)) {
    const candidate = scopes.defs.get(id);
    if (candidate?.type !== 'Class' || candidate.filePath === owner.filePath) continue;
    if (!jsScriptVisible(site.inScope, candidate, scopes)) continue;
    if (result) return;
    result = candidate;
  }
  return result;
};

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
