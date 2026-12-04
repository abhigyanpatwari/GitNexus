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

export function synthesizeSwiftSignatureBindings(fnNode: SyntaxNode): CaptureMatch[] {
  const returnBinding = synthesizeReturnBinding(fnNode);
  return returnBinding === undefined
    ? synthesizeParameterBindings(fnNode)
    : [...synthesizeParameterBindings(fnNode), returnBinding];
}

/** Parameter bindings, anchored in the body for Function-scope landing. */
function synthesizeParameterBindings(fnNode: SyntaxNode): CaptureMatch[] {
  // Bodyless protocol requirements have no Function scope to bind locals into.
  const bodyNode = fnNode.childForFieldName('body');
  if (bodyNode === null) return [];
  const out: CaptureMatch[] = [];
  for (const p of swiftMethodConfig.extractParameters?.(fnNode) ?? []) {
    if (p.type === null || p.name === '') continue;
    // `p.type` keeps only `Array` of `Array<User>`; the written spelling is
    // what the index step reads for the element.
    const written = p.rawType && p.rawType !== p.type ? p.rawType : undefined;
    out.push(buildBindingMatch(bodyNode, '@type-binding.parameter', p.name, p.type, written));
  }
  return out;
}

/** Function name → return type, hoisted to Module. Only named functions have a
 *  name to bind; init/deinit have no return. */
function synthesizeReturnBinding(fnNode: SyntaxNode): CaptureMatch | undefined {
  if (!NAMED_FUNCTION_NODE_TYPES.has(fnNode.type)) return undefined;
  const funcName = swiftMethodConfig.extractName?.(fnNode);
  const returnType = swiftMethodConfig.extractReturnType?.(fnNode);
  if (!funcName || !returnType) return undefined;
  return buildBindingMatch(fnNode, '@type-binding.return', funcName, returnType);
}

function buildBindingMatch(
  anchorNode: SyntaxNode,
  sourceTag: '@type-binding.parameter' | '@type-binding.return',
  name: string,
  typeText: string,
  declaredSpelling?: string,
): CaptureMatch {
  const m: Record<string, Capture> = {
    [sourceTag]: nodeToCapture(sourceTag, anchorNode),
    '@type-binding.name': syntheticCapture('@type-binding.name', anchorNode, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchorNode, typeText),
  };
  if (declaredSpelling !== undefined)
    m['@type-binding.declared-spelling'] = syntheticCapture(
      '@type-binding.declared-spelling',
      anchorNode,
      declaredSpelling,
    );
  return m;
}
