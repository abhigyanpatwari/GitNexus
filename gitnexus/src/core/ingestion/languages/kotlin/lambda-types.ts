import type { ParsedFile, Range, Scope, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { isJvmSourceVisible } from '../jvm/source-visibility.js';
import { kotlinLambdaType } from './arity-metadata.js';
import type { KotlinCaptureSideChannel } from './capture-side-channel.js';
import {
  declarationPosition,
  declarationVisibility,
  getKotlinPackageFact,
} from './package-facts.js';

type Visibility = ReturnType<typeof declarationVisibility>;
export interface KotlinLambdaFacts {
  readonly declarations: [string, Visibility][];
  readonly tails: [string, string][];
}

export const kotlinLambdaFacts = new Map<string, KotlinLambdaFacts>();
export function setKotlinLambdaFacts(file: string, facts: KotlinLambdaFacts): void {
  if (facts.declarations.length || facts.tails.length) kotlinLambdaFacts.set(file, facts);
  else kotlinLambdaFacts.delete(file);
}
const callableTails = new WeakMap<SymbolDefinition, string>();

export function captureLambdaType(
  facts: KotlinLambdaFacts,
  node: SyntaxNode | undefined,
  name: Range | undefined,
): void {
  if (!node || !name || node.hasError) return;
  const accepts =
    node.type === 'type_alias'
      ? kotlinLambdaType(node) === true
      : node.children.some((child) => child.type === 'fun');
  if (accepts) facts.declarations.push([declarationPosition(name), declarationVisibility(node)]);
}

export function resolvedLambdaTailName(def: SymbolDefinition): string | undefined {
  return callableTails.get(def);
}

const factsOf = (file: ParsedFile) =>
  (file.captureSideChannel as KotlinCaptureSideChannel | undefined)?.lambdaTypes;

function packageSpelling(file: ParsedFile, name: string): string | undefined {
  const pkg = getKotlinPackageFact(file.filePath);
  if (pkg?.status === 'known') return pkg.packageName ? pkg.packageName + '.' + name : name;
}

type Aliases = Map<string, SymbolDefinition[]>;

/** The package-sibling index holds classes, while top-level aliases are owned
 * by module scopes. Index them once by their exact package-qualified name. */
function indexAliases(files: readonly ParsedFile[]): Aliases {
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

function visibleAliases(file: ParsedFile, name: string, aliases: Aliases): SymbolDefinition[] {
  if (name.includes('.')) return aliases.get(name) ?? [];
  const imports = file.parsedImports.filter(
    (entry) => 'localName' in entry && entry.localName === name,
  );
  if (imports.length) return imports.flatMap((entry) => aliases.get(entry.targetRaw) ?? []);
  const own = aliases.get(packageSpelling(file, name) ?? '');
  if (own) return own;
  return file.parsedImports.flatMap((entry) =>
    entry.kind === 'wildcard' ? (aliases.get(entry.targetRaw.slice(0, -1) + name) ?? []) : [],
  );
}

function isVisibleLambdaType(
  def: SymbolDefinition,
  from: string,
  declarations: ReadonlyMap<string, Map<string, Visibility>>,
): boolean {
  const visibility =
    def.nameRange && declarations.get(def.filePath)?.get(declarationPosition(def.nameRange));
  if (!visibility) return false;
  return (
    from === def.filePath ||
    (visibility !== 'private' && isJvmSourceVisible(from, def.filePath, visibility))
  );
}

interface LambdaTypeIndex {
  readonly scopes: ScopeResolutionIndexes;
  readonly aliases: Aliases;
  readonly declarations: ReadonlyMap<string, Map<string, Visibility>>;
}

function acceptsNominalType(
  name: string,
  scope: Scope,
  def: SymbolDefinition,
  file: ParsedFile,
  index: LambdaTypeIndex,
): boolean {
  // A type parameter can hide a same-spelled classifier or the built-in Any.
  if (def.typeParameters?.some((parameter) => parameter.name === name)) return false;
  const claim = lookupNameClaim(scope.id, name, index.scopes, {
    purpose: 'type',
    position: def.nameRange,
  });
  if (claim.status === 'blocked') return false;
  const candidates = claim.bindings.length
    ? claim.bindings.map((ref) => ref.def)
    : visibleAliases(file, name, index.aliases);
  if (!candidates.length)
    return claim.status === 'absent' && (name === 'Any' || name === 'kotlin.Any');
  const first = candidates[0];
  return (
    candidates.every((candidate) => candidate.nodeId === first.nodeId) &&
    isVisibleLambdaType(first, file.filePath, index.declarations)
  );
}

function linkFileTails(
  file: ParsedFile,
  tails: ReadonlyMap<string, string>,
  index: LambdaTypeIndex,
): void {
  for (const scope of file.scopes) {
    for (const def of scope.ownedDefs) {
      const name = def.nameRange && tails.get(declarationPosition(def.nameRange));
      if (!name) continue;
      const label = def.variadicParameter?.requiredAfter?.at(-1);
      if (label && acceptsNominalType(name, scope, def, file, index)) {
        callableTails.set(def, label);
      } else callableTails.delete(def);
    }
  }
}

/** Resolve named tail types from the declaring file after imports and package
 * siblings are available. Callsite files may have entirely different imports. */
export function linkKotlinLambdaTypes(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const pending = files.flatMap((file) => {
    const tails = factsOf(file)?.tails;
    return tails?.length ? [{ file, tails: new Map(tails) }] : [];
  });
  if (!pending.length) return;
  const aliases = indexAliases(files);
  const declarations = new Map(
    files.map((file) => [file.filePath, new Map(factsOf(file)?.declarations)]),
  );
  const index = { scopes: indexes, aliases, declarations };
  for (const { file, tails } of pending) linkFileTails(file, tails, index);
}
