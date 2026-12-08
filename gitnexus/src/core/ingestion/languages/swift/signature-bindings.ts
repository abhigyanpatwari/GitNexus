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
import { nestedParameterBindings } from './nested-bindings.js';
import { UNRESOLVED_SWIFT_INDEX } from './array-identity.js';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';

const NAMED_FUNCTION_NODE_TYPES = new Set([
  'function_declaration',
  'protocol_function_declaration',
]);

// Nested declarations open their own scope, so their bindings never shadow the
// enclosing function's parameters. Closures are NOT a boundary: an untyped closure
// parameter (`{ l in ... }`) has no binding of its own, so a call on it falls back to
// the enclosing parameter of the same name.
const SHADOW_BOUNDARY_NODE_TYPES = new Set([
  'function_declaration',
  'protocol_function_declaration',
  'init_declaration',
  'deinit_declaration',
  'class_declaration',
  'protocol_declaration',
]);

function pushNamedChildren(node: SyntaxNode, stack: SyntaxNode[]): void {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child !== null) stack.push(child);
  }
}

const CONDITION_BINDING_NODE_TYPES = new Set([
  'if_statement',
  'guard_statement',
  'while_statement',
]);

/**
 * `if let x = x`, `guard var x = x` and the shorthand `if let x` unwrap the same value
 * under the same name, so an array's element type is unchanged. The condition list is
 * flat: `bound_identifier`, then `=` and the initializer, or the next `,` / `{` / `else`;
 * a `: Type` annotation counts as another binding.
 */
export function isSameNameOptionalBinding(bound: SyntaxNode): boolean {
  if (bound.parent === null || !CONDITION_BINDING_NODE_TYPES.has(bound.parent.type)) return false;
  const previous = bound.previousSibling;
  if (previous?.type !== 'value_binding_pattern' || previous.previousSibling?.type === 'case')
    return false;
  const next = bound.nextSibling;
  if (next?.type === '=') {
    const initializer = next.nextSibling;
    return initializer?.type === 'simple_identifier' && initializer.text === bound.text;
  }
  // Shorthand: nothing but `,` / `{` / `else` follows. A typed binding may change the type.
  return next?.type === ',' || next?.type === '{' || next?.type === 'else';
}

interface BodyBindings {
  /** Every name the body rebinds. */
  shadowed: Set<string>;
  /** Names rebound by something other than a same-name optional binding. */
  displaced: Set<string>;
}

/**
 * Names `node` can bind for later references: `let`/`var`, `for`, `if`/`guard`/`while`
 * `let`, `switch`/`catch`/`if case` patterns (`bound_identifier`), tuple patterns
 * (bare identifiers inside a `pattern`), and closure parameters and capture lists.
 * Over-collecting is safe: a name treated as shadowed keeps the unwrapped element
 * binding it had before #4457.
 */
function recordShadowedNames(node: SyntaxNode, found: BodyBindings): void {
  const record = (name: string, optionalRebind = false): void => {
    found.shadowed.add(name);
    if (!optionalRebind) found.displaced.add(name);
  };
  for (const bound of node.childrenForFieldName('bound_identifier')) {
    record(bound.text, isSameNameOptionalBinding(bound));
  }
  if (node.type === 'pattern') {
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child?.type === 'simple_identifier') record(child.text);
    }
  } else if (node.type === 'lambda_parameter' || node.type === 'capture_list_item') {
    const name = node.childForFieldName('name');
    if (name !== null) record(name.text);
  }
}

/**
 * Collect names bound inside `bodyNode` (skipping nested functions and types). Used to
 * keep `#4457` array-sugar preservation off parameters that are shadowed by an
 * un-displaced local, loop, pattern or closure variable (#4483).
 */
function collectBodyLocalNames(bodyNode: SyntaxNode): BodyBindings {
  const found: BodyBindings = { shadowed: new Set(), displaced: new Set() };
  const stack: SyntaxNode[] = [];
  pushNamedChildren(bodyNode, stack);
  let node: SyntaxNode | undefined;
  while ((node = stack.pop()) !== undefined) {
    if (SHADOW_BOUNDARY_NODE_TYPES.has(node.type)) continue;
    recordShadowedNames(node, found);
    pushNamedChildren(node, stack);
  }
  return found;
}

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
  const params = swiftMethodConfig.extractParameters?.(fnNode) ?? [];
  if (params.length === 0) return [];
  const out = nestedParameterBindings(bodyNode, params);
  const genericNames = enclosingTypeParameters(fnNode);
  // Names rebound in the body keep the unwrapped element binding (`@type-binding.shadowed`).
  const { shadowed, displaced } = collectBodyLocalNames(bodyNode);
  for (const p of params) {
    if (p.type === null || p.name === '') continue;
    // `p.type` keeps only `Array` of `Array<User>`; the written spelling is what the
    // index step reads for the element. A rebinding that is not a same-name optional
    // unwrap may hold another element type, so it leaves the index step nothing to read.
    const raw = p.rawType ?? p.type;
    const type = p.isVariadic ? `[${raw}]` : p.type;
    const declaredSpelling = parameterIndexSpelling(
      raw,
      type,
      p.isVariadic,
      displaced.has(p.name),
      genericNames,
    );
    out.push(
      buildBindingMatch(bodyNode, '@type-binding.parameter', p.name, type, {
        declaredSpelling,
        shadowed: shadowed.has(p.name),
      }),
    );
  }
  return out;
}

/** A generic parameter is resolved in the enclosing declaration, even if a
 * concrete type elsewhere has the same spelling. */
function enclosingTypeParameters(fn: SyntaxNode): Set<string> {
  const names = new Set<string>();
  for (let node: SyntaxNode | null = fn; node; node = node.parent) {
    if (!node.type.endsWith('_declaration')) continue;
    const list = node.namedChildren.find((child) => child.type === 'type_parameters');
    for (const parameter of list?.namedChildren ?? []) {
      const identifier = parameter.firstNamedChild;
      if (identifier?.type === 'type_identifier') names.add(identifier.text);
    }
  }
  return names;
}

function parameterIndexSpelling(
  raw: string,
  type: string,
  variadic: boolean,
  displaced: boolean,
  genericNames: Set<string>,
): string | undefined {
  if (displaced) return raw.startsWith('[') ? undefined : UNRESOLVED_SWIFT_INDEX;
  if (
    genericNames.size &&
    raw.split(/[^\p{L}\p{N}_.]+/u).some((part) => genericNames.has(part.split('.')[0]!))
  )
    return UNRESOLVED_SWIFT_INDEX;
  if (variadic) return undefined;
  return raw === type ? undefined : raw;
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
  { declaredSpelling, shadowed = false }: { declaredSpelling?: string; shadowed?: boolean } = {},
): CaptureMatch {
  const m: Record<string, Capture> = {
    [sourceTag]: nodeToCapture(sourceTag, anchorNode),
    '@type-binding.name': syntheticCapture('@type-binding.name', anchorNode, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchorNode, typeText),
    ...(shadowed
      ? { '@type-binding.shadowed': syntheticCapture('@type-binding.shadowed', anchorNode, name) }
      : {}),
  };
  if (declaredSpelling !== undefined)
    m['@type-binding.declared-spelling'] = syntheticCapture(
      '@type-binding.declared-spelling',
      anchorNode,
      declaredSpelling,
    );
  return m;
}
