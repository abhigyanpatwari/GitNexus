import { FUNCTION_NODE_TYPES, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  isSymbolShadowed,
  patternDeclaresName,
  unwrapLiteral,
} from './identifiers.js';
import { isDirectEval } from './script-scope.js';
import { assignmentTargets } from './write-paths.js';

// Include writes in nested functions. Passing a parameter by value cannot
// rebind it, but a closure can, even when the call has no arguments.
type Writes = { all: Set<string>; captured: Set<string> };
const writesByScope = new WeakMap<SyntaxNode, Writes | null>();

function inClosure(write: SyntaxNode, scope: SyntaxNode) {
  for (let node = write.parent; node && node.id !== scope.id; node = node.parent) {
    if (FUNCTION_NODE_TYPES.has(node.type)) return true;
  }
  return false;
}

function writtenNames(scope: SyntaxNode) {
  const cached = writesByScope.get(scope);
  if (cached !== undefined) return cached;
  const names: Writes = { all: new Set(), captured: new Set() };
  for (const node of scope.descendantsOfType([
    'assignment_expression',
    'augmented_assignment_expression',
    'update_expression',
    'for_in_statement',
    'call_expression',
  ])) {
    if (node.type === 'call_expression') {
      if (!isDirectEval(node)) continue;
      writesByScope.set(scope, null);
      return null;
    }
    const target = node.childForFieldName(node.type === 'update_expression' ? 'argument' : 'left');
    for (const binding of assignmentTargets(target, 'write')) {
      const name = canonicalTypeScriptName(binding.text);
      names.all.add(name);
      if (inClosure(binding, scope) && !isSymbolShadowed(binding, name, scope))
        names.captured.add(name);
    }
  }
  writesByScope.set(scope, names);
  return names;
}

function preservesBinding(scope: SyntaxNode, call: SyntaxNode, name: string) {
  const writes = writtenNames(scope);
  if (!writes) return false;
  if (!writes.captured.has(name)) return true;
  // A different closure may write the parameter. A direct, read-only local
  // predicate cannot execute that writer or forward the value to it.
  const block = scope.childForFieldName('body') ?? scope;
  const callee = call.childForFieldName('function');
  if (
    callee?.type !== 'identifier' ||
    isSymbolShadowed(callee, canonicalTypeScriptName(callee.text), block)
  )
    return false;
  const fn = localFunction(block, callee);
  return (
    !!fn &&
    !fn.descendantsOfType([
      'assignment_expression',
      'augmented_assignment_expression',
      'update_expression',
      'for_in_statement',
      'call_expression',
      'new_expression',
      'member_expression',
      'subscript_expression',
      'await_expression',
      'yield_expression',
    ]).length
  );
}

/** A predicate can only preserve a prior check if the binding stays fixed. */
export function stablePredicateReceiver(call: SyntaxNode, local: SyntaxNode) {
  const name = canonicalTypeScriptName(local.text);
  for (let scope = call.parent; scope; scope = scope.parent) {
    if (scope.type === 'statement_block' || scope.type === 'program') {
      const binding = scope.namedChildren.find(
        (node) => node.type === 'lexical_declaration' && patternDeclaresName(node, name),
      );
      if (binding?.firstChild?.type === 'const') return true;
      if (binding) return preservesBinding(scope, call, name);
    }
    if (!FUNCTION_NODE_TYPES.has(scope.type)) continue;
    const params = scope.childForFieldName('parameters') ?? scope.childForFieldName('parameter');
    if (patternDeclaresName(params, name) && !isSymbolShadowed(call, name, scope))
      return preservesBinding(scope, call, name);
    return;
  }
}

function localFunction(block: SyntaxNode, callee: SyntaxNode) {
  const name = canonicalTypeScriptName(callee.text);
  let declaration: SyntaxNode | undefined;
  for (const node of block.namedChildren) {
    if (
      node.type === 'function_declaration' &&
      patternDeclaresName(node.childForFieldName('name'), name)
    ) {
      if (declaration) return;
      declaration = node;
    }
    if (node.firstChild?.type !== 'const' || node.endIndex > callee.startIndex) continue;
    const value = node.namedChildren
      .find((child) => patternDeclaresName(child, name))
      ?.childForFieldName('value');
    if (value?.type === 'arrow_function' || value?.type === 'function_expression') return value;
  }
  if (declaration && writtenNames(block)?.all.has(name) === false) return declaration;
}

function receiverAliases(block: SyntaxNode, receiver: SyntaxNode, before: number) {
  const aliases = new Set([canonicalTypeScriptName(receiver.text)]);
  for (const statement of block.namedChildren) {
    if (statement.startIndex >= before) break;
    if (statement.type !== 'lexical_declaration' && statement.type !== 'variable_declaration')
      continue;
    for (const declaration of statement.namedChildren) {
      const value = unwrapLiteral(declaration.childForFieldName('value'));
      if (value?.type !== 'identifier' || !aliases.has(canonicalTypeScriptName(value.text)))
        continue;
      const name = declaration.childForFieldName('name');
      if (name?.type === 'identifier') aliases.add(canonicalTypeScriptName(name.text));
    }
  }
  return aliases;
}

/** Only cross a local function when its body cannot touch the cleared
 * field. Unknown calls, aliases and computed writes end the search. */
export function preservesClearedField(
  block: SyntaxNode | null,
  callee: SyntaxNode,
  field: SyntaxNode,
) {
  const receiver = field.childForFieldName('object');
  const property = field.childForFieldName('property');
  if (block?.type !== 'statement_block' || receiver?.type !== 'identifier' || !property)
    return false;
  const fn = localFunction(block, callee);
  if (!fn) return false;
  const aliases = receiverAliases(block, receiver, callee.startIndex);
  const key = canonicalTypeScriptName(property.text);
  for (const use of fn.descendantsOfType([
    'call_expression',
    'new_expression',
    'identifier',
    'shorthand_property_identifier',
    'shorthand_property_identifier_pattern',
  ])) {
    if (use.type === 'call_expression' || use.type === 'new_expression') return false;
    const owner = canonicalTypeScriptName(use.text);
    if (!aliases.has(owner) || isSymbolShadowed(use, owner, block)) continue;
    const member = use.parent;
    if (member?.type !== 'member_expression') return false;
    const other = member.childForFieldName('property');
    if (!other || canonicalTypeScriptName(other.text) === key) return false;
  }
  return true;
}
