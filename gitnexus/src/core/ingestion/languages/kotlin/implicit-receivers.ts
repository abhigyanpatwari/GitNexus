/**
 * The implicit receivers of a call such as `bark()`, from the inside out: the receiver
 * of an extension, a class or an object, or the `this` of a scope function's lambda.
 */

import {
  makeScopeId,
  type Scope,
  type ScopeId,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { isClassLike } from '../../scope-resolution/scope/walkers.js';
import { nodeToCapture, sourceRangeKey, type SyntaxNode } from '../../utils/ast-helpers.js';
import { kotlinReceiverFacts } from './capture-side-channel.js';
import { kotlinWrittenType } from './interpret.js';
import { isKotlinStaticOnly } from './owners.js';
import { declarationPosition, declarationVisibility } from './package-facts.js';
import { extensionReceiverNode } from './receiver-binding.js';

/**
 * A function with a written receiver, a `protected` one, an override that does not write
 * its visibility, or an `inner` class.
 */
type DeclarationTrait = 'extension' | 'protected' | 'override' | 'inner';

/** What a file says about its receivers that its scopes do not keep. */
export interface KotlinReceiverFacts {
  /** Classes, and local and member functions, by name position. */
  readonly declarations: Readonly<Record<string, readonly DeclarationTrait[]>>;
  /** Supertypes of an anonymous object by its range. It has no declaration of its own. */
  readonly objects: Readonly<Record<string, readonly string[]>>;
}

export function kotlinClassScope(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): Scope | undefined {
  if (!def.declarationRange) return undefined;
  return scopes.scopeTree.getScope(
    makeScopeId({ filePath: def.filePath, range: def.declarationRange, kind: 'Class' }),
  );
}

export function captureKotlinReceiverFacts(root: SyntaxNode): KotlinReceiverFacts {
  const declarations: Record<string, DeclarationTrait[]> = {};
  const objects: Record<string, string[]> = {};
  for (const node of root.descendantsOfType([
    'function_declaration',
    'class_declaration',
    'object_literal',
  ])) {
    if (node.type === 'object_literal') {
      const supertypes = node.namedChildren
        .filter((child) => child.type === 'delegation_specifier')
        .flatMap((child) => child.descendantsOfType('user_type').slice(0, 1))
        .map((type) => type.text);
      if (supertypes.length) objects[sourceRangeKey(nodeToCapture('', node).range)] = supertypes;
      continue;
    }
    const isClass = node.type === 'class_declaration';
    const nameType = isClass ? 'type_identifier' : 'simple_identifier';
    const name = node.namedChildren.find((child) => child.type === nameType);
    if (!name || node.parent?.type === 'source_file') continue;
    const traits: DeclarationTrait[] = [];
    const modifiers = node.namedChildren.find((child) => child.type === 'modifiers');
    if (!isClass && extensionReceiverNode(node)) traits.push('extension');
    if (isClass) {
      if (modifiers?.namedChildren.some((child) => child.text === 'inner')) traits.push('inner');
    } else if (declarationVisibility(node) === 'protected') traits.push('protected');
    else if (
      modifiers?.namedChildren.some((child) => child.text === 'override') &&
      !modifiers.namedChildren.some((child) => child.type === 'visibility_modifier')
    )
      traits.push('override');
    if (traits.length) declarations[declarationPosition(nodeToCapture('', name).range)] = traits;
  }
  return { declarations, objects };
}

function hasTrait(def: SymbolDefinition, trait: DeclarationTrait): boolean {
  const name = def.nameRange;
  if (!name) return false;
  const facts = kotlinReceiverFacts.get(def.filePath)?.declarations[declarationPosition(name)];
  return facts?.includes(trait) === true;
}

/** A function in a class, an object or another function that declares a receiver. */
export function isInnerKotlinExtension(def: SymbolDefinition): boolean {
  return hasTrait(def, 'extension');
}

export interface KotlinImplicitReceiver {
  readonly scope: Scope;
  /** The `this` of a scope function's lambda. */
  readonly lambda: boolean;
  /** The class itself, or what is written: a receiver type, or an object's supertypes. */
  readonly types: readonly (SymbolDefinition | TypeRef)[];
}

export function kotlinImplicitReceivers(
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
): KotlinImplicitReceiver[] {
  const receivers: KotlinImplicitReceiver[] = [];
  const tree = scopes.scopeTree;
  for (let scope = tree.getScope(from); scope; scope = tree.getParent(scope.id)) {
    const type = scope.typeBindings.get('this');
    if (scope.kind === 'Block') {
      // Only a scope function binds `this` in a block.
      if (type) receivers.push({ scope, lambda: true, types: [type] });
    } else if (scope.kind === 'Function') {
      // A function without a receiver of its own also has the class around it as `this`.
      const parent = tree.getParent(scope.id);
      if (type && (parent?.kind === 'Module' || scope.ownedDefs.some(isInnerKotlinExtension)))
        receivers.push({ scope, lambda: false, types: [type] });
    } else if (scope.kind === 'Class') {
      const owner = scope.ownedDefs.find((def) => isClassLike(def.type));
      const supertypes =
        kotlinReceiverFacts.get(scope.filePath)?.objects[sourceRangeKey(scope.range)] ?? [];
      const types = owner
        ? [owner]
        : supertypes.map((name) => kotlinWrittenType(name, scope.id, scope.range));
      receivers.push({ scope, lambda: false, types });
      // A nested class has no instance of the class around it, unless it is `inner`.
      if (owner && tree.getParent(scope.id)?.kind === 'Class' && !hasTrait(owner, 'inner')) break;
    }
  }
  return receivers;
}

/** Members that a bare call in `from` cannot reach through a receiver. */
export function hiddenKotlinMember(
  from: ScopeId,
  scopes: ScopeResolutionIndexes,
): (method: SymbolDefinition) => boolean {
  const tree = scopes.scopeTree;
  let enclosing: string[] | undefined;
  const classes = () => {
    if (enclosing) return enclosing;
    enclosing = [];
    for (let scope = tree.getScope(from); scope; scope = tree.getParent(scope.id))
      if (scope.kind === 'Class')
        enclosing.push(
          ...scope.ownedDefs.filter((def) => isClassLike(def.type)).map((def) => def.nodeId),
        );
    return enclosing;
  };
  return (method) => {
    if (isKotlinStaticOnly(method)) return true;
    // A private function outside a class is visible in its whole file.
    if (method.type === 'Function')
      return method.isExported === false && method.filePath !== tree.getScope(from)?.filePath;
    const owner = method.ownerId;
    if (!owner) return false;
    if (method.isExported === false) return !classes().includes(owner);
    return (
      isProtected(method, scopes) &&
      !classes().some((id) => id === owner || scopes.methodDispatch.mroFor(id).includes(owner))
    );
  };
}

function isProtected(method: SymbolDefinition, scopes: ScopeResolutionIndexes): boolean {
  if (hasTrait(method, 'protected')) return true;
  if (!method.ownerId || !hasTrait(method, 'override')) return false;
  // An override keeps the visibility of the method it overrides.
  const name = method.qualifiedName?.split('.').at(-1);
  return scopes.methodDispatch.mroFor(method.ownerId).some((id) => {
    const base = scopes.defs.get(id);
    const scope = base && kotlinClassScope(base, scopes);
    return scope?.bindings
      .get(name ?? '')
      ?.some(
        ({ def }) => def.parameterCount === method.parameterCount && hasTrait(def, 'protected'),
      );
  });
}
