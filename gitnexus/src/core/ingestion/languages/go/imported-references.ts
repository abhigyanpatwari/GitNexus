import {
  createOffsetLookup,
  type ParsedFile,
  type ReferenceSite,
  type Scope,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { skipGoTypeTrivia } from './interpret.js';
import { goWithoutComments } from './generic-type-parameters.js';
import { indexedCallArity } from './index-call-result.js';
import { selectGoName } from './index-scalar.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { isNamespaceNameShadowed } from '../../scope-resolution/scope/walkers.js';
import { decodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { isExportedGoName } from './name-fallback-visibility.js';
import {
  goDerivedConstant,
  prepareGoConstantBindings,
  type GoConstantFileEvidence,
} from './constant-bindings.js';
import { goNamespaceFilesAreUnique, indexGoDeclarationPackages } from './declaration-packages.js';
import { namespaceTargets } from './namespace-mirror.js';
import { createGoTypeConversionRefiner, findGoPackageDeclaration } from './type-conversions.js';

type Modules = ReadonlyMap<string, Scope>;

function moduleScopes(files: readonly ParsedFile[], indexes: ScopeResolutionIndexes): Modules {
  const modules = new Map<string, Scope>();
  for (const file of files) {
    modules.set(file.filePath, indexes.scopeTree.getScope(file.moduleScope));
  }
  return modules;
}

function constantReceiver(
  site: ReferenceSite,
  targets: ReadonlyMap<string, ReadonlySet<string>>,
  modules: Modules,
  indexes: ScopeResolutionIndexes,
): ReferenceSite | undefined {
  if (site.kind !== 'call' || !site.explicitReceiver) return undefined;
  const chain = decodeReceiverChain(site.receiverChain);
  if (chain?.steps.length !== 1 || chain.truncated) return undefined;
  // In pkg.C() the receiver is just pkg. Only pkg.C.Method() selects a value first.
  if (site.explicitReceiver.name === chain.baseReceiverName) return undefined;
  const step = chain.steps[0];
  if (step.kind !== 'field' || !isExportedGoName(step.name)) return undefined;
  const files = targets.get(chain.baseReceiverName);
  if (
    !files ||
    isNamespaceNameShadowed(chain.baseReceiverName, site.inScope, indexes, false, site.atRange)
  ) {
    return undefined;
  }
  const unique = goNamespaceFilesAreUnique(indexes, files);
  const def = unique ? findGoPackageDeclaration(step.name, files, modules) : undefined;
  if (!unique || def?.type === 'Class') {
    // An ambiguous qualifier or a type method expression supplies no implicit receiver.
    return { ...site, explicitReceiver: { ...site.explicitReceiver, typeId: null } };
  }
  const owner = def?.type === 'Const' ? goDerivedConstant(indexes, def)?.owner : undefined;
  if (!owner) return undefined;
  return {
    ...site,
    explicitReceiver: { ...site.explicitReceiver, typeId: owner.nodeId, addressable: false },
  };
}

/** In f[T](x), f may denote a value, a conversion type, or a generic function.
 * In funcs[i](x) the identifier reads a container. Keeping it as a free call
 * can bind an unrelated function shadowed by that container. */
function indexedFreeRead(
  site: ReferenceSite,
  source: { content: string },
  offset: ReturnType<typeof createOffsetLookup>,
  packageFiles: ReadonlySet<string> | undefined,
  modules: Modules,
  indexes: ScopeResolutionIndexes,
): ReferenceSite | undefined {
  if (site.kind !== 'call' || site.callForm !== 'free' || !site.nameRange) return;
  const { endLine, endCol } = site.nameRange;
  const open = skipGoTypeTrivia(source.content, offset(source, endLine, endCol));
  if (open === undefined || source.content[open] !== '[') return;
  const selected = selectGoName(
    site.name,
    { scope: site.inScope, position: site.atRange },
    indexes,
    'value',
  );
  // Names of sibling files enter the scopes after this pass, so a name that this
  // file does not declare is looked up among the declarations of its package.
  const declared =
    selected === 'predeclared'
      ? packageFiles && findGoPackageDeclaration(site.name, packageFiles, modules)
      : selected?.def;
  if (declared?.type === 'Function') {
    const end = offset(source, site.atRange.endLine, site.atRange.endCol);
    const args = goWithoutComments(source.content.slice(open, end - 1)).trimEnd();
    const spread = (args.endsWith(',') ? args.slice(0, -1).trimEnd() : args).endsWith('...');
    if (indexedCallArity(declared, site.arity ?? -1, spread) !== 'incompatible') return;
  }
  return {
    ...site,
    kind: 'read',
    callForm: undefined,
    arity: undefined,
    atRange: { ...site.atRange, endLine, endCol },
  };
}

/** An index on an imported variable reads the container. Only an instantiated
 * function can be the direct target of a package call through brackets. */
function indexedPackageRead(
  site: ReferenceSite,
  source: { content: string },
  offset: ReturnType<typeof createOffsetLookup>,
  targets: ReadonlyMap<string, ReadonlySet<string>>,
  modules: Modules,
  indexes: ScopeResolutionIndexes,
): ReferenceSite | undefined {
  const qualifier = site.explicitReceiver?.name;
  if (!qualifier || site.kind !== 'call' || !site.nameRange || !source.content) return undefined;
  const files = targets.get(qualifier);
  if (!files) return undefined;
  const { endLine, endCol } = site.nameRange;
  const after = offset(source, endLine, endCol);
  const start = skipGoTypeTrivia(source.content, after);
  if (start === undefined || source.content[start] !== '[') return undefined;
  // A local value with the same name is outside this package-level refinement.
  if (isNamespaceNameShadowed(qualifier, site.inScope, indexes, false, site.atRange))
    return undefined;
  if (
    goNamespaceFilesAreUnique(indexes, files) &&
    findGoPackageDeclaration(site.name, files, modules)?.type === 'Function'
  )
    return undefined;
  return {
    ...site,
    kind: 'read',
    callForm: undefined,
    arity: undefined,
    atRange: { ...site.atRange, endLine, endCol },
  };
}

/** Preserve the simple name for heritage consumers, but anchor a qualified
 * embed in the imported package. A same-named local type cannot satisfy it. */
function qualifiedEmbed(
  site: ReferenceSite,
  targets: ReadonlyMap<string, ReadonlySet<string>>,
  modules: Modules,
  indexes: ScopeResolutionIndexes,
): ReferenceSite | undefined {
  if (site.kind !== 'inherits' || !site.rawQualifiedName) return undefined;
  const qualifier = site.rawQualifiedName.split('.', 1)[0].trim();
  if (isNamespaceNameShadowed(qualifier, site.inScope, indexes, false, site.atRange))
    return { ...site, unresolvedInheritanceBase: true };
  const files = targets.get(qualifier);
  const base =
    files && goNamespaceFilesAreUnique(indexes, files) && isExportedGoName(site.name)
      ? findGoPackageDeclaration(site.name, files, modules)
      : undefined;
  const scope = base && modules.get(base.filePath);
  return scope ? { ...site, lookupScope: scope.id } : { ...site, unresolvedInheritanceBase: true };
}

/** A package selector can denote a constant, a conversion type, or a function.
 * Classify it after import linking so local variables and other packages cannot supply its meaning. */
export function refineGoImportedReferences(
  parsedFiles: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  fileContents: ReadonlyMap<string, string>,
): ReadonlyMap<ReferenceSite, ReferenceSite> {
  const modules = moduleScopes(parsedFiles, indexes);
  const packages = indexGoDeclarationPackages(indexes, modules, fileContents);
  const refineConversions = createGoTypeConversionRefiner(indexes, modules, fileContents);
  const replacements = new Map<ReferenceSite, ReferenceSite>();
  const evidence = new Map<string, GoConstantFileEvidence>();
  for (const file of parsedFiles) {
    const module = modules.get(file.filePath);
    const namespaces = namespaceTargets(module, indexes);
    const conversions = new Map<string, SymbolDefinition>();
    evidence.set(file.filePath, { namespaces, conversions });
    for (const [site, converted] of refineConversions(
      file.filePath,
      file.referenceSites,
      namespaces,
      conversions,
    )) {
      replacements.set(site, converted);
    }
  }
  prepareGoConstantBindings(parsedFiles, modules, indexes, fileContents, evidence);
  const offset = createOffsetLookup();
  for (const file of parsedFiles) {
    const targets = evidence.get(file.filePath)?.namespaces;
    if (!targets) continue;
    const source = { content: fileContents.get(file.filePath) ?? '' };
    const packageFiles = packages.filesFor(file.filePath);
    for (const site of file.referenceSites) {
      // Preserve the conversion pass's exact ReferenceSite and its associated type evidence.
      if (replacements.has(site)) continue;
      const typed =
        qualifiedEmbed(site, targets, modules, indexes) ??
        indexedFreeRead(site, source, offset, packageFiles, modules, indexes) ??
        indexedPackageRead(site, source, offset, targets, modules, indexes) ??
        constantReceiver(site, targets, modules, indexes);
      if (typed) replacements.set(site, typed);
    }
  }
  return replacements;
}
