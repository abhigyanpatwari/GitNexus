import type { ParsedFile, Range, Scope, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { isClassLike, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { isJvmSourceVisible } from '../jvm/source-visibility.js';
import { kotlinUnprovenInheritance } from './qualified-callee.js';
import { isKotlinFunInterface, kotlinLambdaType } from './arity-metadata.js';
import { typeChild } from './argument-types.js';
import type { KotlinCaptureSideChannel } from './capture-side-channel.js';
import {
  declarationPosition,
  declarationVisibility,
  getKotlinPackageFact,
} from './package-facts.js';

type Visibility = ReturnType<typeof declarationVisibility>;
export interface KotlinLambdaFacts {
  readonly declarations: [string, Visibility][];
  readonly aliases: [
    position: string,
    visibility: Visibility,
    classifier: string,
    spelling: string,
  ][];
  readonly tails: [string, string | true][];
}

export const kotlinLambdaFacts = new Map<string, KotlinLambdaFacts>();
export function setKotlinLambdaFacts(file: string, facts: KotlinLambdaFacts): void {
  if (facts.declarations.length || facts.aliases.length || facts.tails.length)
    kotlinLambdaFacts.set(file, facts);
  else kotlinLambdaFacts.delete(file);
}
// Resolve nominal types only when an outside lambda reaches that declaration.
type Tail = string | false | undefined;
const callableTails = new WeakMap<SymbolDefinition, Tail | (() => Tail)>();

export function captureLambdaType(
  facts: KotlinLambdaFacts,
  node: SyntaxNode | undefined,
  name: Range | undefined,
): void {
  if (!node || !name || node.hasError) return;
  const position = declarationPosition(name);
  const visibility = declarationVisibility(node);
  if (node.type !== 'type_alias') {
    if (isKotlinFunInterface(node)) facts.declarations.push([position, visibility]);
    return;
  }
  const target = kotlinLambdaType(node);
  if (target === true) facts.declarations.push([position, visibility]);
  else if (target) facts.aliases.push([position, visibility, target, aliasSpelling(node)]);
}

// Callable lookup uses the classifier alone. Overload ranking needs the
// target as written, including generics and nullability outside parentheses.
function aliasSpelling(node: SyntaxNode): string {
  let type = typeChild(node);
  let nullable = false;
  while (type?.type === 'nullable_type' || type?.type === 'parenthesized_type') {
    nullable ||= type.type === 'nullable_type';
    type = typeChild(type);
  }
  if (type?.type !== 'user_type') return '';
  return nullable ? type.text + '?' : type.text;
}

export function resolvedLambdaTailName(def: SymbolDefinition): Tail {
  const tail = callableTails.get(def);
  if (typeof tail !== 'function') return tail;
  const result = tail();
  callableTails.set(def, result);
  return result;
}

export function inheritLambdaTail(from: SymbolDefinition, to: SymbolDefinition): void {
  const tail = callableTails.get(from);
  if (tail !== undefined) callableTails.set(to, tail);
}

const factsOfFile = (file: ParsedFile) =>
  file.captureSideChannel as KotlinCaptureSideChannel | undefined;
const factsOf = (file: ParsedFile) => factsOfFile(file)?.lambdaTypes;

function packageSpelling(file: ParsedFile, name: string): string | undefined {
  const pkg = getKotlinPackageFact(file.filePath);
  if (pkg?.status === 'known') return pkg.packageName ? pkg.packageName + '.' + name : name;
}

type Aliases = Map<string, SymbolDefinition[]>;

/** The package-sibling index holds classes, while top-level aliases are owned
 * by module scopes. Index them once by their exact package-qualified name. */
export function indexAliases(files: readonly ParsedFile[]): Aliases {
  const aliases: Aliases = new Map();
  for (const file of files) {
    const module = file.scopes.find((scope) => scope.id === file.moduleScope);
    for (const def of module?.ownedDefs ?? []) {
      if (def.type !== 'TypeAlias' || !def.qualifiedName) continue;
      const key = packageSpelling(file, def.qualifiedName);
      if (!key) continue;
      const bucket = aliases.get(key);
      if (bucket) bucket.push(def);
      else aliases.set(key, [def]);
    }
  }
  return aliases;
}

export function visibleAliases(
  file: ParsedFile,
  name: string,
  aliases: Aliases,
): SymbolDefinition[] {
  if (name.includes('.')) return aliases.get(name) ?? [];
  const imports = file.parsedImports.filter(
    (entry) => 'localName' in entry && entry.localName === name,
  );
  if (imports.length) return imports.flatMap((entry) => aliases.get(entry.targetRaw) ?? []);
  const own = aliases.get(packageSpelling(file, name) ?? '');
  if (own) return own;
  // A wildcard-imported alias named Int loses to kotlin.Int. An explicit
  // import or same-package alias above can still shadow the default.
  if (name === 'Int') return [];
  return file.parsedImports.flatMap((entry) =>
    entry.kind === 'wildcard' ? (aliases.get(entry.targetRaw.slice(0, -1) + name) ?? []) : [],
  );
}

function privateTypeVisible(
  def: SymbolDefinition,
  from: Scope,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (def.filePath !== from.filePath) return false;
  if (!def.ownerId) return true;
  // A nested classifier belongs to its lexical owner, even in the same file.
  for (let scope: Scope | undefined = from; scope; scope = scopes.scopeTree.getParent(scope.id)) {
    if (scope.ownedDefs.some((owner) => owner.nodeId === def.ownerId)) return true;
  }
  return false;
}

function protectedTypeVisible(
  def: SymbolDefinition,
  from: Scope,
  scopes: ScopeResolutionIndexes,
): boolean | undefined {
  if (!def.ownerId) return undefined;
  // An absent base may itself derive from the protected type's owner.
  let complete = true;
  for (let scope: Scope | undefined = from; scope; scope = scopes.scopeTree.getParent(scope.id)) {
    if (scope.kind !== 'Class') continue;
    const owner = scope.ownedDefs.find((candidate) => isClassLike(candidate.type));
    if (!owner) {
      complete = false;
      continue;
    }
    const ancestors = scopes.methodDispatch.mroFor(owner.nodeId);
    if (owner.nodeId === def.ownerId || ancestors.includes(def.ownerId)) return true;
    const unproven = kotlinUnprovenInheritance(scopes);
    if (unproven.has(owner.nodeId) || ancestors.some((id) => unproven.has(id))) complete = false;
  }
  return complete ? false : undefined;
}

function isVisibleLambdaType(
  def: SymbolDefinition,
  from: Scope,
  index: LambdaTypeIndex,
  visiting = new Set<string>(),
): boolean | undefined {
  const position = def.nameRange && declarationPosition(def.nameRange);
  const alias = position && index.aliasTargets.get(def.filePath)?.get(position);
  const visibility =
    (position && index.declarations.get(def.filePath)?.get(position)) ?? alias?.visibility;
  if (!visibility) return false;
  let visible: boolean | undefined;
  if (visibility === 'private') {
    visible = privateTypeVisible(def, from, index.scopes);
  } else if (visibility === 'protected') {
    visible =
      index.sourceVisible(from.filePath, def.filePath, 'public') &&
      protectedTypeVisible(def, from, index.scopes);
  } else {
    visible =
      from.filePath === def.filePath ||
      index.sourceVisible(from.filePath, def.filePath, visibility);
  }
  if (visible !== true || !alias) return visible;
  if (visiting.has(def.nodeId)) return undefined;
  const file = index.files.get(def.filePath);
  const scope = file?.scopes.find((candidate) => candidate.id === file.moduleScope);
  if (!file || !scope) return undefined;
  visiting.add(def.nodeId);
  const result = acceptsNominalType(alias.target, scope, def, file, index, visiting);
  visiting.delete(def.nodeId);
  return result;
}

interface LambdaTypeIndex {
  readonly scopes: ScopeResolutionIndexes;
  readonly sourceVisible: typeof isJvmSourceVisible;
  readonly aliases: Aliases;
  readonly files: ReadonlyMap<string, ParsedFile>;
  readonly declarations: ReadonlyMap<string, Map<string, Visibility>>;
  readonly aliasTargets: ReadonlyMap<
    string,
    Map<string, { readonly visibility: Visibility; readonly target: string }>
  >;
}

// These standard types have no lambda conversion. An unindexed external
// nominal type may still be a SAM, so absence of a declaration gives no verdict.
export const nonCallableTypes: ReadonlySet<string> = new Set(
  [
    ...[
      'Boolean',
      'Byte',
      'Short',
      'Int',
      'Long',
      'UByte',
      'UShort',
      'UInt',
      'ULong',
      'Float',
      'Double',
      'Char',
    ].flatMap((type) => [`kotlin.${type}`, `kotlin.${type}Array`]),
    'kotlin.Array',
    'kotlin.String',
    'kotlin.Number',
    'kotlin.Nothing',
    'kotlin.Unit',
    'kotlin.text.StringBuilder',
    'java.lang.StringBuilder',
    ...[
      'Collection',
      'List',
      'Set',
      'Map',
      'MutableCollection',
      'MutableList',
      'MutableSet',
      'MutableMap',
    ].map((type) => `kotlin.collections.${type}`),
  ].flatMap((type) => [type, type.slice(type.lastIndexOf('.') + 1)]),
);

// The name index stores Owner.Action without its package. A package prefix
// is valid only when the declaration belongs to that exact package.
function packageQualifiedMember(
  parts: string[],
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  const matches: SymbolDefinition[] = [];
  for (let i = 1; i < parts.length - 1; i++) {
    const packageName = parts.slice(0, i).join('.');
    const qualifiedName = parts.slice(i).join('.');
    for (const id of scopes.qualifiedNames.get(qualifiedName)) {
      const type = scopes.defs.get(id);
      if (!type?.ownerId || !isClassLike(type.type)) continue;
      const pkg = getKotlinPackageFact(type.filePath);
      if (pkg?.status === 'known' && pkg.packageName === packageName) matches.push(type);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

// An import can bind Action directly. For Owner.Action, require every member
// to belong to the owner selected in the parameter's declaration scope.
function nestedLambdaType(
  name: string,
  scope: Scope,
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  if (!name.includes('.')) return;
  const parts = name.split('.');
  const [root, ...members] = parts;
  const claim = lookupNameClaim(scope.id, root, scopes, {
    purpose: 'type',
    position: def.nameRange,
  });
  if (claim.status === 'absent') return packageQualifiedMember(parts, scopes);
  if (claim.status !== 'resolved' || claim.bindings.length !== 1) return;
  let owner = claim.bindings[0].def;
  for (const member of members) {
    if (!owner.qualifiedName || !isClassLike(owner.type)) return;
    const nested = scopes.qualifiedNames
      .get(owner.qualifiedName + '.' + member)
      .map((id) => scopes.defs.get(id))
      .filter((type) => type?.ownerId === owner.nodeId && isClassLike(type.type));
    if (nested.length !== 1 || !nested[0]) return;
    owner = nested[0];
  }
  return owner;
}

function acceptsNominalType(
  name: string,
  scope: Scope,
  def: SymbolDefinition,
  file: ParsedFile,
  index: LambdaTypeIndex,
  visiting = new Set<string>(),
): boolean | undefined {
  // Type inference may bind an unqualified type parameter to a function type.
  if (def.typeParameters?.some((parameter) => parameter.name === name)) return undefined;
  const claim = lookupNameClaim(scope.id, name, index.scopes, {
    purpose: 'type',
    position: def.nameRange,
  });
  if (claim.status === 'blocked') return undefined;
  const candidates = claim.bindings.length
    ? claim.bindings.map((ref) => ref.def)
    : visibleAliases(file, name, index.aliases);
  if (!candidates.length) {
    if (claim.status !== 'absent') return undefined;
    const nested = nestedLambdaType(name, scope, def, index.scopes);
    if (nested) return isVisibleLambdaType(nested, scope, index, visiting);
    // Kotlin accepts a lambda wherever Any is expected, but keep the verdict
    // unknown so a more specific callable overload can still outrank Any.
    if (name === 'Any' || name === 'kotlin.Any') return undefined;
    return nonCallableTypes.has(name) ? false : undefined;
  }
  const first = candidates[0];
  return (
    candidates.every((candidate) => candidate.nodeId === first.nodeId) &&
    isVisibleLambdaType(first, scope, index, visiting)
  );
}

function linkFileTails(
  file: ParsedFile,
  tails: ReadonlyMap<string, string | true>,
  index: LambdaTypeIndex,
): void {
  for (const scope of file.scopes) {
    for (const def of scope.ownedDefs) {
      const name = def.nameRange && tails.get(declarationPosition(def.nameRange));
      if (!name) continue;
      const label = def.parameterNames?.at(-1);
      if (!label) continue;
      if (name === true) callableTails.set(def, label);
      else
        callableTails.set(def, () => {
          const accepts = acceptsNominalType(name, scope, def, file, index);
          if (accepts === undefined) return undefined;
          return accepts ? label : false;
        });
    }
  }
}

/** Resolve named tail types from the declaring file after imports and package
 * siblings are available. Callsite files may have entirely different imports. */
export function linkKotlinLambdaTypes(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  sourceVisible = isJvmSourceVisible,
): void {
  const pending = files.filter((file) => factsOf(file)?.tails.length);
  if (
    !pending.length ||
    // `dog.run({ … })` has to know whether a project function takes the lambda.
    !files.some(
      (file) =>
        factsOfFile(file)?.lambdaReceivers ||
        file.referenceSites.some((site) => site.hasTrailingLambda),
    )
  )
    return;
  const aliases = indexAliases(files);
  const fileIndex = new Map(files.map((file) => [file.filePath, file]));
  const declarations = new Map(
    files.map((file) => [file.filePath, new Map(factsOf(file)?.declarations)]),
  );
  const aliasTargets = new Map(
    files.map((file) => [
      file.filePath,
      new Map(
        factsOf(file)?.aliases?.map(([position, visibility, target]) => [
          position,
          { visibility, target },
        ]),
      ),
    ]),
  );
  const index = {
    scopes: indexes,
    sourceVisible,
    aliases,
    files: fileIndex,
    declarations,
    aliasTargets,
  };
  for (const file of pending) linkFileTails(file, new Map(factsOf(file)?.tails), index);
}
