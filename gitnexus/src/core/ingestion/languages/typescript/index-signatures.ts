import type { ParsedFile, ScopeId, SymbolDefinition } from 'gitnexus-shared';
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
  key: IndexKeyType;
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
  if (name?.type === 'string') return literalMethodName(name);
}

function isNamedProperty(node: SyntaxNode): boolean {
  if (node.type !== 'property_signature' && node.type !== 'method_signature') return false;
  const key = memberName(node);
  return key !== undefined && String(Number(key)) !== key;
}

function resultSpelling(member: SyntaxNode): string | undefined {
  const value = member.childForFieldName('type')?.lastNamedChild;
  if (value?.type === 'type_identifier' || value?.type === 'predefined_type')
    return canonicalTypeScriptName(value.text);
}

function signatureFromMembers(body: SyntaxNode): IndexSignature | undefined {
  const members = body.namedChildren.filter((child) => child.type !== 'comment');
  const signature = members.find((child) => child.type === 'index_signature');
  if (!signature || members.some((member) => member !== signature && !isNamedProperty(member)))
    return;
  const key = indexKeyType(signature.childForFieldName('index_type')?.text);
  if (!key) return;
  const fact: IndexSignature = { key };
  if (members.length > 1) {
    // An ordinary identifier such as tag can shadow a string signature. It
    // cannot shadow a numeric signature, whose keys are numerical property names.
    if (key !== 'number') return;
    fact.namedProperties = members
      .filter((member) => member !== signature)
      .map((member) => ({
        name: memberName(member),
        value: member.type === 'property_signature' ? resultSpelling(member) : undefined,
      }));
  }
  fact.value = resultSpelling(signature);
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

/** Merging can contribute named properties in another file or a module augmentation. */
export function indexTsSignatures(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const signatures = files.flatMap(declaredSignatures);
  if (!signatures.length) return;
  const names = new Set(signatures.map(({ def }) => simpleName(def)));
  const seen = new Set<string>();
  const merged = new Set<string>();
  for (const file of files) {
    for (const def of file.localDefs) {
      const name = simpleName(def);
      if (!name || !names.has(name) || !signatureDeclarations.has(def.type)) continue;
      if (seen.has(name)) merged.add(name);
      seen.add(name);
    }
  }
  const byId = new Map<string, DeclaredSignature>();
  for (const signature of signatures) {
    const name = simpleName(signature.def);
    if (name && !merged.has(name)) byId.set(signature.def.nodeId, signature);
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
