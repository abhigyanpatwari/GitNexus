import type { Capture } from 'gitnexus-shared';
import { typescriptMethodConfig } from '../../method-extractors/configs/typescript-javascript.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { computeTsArityMetadata } from './arity-metadata.js';
import { canonicalTypeScriptName } from './identifiers.js';

const positions = new WeakMap<SyntaxNode['tree'], Map<number, Capture | undefined>>();

function nextDeclaration(node: SyntaxNode): SyntaxNode | null {
  const parent = node.parent;
  let sibling = (parent?.type === 'export_statement' ? parent : node).nextNamedSibling;
  while (sibling?.type === 'decorator' || sibling?.type === 'comment')
    sibling = sibling.nextNamedSibling;
  return sibling?.type === 'export_statement' ? sibling.childForFieldName('declaration') : sibling;
}

// Free functions share one graph ID across arities. Method IDs distinguish
// both the static side and arity, including the unsuffixed rest case.
function overloadKey(node: SyntaxNode, method: boolean): string | undefined {
  const name =
    typescriptMethodConfig.extractLiteralName?.(node) ?? typescriptMethodConfig.extractName(node);
  if (name === undefined) return;
  if (!method) return canonicalTypeScriptName(name);
  return `${typescriptMethodConfig.isStatic(node)}:${computeTsArityMetadata(node).parameterCount ?? 'rest'}:${name}`;
}

/** Only the body owns a shared graph node. Keep the selected signature's
 * lexical identity and give its graph join the body's exact source position.
 * TypeScript requires a contiguous overload list followed by its implementation.
 * Cache each list once per tree, without retaining syntax nodes. */
export function overloadImplementation(signature?: SyntaxNode): Capture | undefined {
  const method = signature?.type === 'method_signature' && signature.parent?.type === 'class_body';
  if (!method && signature?.type !== 'function_signature') return;
  let byId = positions.get(signature.tree);
  if (!byId) {
    byId = new Map();
    positions.set(signature.tree, byId);
  }
  if (byId.has(signature.id)) return byId.get(signature.id);

  const signatures = [signature];
  let body = nextDeclaration(signature);
  while (body?.type === signature.type) {
    signatures.push(body);
    body = nextDeclaration(body);
  }
  const implemented = method
    ? body?.type === 'method_definition'
    : body?.type === 'function_declaration' || body?.type === 'generator_function_declaration';
  const key = implemented && body ? overloadKey(body, method) : undefined;
  const position =
    key !== undefined && body
      ? syntheticCapture('@declaration.graph-position', body, '')
      : undefined;
  for (const declaration of signatures) {
    byId.set(
      declaration.id,
      position && overloadKey(declaration, method) === key ? position : undefined,
    );
  }
  return byId.get(signature.id);
}
