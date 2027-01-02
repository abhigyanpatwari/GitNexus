import type { MethodExtractor, MethodExtractorContext, MethodInfo } from '../../method-types.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { resolveTsJsContainerTypeOwner } from '../../class-extractors/configs/typescript-javascript.js';
import { arityForIdFromInfo } from '../../utils/method-props.js';
import { declaredSymbolKey } from './index-values.js';

type Collisions = ReadonlyMap<number, ReadonlySet<string>>;
const collisionsByTree = new WeakMap<SyntaxNode['tree'], Collisions>();
const classCollisionsByTree = new WeakMap<SyntaxNode['tree'], Map<number, ReadonlySet<string>>>();

// A symbol alias can have the same spelling and arity as an unrelated
// string member. Resolve only bracketed candidates at the declaration site.
function symbolAt(owner: SyntaxNode, method: MethodInfo) {
  if (
    !method.name.startsWith('[') ||
    method.name.startsWith('[Symbol.') ||
    method.name.startsWith('["')
  )
    return;
  const at = { row: method.line - 1, column: method.column };
  const body = owner.childForFieldName(owner.type === 'type_alias_declaration' ? 'value' : 'body');
  if (!body) return;
  for (let node: SyntaxNode | null = body.descendantForPosition(at); node; node = node.parent) {
    if (node.startPosition.row !== at.row || node.startPosition.column !== at.column) return;
    if (node.parent?.id === body.id) return declaredSymbolKey(node.childForFieldName('name'));
  }
}

function signatureKey(method: MethodInfo, owner: SyntaxNode): string {
  // Field methods keep their unadorned IDs even when their arities differ.
  // A variadic method also has no arity suffix.
  const arity = method.graphIdSuffix === '' ? undefined : arityForIdFromInfo(method);
  return (arity ?? 'rest') + ':' + (symbolAt(owner, method) ?? method.name);
}

function interfaceGroups(root: SyntaxNode) {
  const groups = new Map<string, SyntaxNode[]>();
  for (const declaration of root.descendantsOfType('interface_declaration')) {
    const name = resolveTsJsContainerTypeOwner(declaration)?.name;
    if (!name) continue;
    const group = groups.get(name);
    if (group) group.push(declaration);
    else groups.set(name, [declaration]);
  }
  return groups.values();
}

function repeatedSignatures(
  owner: SyntaxNode,
  methods: readonly MethodInfo[],
  seen = new Set<string>(),
  repeated = new Set<string>(),
) {
  for (const method of methods) {
    const key = signatureKey(method, owner);
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  return repeated;
}

function interfaceSignatureCollisions(
  declarations: SyntaxNode[],
  context: MethodExtractorContext,
  extractor: MethodExtractor,
): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const declaration of declarations) {
    repeatedSignatures(
      declaration,
      extractor.extract(declaration, context)?.methods ?? [],
      seen,
      repeated,
    );
  }
  return repeated;
}

function mergedMethodCollisions(
  owner: SyntaxNode,
  context: MethodExtractorContext,
  extractor: MethodExtractor,
): ReadonlySet<string> | undefined {
  if (owner.type !== 'interface_declaration') return;
  let collisions = collisionsByTree.get(owner.tree);
  if (!collisions) {
    const byOwner = new Map<number, Set<string>>();
    for (const group of interfaceGroups(owner.tree.rootNode)) {
      const repeated = interfaceSignatureCollisions(group, context, extractor);
      if (!repeated.size) continue;
      for (const declaration of group) byOwner.set(declaration.id, repeated);
    }
    collisions = byOwner;
    collisionsByTree.set(owner.tree, collisions);
  }
  return collisions.get(owner.id);
}

function distinguishDeclaration(
  method: MethodInfo,
  owner: SyntaxNode,
  collisions?: ReadonlySet<string>,
): void {
  if (collisions?.has(signatureKey(method, owner))) {
    method.graphIdSuffix = `#${method.parameters.length}@${method.line}:${method.column}`;
  }
}

