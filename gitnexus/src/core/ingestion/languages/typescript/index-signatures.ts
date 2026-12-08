import type { ParsedFile, Scope, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { canonicalTypeScriptName, literalMethodName } from './identifiers.js';
import { declarationScope } from './module-kind.js';

export type IndexKeyType = 'number' | 'string' | 'symbol';
export interface IndexProperty {
  name: string;
  value?: string;
}
export interface IndexSignature {
  key?: IndexKeyType;
  value?: string;
  namedProperties?: IndexProperty[];
}
export type IndexSignatures = Record<string, IndexSignature>;
type IndexRoute = Extract<ElementAccessRoute, { kind: 'index' }>;
type Context = NonNullable<IndexRoute['declarationContext']>;
interface DeclaredSignature extends IndexSignature {
  def: SymbolDefinition;
  scope: ScopeId;
}
const signaturesByTree = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Map<string, DeclaredSignature>
>();

export function indexKeyType(spelling: string | undefined): IndexKeyType | undefined {
  if (spelling === 'number' || spelling === 'string' || spelling === 'symbol') return spelling;
}

/** Inherited members or a second call/index signature may change the result. */
function soleIndexSignature(declaration: SyntaxNode): IndexSignature | undefined {
  if (
    declaration.namedChildren.some(
      (child) => child.type === 'extends_type_clause' || child.type === 'class_heritage',
    )
  )
    return;
  const body = declaration.childForFieldName('body') ?? declaration.childForFieldName('value');
  if (!body || !['interface_body', 'object_type', 'class_body'].includes(body.type)) return;
  return signatureFromMembers(body);
}

function memberName(node: SyntaxNode): string | undefined {
  const name = node.childForFieldName('name');
  if (name?.type === 'property_identifier') return canonicalTypeScriptName(name.text);
  return literalMethodName(name);
}

function isNamedProperty(node: SyntaxNode): boolean {
  if (node.type !== 'property_signature' && node.type !== 'method_signature') return false;
  return memberName(node) !== undefined;
}

function resultSpelling(member: SyntaxNode): string | undefined {
  const value = member.childForFieldName('type')?.lastNamedChild;
  if (value?.type === 'type_identifier' || value?.type === 'predefined_type')
    return canonicalTypeScriptName(value.text);
}

function signatureFromMembers(body: SyntaxNode): IndexSignature | undefined {
  const members = body.namedChildren.filter((child) => child.type !== 'comment');
  const signature = members.find((child) => child.type === 'index_signature');
  const properties = members.filter((member) => member !== signature);
  if (properties.some((member) => !isNamedProperty(member))) return;
  const key = indexKeyType(signature?.childForFieldName('index_type')?.text);
  if (signature && !key) return;
  // A numeric property can be declared on its own, without an index signature.
  if (
    !signature &&
    !properties.some((member) => {
      const name = memberName(member);
      return name !== undefined && String(Number(name)) === name;
    })
  )
    return;
  const fact: IndexSignature = signature ? { key, value: resultSpelling(signature) } : {};
  if (properties.length) {
    fact.namedProperties = properties.map((member) => ({
      name: memberName(member),
      value: member.type === 'property_signature' ? resultSpelling(member) : undefined,
    }));
  }
  return fact;
}

export function recordIndexSignature(
  nodes: Readonly<Record<string, SyntaxNode>>,
  facts: IndexSignatures | undefined,
): IndexSignatures | undefined {
  const declaration =
    nodes['@declaration.interface'] ??
    nodes['@declaration.type_alias'] ??
    nodes['@declaration.class'];
  if (!declaration) return facts;
  const signature = soleIndexSignature(declaration);
  if (!signature) return facts;
  facts ??= {};
  facts[`${declaration.startPosition.row + 1}:${declaration.startPosition.column}`] = signature;
  return facts;
}

const signatureDeclarations = new Set(['TypeAlias', 'Interface', 'Class']);

function declaredSignatures(file: ParsedFile): DeclaredSignature[] {
  const facts = declarationScope(file.captureSideChannel)?.indexSignatures;
  if (!facts) return [];
  const declarations: DeclaredSignature[] = [];
  for (const scope of file.scopes) {
    for (const def of scope.ownedDefs) {
      const at = def.declarationRange;
      if (!at || !signatureDeclarations.has(def.type)) continue;
      const fact = facts[`${at.startLine}:${at.startCol}`];
      if (fact) declarations.push({ ...fact, def, scope: scope.id });
    }
  }
  return declarations;
}

const simpleName = (def: SymbolDefinition) => def.qualifiedName?.split('.').at(-1);

/** The top level of a module file is a scope of its own. A script file shares the
 * global scope, and a namespace, an ambient module block or `declare global` can
 * augment a declaration elsewhere. */
function isOpenScope(file: ParsedFile, scope: Scope, scopes: ReadonlyMap<ScopeId, Scope>): boolean {
  if (declarationScope(file.captureSideChannel)?.script === true) return true;
  // A class or interface owns the scope of its own body: its declaration sits in the parent.
  const host = scope.kind === 'Class' && scope.parent ? scopes.get(scope.parent) : scope;
  return host?.parent !== null;
}

interface NameDeclarations {
  total: number;
  open: number;
  /** Declarations at the top level of each module file. */
  perFile: Map<string, number>;
}

interface DeclarationCounts {
  readonly counts: Map<string, NameDeclarations>;
  /** Node ids of the open declarations. */
  readonly open: Set<string>;
}

function countDeclaration(
  tally: DeclarationCounts,
  file: ParsedFile,
  def: SymbolDefinition,
  name: string,
  isOpen: boolean,
): void {
  const known = tally.counts.get(name) ?? { total: 0, open: 0, perFile: new Map() };
  known.total++;
  if (isOpen) {
    known.open++;
    tally.open.add(def.nodeId);
  } else known.perFile.set(file.filePath, (known.perFile.get(file.filePath) ?? 0) + 1);
  tally.counts.set(name, known);
}

function countDeclarations(
  files: readonly ParsedFile[],
  names: ReadonlySet<string>,
): DeclarationCounts {
  const tally: DeclarationCounts = { counts: new Map(), open: new Set() };
  for (const file of files) {
    const scopes = new Map(file.scopes.map((scope) => [scope.id, scope]));
    for (const scope of file.scopes) {
      const isOpen = isOpenScope(file, scope, scopes);
      for (const def of scope.ownedDefs) {
        const name = simpleName(def);
        if (name !== undefined && names.has(name) && signatureDeclarations.has(def.type))
          countDeclaration(tally, file, def, name, isOpen);
      }
    }
  }
  return tally;
}

/** Declarations merge in a shared scope: one module, or any open declaration. A
 * same-named type in another module is unrelated and lexical lookup tells them apart. */
function mayMerge(known: NameDeclarations, def: SymbolDefinition, open: ReadonlySet<string>) {
  if (open.has(def.nodeId)) return known.total > 1;
  return known.open > 0 || (known.perFile.get(def.filePath) ?? 0) > 1;
}

/** Merging can contribute named properties in another file or a module augmentation. */
export function indexTsSignatures(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const signatures = files.flatMap(declaredSignatures);
  if (!signatures.length) return;
  const { counts, open } = countDeclarations(
    files,
    new Set(signatures.flatMap(({ def }) => simpleName(def) ?? [])),
  );
  const byId = new Map<string, DeclaredSignature>();
  for (const signature of signatures) {
    const known = counts.get(simpleName(signature.def) ?? '');
    if (known && !mayMerge(known, signature.def, open)) byId.set(signature.def.nodeId, signature);
  }
  signaturesByTree.set(indexes.scopeTree, byId);
}

function uniqueDeclaration(name: string, context: Context): SymbolDefinition | undefined {
  const { scope, indexes, position } = context;
  const { bindings } = lookupNameClaim(scope, name, indexes, { purpose: 'type', position });
  const first = bindings[0]?.def;
  if (first && bindings.every(({ def }) => def.nodeId === first.nodeId)) return first;
}

export function boundIndexSignature(name: string, context: Context): DeclaredSignature | undefined {
  const signatures = signaturesByTree.get(context.indexes.scopeTree);
  if (!signatures?.size) return;
  const declaration = uniqueDeclaration(name, context);
  if (declaration) return signatures.get(declaration.nodeId);
}

export function signatureElement(
  signature: DeclaredSignature,
  container: string,
  context: Context,
  value: string | undefined,
): string | undefined {
  const { def } = signature;
  if (!value) return;
  const parameter =
    def.typeParameters?.findIndex(({ name }) => canonicalTypeScriptName(name) === value) ?? -1;
  if (parameter >= 0) return typeApplicationArguments(container)?.[parameter];
  // The shared field walk will resolve this spelling at the container declaration. A
  // concrete result type from another declaration must denote the same symbol there.
  const result = uniqueDeclaration(value, {
    ...context,
    scope: signature.scope,
    position: def.declarationRange,
  });
  if (!result) return;
  const spellings = [value, ...(typeApplicationArguments(container) ?? [])];
  return spellings.find((name) => uniqueDeclaration(name, context)?.nodeId === result.nodeId);
}
