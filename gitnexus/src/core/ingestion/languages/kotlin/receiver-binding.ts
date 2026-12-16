import {
  makeScopeId,
  type Capture,
  type CaptureMatch,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { normalizeKotlinType } from './interpret.js';
import { declarationPosition, type declarationVisibility } from './package-facts.js';

const TYPE_DECL_NODE_TYPES = new Set([
  'class_declaration',
  'object_declaration',
  'companion_object',
]);

// Every ordinary method also has a synthetic 'this'. Only a receiver
// written on the declaration makes it an extension of a second type.
export type KotlinMemberExtensions = Record<string, ReturnType<typeof declarationVisibility>>;
export const kotlinMemberExtensions = new Map<string, KotlinMemberExtensions>();

export function setKotlinMemberExtensions(file: string, entries?: KotlinMemberExtensions) {
  if (entries && Object.keys(entries).length) kotlinMemberExtensions.set(file, entries);
  else kotlinMemberExtensions.delete(file);
}

export function memberExtensionVisibility(def: SymbolDefinition) {
  if (def.type === 'Method' && def.nameRange)
    return kotlinMemberExtensions.get(def.filePath)?.[declarationPosition(def.nameRange)];
}

export function isKotlinMemberExtension(def: SymbolDefinition): boolean {
  return memberExtensionVisibility(def) !== undefined;
}

export function extensionReceiver(def: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  if (!def.declarationRange || (def.type !== 'Function' && !isKotlinMemberExtension(def))) return;
  const id = makeScopeId({ filePath: def.filePath, range: def.declarationRange, kind: 'Function' });
  return scopes.scopeTree.getScope(id)?.typeBindings.get('this');
}

export function synthesizeKotlinReceiverBinding(fnNode: SyntaxNode): CaptureMatch[] {
  if (fnNode.type !== 'function_declaration') return [];

  const anchorNode = findFunctionBody(fnNode);
  if (anchorNode === null) return [];

  const extensionReceiver = extensionReceiverType(fnNode);
  if (extensionReceiver !== null) {
    return [buildReceiverMatch(anchorNode, 'this', extensionReceiver)];
  }

  const enclosingType = findEnclosingTypeDeclaration(fnNode);
  if (enclosingType === null) return [];

  const enclosingName = typeDeclarationName(enclosingType);
  if (enclosingName === null) return [];

  const out = [buildReceiverMatch(anchorNode, 'this', enclosingName)];
  const superName = firstSuperclassText(enclosingType);
  if (superName !== null) out.push(buildReceiverMatch(anchorNode, 'super', superName));
  return out;
}

function findFunctionBody(fnNode: SyntaxNode): SyntaxNode | null {
  for (let i = 0; i < fnNode.namedChildCount; i++) {
    const child = fnNode.namedChild(i);
    if (child?.type === 'function_body') return child;
  }
  return fnNode;
}

export function extensionReceiverType(fnNode: SyntaxNode): string | null {
  const receiver = extensionReceiverNode(fnNode);
  if (!receiver) return null;
  // (T)? and (T?) have the same receiver. Keep the parentheses around
  // nullable function types, where moving '?' would change the result type.
  let type = receiver;
  while (type.type === 'nullable_type') {
    const inner = type.namedChildren.find((child) => !child.isExtra);
    const nested = inner && receiverTypeNode(inner);
    if (!nested) break;
    if (nested.type === 'user_type') return nested.text + '?';
    type = nested;
  }
  return receiver.text;
}

function receiverTypeNode(receiver: SyntaxNode): SyntaxNode | null {
  // Skip modifiers and grouping while retaining the nullable node itself.
  let type: SyntaxNode | undefined = receiver;
  while (type?.type === 'receiver_type' || type?.type === 'parenthesized_type') {
    type = type.namedChildren.find(
      (child) =>
        child.type === 'user_type' ||
        child.type === 'nullable_type' ||
        child.type === 'parenthesized_type' ||
        child.type === 'function_type',
    );
  }
  return type ?? null;
}

/** Legacy grammars expose a bare type before the function's name. A type
 * after the name is the return type, never the receiver. */
export function extensionReceiverNode(fnNode: SyntaxNode): SyntaxNode | null {
  const field = fnNode.childForFieldName('receiver');
  if (field) return receiverTypeNode(field);
  for (let i = 0; i < fnNode.namedChildCount; i++) {
    const child = fnNode.namedChild(i);
    if (child === null) continue;
    if (child.type === 'simple_identifier') return null;
    if (
      child.type === 'receiver_type' ||
      child.type === 'parenthesized_type' ||
      child.type === 'user_type' ||
      child.type === 'nullable_type'
    ) {
      return receiverTypeNode(child);
    }
  }
  return null;
}

function findEnclosingTypeDeclaration(node: SyntaxNode): SyntaxNode | null {
  let current = node.parent;
  while (current !== null) {
    if (TYPE_DECL_NODE_TYPES.has(current.type)) return current;
    current = current.parent;
  }
  return null;
}

function typeDeclarationName(typeNode: SyntaxNode): string | null {
  if (typeNode.type === 'companion_object') {
    return (
      typeNode.namedChildren.find((child) => child.type === 'type_identifier')?.text ??
      enclosingNonCompanionTypeName(typeNode) ??
      'Companion'
    );
  }
  return typeNode.namedChildren.find((child) => child.type === 'type_identifier')?.text ?? null;
}

function enclosingNonCompanionTypeName(node: SyntaxNode): string | null {
  let current = node.parent;
  while (current !== null) {
    if (current.type === 'class_declaration' || current.type === 'object_declaration') {
      return current.namedChildren.find((child) => child.type === 'type_identifier')?.text ?? null;
    }
    current = current.parent;
  }
  return null;
}

function firstSuperclassText(typeNode: SyntaxNode): string | null {
  if (typeNode.type !== 'class_declaration') return null;
  for (const child of typeNode.namedChildren) {
    if (child.type !== 'delegation_specifier') continue;
    const ctor = child.namedChildren.find((n) => n.type === 'constructor_invocation');
    const userType =
      ctor?.namedChildren.find((n) => n.type === 'user_type') ??
      child.namedChildren.find((n) => n.type === 'user_type');
    const name = userType?.namedChildren.find((n) => n.type === 'type_identifier')?.text;
    if (name !== undefined) return normalizeKotlinType(name);
  }
  return null;
}

function buildReceiverMatch(anchorNode: SyntaxNode, name: string, typeText: string): CaptureMatch {
  const out: Record<string, Capture> = {
    '@type-binding.self': nodeToCapture('@type-binding.self', anchorNode),
    '@type-binding.name': syntheticCapture('@type-binding.name', anchorNode, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchorNode, typeText),
  };
  return out;
}