// An explicit constructor and ['constructor'] can have identical arity.
// Only bodies need separate IDs. Overload signatures share a body.
function constructorBodyCollisions(owner: SyntaxNode, constructors?: MethodInfo[]) {
  const collisions = new Set<string>();
  if (!constructors || constructors.length < 2) return collisions;
  const keys = new Map(
    constructors.map((method) => [method.line + ':' + method.column, signatureKey(method, owner)]),
  );
  const seen = new Set<string>();
  for (const node of owner.childForFieldName('body')?.namedChildren ?? []) {
    if (node.type !== 'method_definition') continue;
    const { row, column } = node.startPosition;
    const key = keys.get(row + 1 + ':' + column);
    if (!key) continue;
    if (seen.has(key)) collisions.add(key);
    seen.add(key);
  }
  return collisions;
}

// Different spellings of the same symbol need independent publication
// anchors. A single overload node cannot display both declaration names.
function distinguishAliasLabels(owner: SyntaxNode, methods: MethodInfo[], collisions: Set<string>) {
  const labels = new Map<string, string>();
  for (const method of methods) {
    const key = signatureKey(method, owner);
    const previous = labels.get(key);
    if (previous !== undefined && previous !== method.name) collisions.add(key);
    else labels.set(key, method.name);
  }
}

function classMethodCollisions(owner: SyntaxNode, members: readonly MethodInfo[]) {
  const statics = new Set<string>();
  let constructors: MethodInfo[] | undefined;
  let bracketed: MethodInfo[] | undefined;
  for (const method of members) {
    if (method.name.startsWith('[')) {
      bracketed ??= [];
      bracketed.push(method);
    }
    if (method.isStatic) statics.add(signatureKey(method, owner));
    else if (method.name === 'constructor') {
      constructors ??= [];
      constructors.push(method);
    }
  }
  const collisions = constructorBodyCollisions(owner, constructors);
  if (bracketed && bracketed.length > 1) distinguishAliasLabels(owner, bracketed, collisions);
  if (!statics.size) return collisions;
  for (const method of members) {
    if (method.isStatic) continue;
    const key = signatureKey(method, owner);
    if (statics.has(key)) collisions.add(key);
  }
  return collisions;
}

function methodCollisions(
  owner: SyntaxNode,
  context: MethodExtractorContext,
  extractor: MethodExtractor,
  methods?: readonly MethodInfo[],
) {
  if (owner.type === 'interface_declaration')
    return mergedMethodCollisions(owner, context, extractor);
  const literal = owner.type === 'type_alias_declaration';
  if (literal && methods?.length === 1) return;
  if (
    !literal &&
    !['class', 'class_declaration', 'abstract_class_declaration'].includes(owner.type)
  )
    return;
  let owners = classCollisionsByTree.get(owner.tree);
  if (!owners) {
    owners = new Map();
    classCollisionsByTree.set(owner.tree, owners);
  }
  const previous = owners.get(owner.id);
  if (previous) return previous;
  const members = methods ?? extractor.extract(owner, context)?.methods ?? [];
  const collisions = literal
    ? repeatedSignatures(owner, members)
    : classMethodCollisions(owner, members);
  owners.set(owner.id, collisions);
  return collisions;
}

/** Methods in separate declarations of the same interface share one graph owner. */
export function withMergedInterfaceMethodIds(extractor: MethodExtractor): MethodExtractor {
  return {
    ...extractor,
    extract(node, context) {
      const result = extractor.extract(node, context);
      if (result?.methods.length) {
        const collisions = methodCollisions(node, context, extractor, result.methods);
        if (collisions?.size)
          for (const method of result.methods) distinguishDeclaration(method, node, collisions);
      }
      return result;
    },
    extractFromNode(node, context) {
      const result = extractor.extractFromNode?.(node, context) ?? null;
      if (
        result &&
        (result.graphIdSuffix === '' ||
          ['method_signature', 'method_definition', 'abstract_method_signature'].includes(
            node.type,
          ))
      ) {
        const owner = node.parent?.parent;
        if (owner)
          distinguishDeclaration(result, owner, methodCollisions(owner, context, extractor));
      }
      return result;
    },
  };
}
