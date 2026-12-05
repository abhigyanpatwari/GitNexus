/**
 * Synthesize parameter-type and function return-type `@type-binding.*`
 * captures for a Swift function-like node.
 *
 * Why synthesized rather than queried: Swift's tree-sitter grammar reuses
 * the field name `name:` for the function name, each parameter's label,
 * each parameter's type, AND the function's return type. A tree-sitter
 * query with two `name:` fields cross-assigns those captures and produces
 * garbage bindings (e.g. `save: save`). Reading the node via the existing
 * `swiftMethodConfig.extractParameters` / `extractReturnType` extractors
 * — which already handle the grammar correctly for the legacy parse path
 * — yields the right name→type pairs. This mirrors how receiver and arity
 * metadata are synthesized in `captures.ts` instead of queried.
 *
 *   - **Parameter bindings** anchor inside the function body so the
 *     binding lands in the Function scope: `func f(u: User) { u.save() }`
 *     → `u: User` visible in f's body.
 *   - **Return-type binding** anchors at the function node and carries
 *     `@type-binding.return`, which `swiftBindingScopeFor` hoists to the
 *     Module scope so `propagateImportedReturnTypes` mirrors it across
 *     files and callers see `let u = getUser(); u.save()`.
 */

import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';

const NAMED_FUNCTION_NODE_TYPES = new Set([
  'function_declaration',
  'protocol_function_declaration',
]);

const SHADOW_BOUNDARY_NODE_TYPES = new Set([
  'function_declaration',
  'protocol_function_declaration',
  'init_declaration',
  'deinit_declaration',
  'class_declaration',
  'protocol_declaration',
  'lambda_literal',
]);

function pushNamedChildren(node: SyntaxNode, stack: SyntaxNode[]): void {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child !== null) stack.push(child);
  }
}

function collectPatternBoundIdentifiers(node: SyntaxNode, into: Set<string>): void {
  const stack: SyntaxNode[] = [node];
  let current: SyntaxNode | undefined;
  while ((current = stack.pop()) !== undefined) {
    if (current.type === 'pattern') {
      const bound = current.childForFieldName('bound_identifier');
      if (bound !== null && bound.text !== '') into.add(bound.text);
    }
    pushNamedChildren(current, stack);
  }
}

function recordShadowedNames(node: SyntaxNode, names: Set<string>): void {
  if (node.type === 'property_declaration') {
    for (const nameNode of node.childrenForFieldName('name')) {
      collectPatternBoundIdentifiers(nameNode, names);
    }
    return;
  }
  if (node.type === 'for_statement') {
    const item = node.childForFieldName('item');
    if (item !== null) collectPatternBoundIdentifiers(item, names);
    return;
  }
  if (
    node.type === 'if_statement' ||
    node.type === 'guard_statement' ||
    node.type === 'while_statement'
  ) {
    for (const bound of node.childrenForFieldName('bound_identifier')) {
      if (bound.text !== '') names.add(bound.text);
    }
  }
}

/**
 * Collect local and loop variable names bound inside `bodyNode` (skipping nested
 * functions, types, and closures). Used to keep `#4457` array-sugar preservation
 * off parameters that are shadowed by an un-displaced local/loop variable (#4483).
 */
function collectBodyLocalNames(bodyNode: SyntaxNode): Set<string> {
  const names = new Set<string>();
  const stack: SyntaxNode[] = [];
  pushNamedChildren(bodyNode, stack);
  let node: SyntaxNode | undefined;
  while ((node = stack.pop()) !== undefined) {
    if (SHADOW_BOUNDARY_NODE_TYPES.has(node.type)) continue;
    recordShadowedNames(node, names);
    pushNamedChildren(node, stack);
  }
  return names;
}

export function synthesizeSwiftSignatureBindings(fnNode: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];

  // ── Parameter bindings (anchor in the body for Function-scope landing) ──
  const params = swiftMethodConfig.extractParameters?.(fnNode) ?? [];
  if (params.length > 0) {
    const bodyNode = fnNode.childForFieldName('body');
    // Anchor params inside the body when present; for bodyless protocol
    // requirements there is no Function scope to bind locals into, so skip.
    if (bodyNode !== null) {
      const shadowedNames = collectBodyLocalNames(bodyNode);
      for (const p of params) {
        if (p.type === null || p.name === '') continue;
        out.push(
          buildBindingMatch(
            bodyNode,
            '@type-binding.parameter',
            p.name,
            p.type,
            shadowedNames.has(p.name),
          ),
        );
      }
    }
  }

  // ── Return-type binding (function name → return type, hoisted to Module) ──
  // Only named functions have a name to bind; init/deinit have no return.
  if (NAMED_FUNCTION_NODE_TYPES.has(fnNode.type)) {
    const funcName = swiftMethodConfig.extractName?.(fnNode);
    const returnType = swiftMethodConfig.extractReturnType?.(fnNode);
    if (
      funcName !== undefined &&
      funcName !== '' &&
      returnType !== undefined &&
      returnType !== ''
    ) {
      out.push(buildBindingMatch(fnNode, '@type-binding.return', funcName, returnType));
    }
  }

  return out;
}

function buildBindingMatch(
  anchorNode: SyntaxNode,
  sourceTag: '@type-binding.parameter' | '@type-binding.return',
  name: string,
  typeText: string,
  shadowed = false,
): CaptureMatch {
  const m: Record<string, Capture> = {
    [sourceTag]: nodeToCapture(sourceTag, anchorNode),
    '@type-binding.name': syntheticCapture('@type-binding.name', anchorNode, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchorNode, typeText),
    ...(shadowed
      ? { '@type-binding.shadowed': syntheticCapture('@type-binding.shadowed', anchorNode, name) }
      : {}),
  };
  return m;
}
