import type { Capture, Range } from 'gitnexus-shared';
import { typescriptMethodConfig } from '../../method-extractors/configs/typescript-javascript.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { computeTsArityMetadata } from './arity-metadata.js';
import type { ReceiverFacts } from './awaited.js';
import { canonicalTypeScriptName } from './identifiers.js';

const positions = new WeakMap<SyntaxNode['tree'], Map<number, Capture | Range | undefined>>();

function nextDeclaration(node: SyntaxNode): SyntaxNode | null {
  const parent = node.parent;
  let sibling = (parent?.type === 'export_statement' ? parent : node).nextNamedSibling;
  while (sibling?.type === 'decorator' || sibling?.type === 'comment')
    sibling = sibling.nextNamedSibling;
  return sibling?.type === 'export_statement' ? sibling.childForFieldName('declaration') : sibling;
}

// A single method can implement signatures of different arities on its own side.
function overloadKey(node: SyntaxNode, method: boolean): string | undefined {
  const name =
    typescriptMethodConfig.extractLiteralName?.(node) ?? typescriptMethodConfig.extractName(node);
  if (name === undefined) return;
  if (!method) return canonicalTypeScriptName(name);
  return `${typescriptMethodConfig.isStatic(node)}:${name}`;
}

function overloadGroup(signature: SyntaxNode, method: boolean) {
  const signatures = [signature];
  let body = nextDeclaration(signature);
  while (body?.type === signature.type) {
    signatures.push(body);
    body = nextDeclaration(body);
  }
  const implemented = method
    ? body?.type === 'method_definition'
    : body?.type === 'function_declaration' || body?.type === 'generator_function_declaration';
  return { signatures, body: implemented ? body : undefined };
}

/** Only the body owns a shared graph node. Keep the selected signature's
 * lexical identity and give its graph join the body's exact source position.
 * TypeScript requires a contiguous overload list followed by its implementation.
 * Cache each list once per tree, without retaining syntax nodes. */
function overloadTarget(signature: SyntaxNode, method: boolean) {
  let byId = positions.get(signature.tree);
  if (!byId) {
    byId = new Map();
    positions.set(signature.tree, byId);
  }
  if (byId.has(signature.id)) return byId.get(signature.id);

  const { signatures, body } = overloadGroup(signature, method);
  const key = body && overloadKey(body, method);
  const position =
    key !== undefined && body
      ? syntheticCapture('@declaration.graph-position', body, '')
      : undefined;
  const arity =
    method && body && position ? computeTsArityMetadata(body).parameterCount : undefined;
  let adjacent = true;
  for (const declaration of signatures.reverse()) {
    if (!position || overloadKey(declaration, method) !== key) {
      adjacent = false;
      byId.set(declaration.id, undefined);
    } else if (!method || computeTsArityMetadata(declaration).parameterCount === arity) {
      byId.set(declaration.id, position);
    } else {
      byId.set(declaration.id, adjacent ? position.range : undefined);
    }
  }
  return byId.get(signature.id);
}

/** Only signatures sharing the method's graph ID join the body node. Keep
 * other arities as independent declarations with a provider-only link. */
export function overloadImplementation(
  signature?: SyntaxNode,
  link?: { facts: ReceiverFacts; declaration: Range },
): Capture | undefined {
  const method = signature?.type === 'method_signature' && signature.parent?.type === 'class_body';
  if (!method && signature?.type !== 'function_signature') return;
  const position = overloadTarget(signature, method);
  if (!position) return;
  if ('range' in position) return position;
  if (link) {
    link.facts.overloadBodies ??= {};
    link.facts.overloadBodies[sourceRangeKey(link.declaration)] = position;
  }
}
