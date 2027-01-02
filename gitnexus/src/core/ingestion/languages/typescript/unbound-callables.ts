import {
  nameClaimsFor,
  type BindingRef,
  type ParsedFile,
  type Scope,
  type ScopeId,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  outerParenthesizedExpression,
  sourceRangeKey,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import {
  anonymousDefaultKeyword,
  namespaceCallableName,
} from '../../class-extractors/configs/typescript-javascript.js';
import { positionQualifiedCallableName } from '../../workers/callable-id.js';
import {
  ARRAY_METHOD_HOC_BLOCKLIST_SET,
  isComponentHelper,
  isRegistrationHandle,
  callbackDisplayName,
  isDetachedCallback,
} from '../../ts-js-hoc-utils.js';
import {
  canonicalTypeScriptName,
  literalPropertyKeyQuery,
  methodPropertyKeyQuery,
  methodPropertyName,
  unwrapLiteral,
} from './identifiers.js';
import { callableKinds, directReturnValue } from './default-factory.js';

// Keep the function node so the provider can distinguish file-level blocks
// and namespace members in both definition and caller identities.
export const declaredCallableQuery = `(function_declaration
  name: (identifier) @name) @definition.function @callable

(generator_function_declaration
  name: (identifier) @name) @definition.function @callable`;

// The declaration owns the graph identity, including export wrappers (#2687).
// Keep the expression for its own signature on const, let and var (#2693).
const declarator = `(variable_declarator
  name: (identifier) @name
  value: [(arrow_function) (function_expression) (generator_function)] @callable)`;
export const boundCallableQuery = `
(lexical_declaration ${declarator}) @definition.function
(variable_declaration ${declarator}) @definition.function
(export_statement declaration: (lexical_declaration ${declarator})) @definition.function
(export_statement declaration: (variable_declaration ${declarator})) @definition.function
`;

const moduleBoundaries = new Set([
  ...callableKinds,
  'function_declaration',
  'generator_function_declaration',
  'class',
  'class_declaration',
  'method_definition',
  'internal_module',
  'module',
]);
const repeatedBindings = new WeakMap<SyntaxNode['tree'], ReadonlySet<string>>();

/** Mirror the callable initializers captured by the JS and TS definition queries. */
function callableInitializer(declaration: SyntaxNode): SyntaxNode | undefined {
  const value = declaration.childForFieldName('value');
  if (!value) return undefined;
  if (callableKinds.has(value.type)) return value;
  if (value.type !== 'call_expression' || isRegistrationHandle(declaration)) return undefined;
  const callee = value.childForFieldName('function');
  if (callee?.type !== 'identifier') {
    const property = callee?.childForFieldName('property');
    if (
      callee?.type !== 'member_expression' ||
      property?.type !== 'property_identifier' ||
      ARRAY_METHOD_HOC_BLOCKLIST_SET.has(property.text)
    )
      return undefined;
  }
  return value
    .childForFieldName('arguments')
    ?.namedChildren.find(
      (arg) =>
        (arg.type === 'arrow_function' || arg.type === 'function_expression') &&
        !isComponentHelper(arg) &&
        !isDetachedCallback(arg),
    );
}

/** Each unbraced function arm in a legacy script introduces a lexical block. */
export function conditionalFunctionBlock(node: SyntaxNode) {
  if (node.type !== 'function_declaration') return;
  const parent = node.parent;
  if (parent?.type === 'else_clause') return parent;
  if (parent?.type !== 'if_statement') return;
  const close = parent.childForFieldName('condition')?.lastChild;
  if (close?.type === ')' && !close.isMissing) return close;
}

function moduleBindingScope(declaration: SyntaxNode): 'module' | 'block' | undefined {
  // A let/const initializer belongs to the for loop, outside its body block.
  let block =
    !!conditionalFunctionBlock(declaration) ||
    (declaration.parent?.type === 'lexical_declaration' &&
      declaration.parent.parent?.type === 'for_statement');
  for (let parent = declaration.parent; parent; parent = parent.parent) {
    if (moduleBoundaries.has(parent.type)) return undefined;
    if (parent.type === 'statement_block' || parent.type === 'switch_body') block = true;
  }
  return block ? 'block' : 'module';
}

function repeatedModuleBindings(tree: SyntaxNode['tree']): ReadonlySet<string> {
  const cached = repeatedBindings.get(tree);
  if (cached) return cached;
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const other of tree.rootNode.descendantsOfType([
    'variable_declarator',
    'function_declaration',
    'generator_function_declaration',
  ])) {
    if (other.type === 'variable_declarator' && !callableInitializer(other)) continue;
    const spelling = other.childForFieldName('name')?.text;
    if (!spelling || !moduleBindingScope(other)) continue;
    if (seen.has(spelling)) duplicates.add(spelling);
    else seen.add(spelling);
  }
  repeatedBindings.set(tree, duplicates);
  return duplicates;
}

/** A file-level block may declare a second callable with the same module-relative graph name. */
export function blockCallableIdentity(declaration: SyntaxNode, name: string): string | undefined {
  const qualified = namespaceCallableName(declaration, name);
  if (qualified) return qualified;
  const variable = declaration.type === 'variable_declarator';
  if (variable && declaration.parent?.type !== 'lexical_declaration') return;
  if (declaration.type === 'function_signature' || declaration.parent?.type === 'program') return;
  if (moduleBindingScope(declaration) !== 'block') return;
  const tree = declaration.tree;
  if (!tree || !repeatedModuleBindings(tree).has(name)) return;
  // One lexical binding has one identity even when a wrapper takes multiple callbacks.
  const callable = variable ? callableInitializer(declaration) : declaration;
  return callable && positionQualifiedCallableName(name, callable.startPosition);
}

/** Parentheses preserve the callable's position, including an immediate callee. */
export function groupedCallableOwner(node: SyntaxNode) {
  const parent = node.parent;
  if (
    parent?.type !== 'parenthesized_expression' &&
    parent?.type !== 'call_expression' &&
    parent?.type !== 'arguments'
  )
    return;
  const group = outerParenthesizedExpression(node);
  const owner = group.parent;
  if (owner?.type === 'decorator') return owner;
  // A recovered @(expression) wraps its value in a call with no written callee.
  if (owner?.type === 'arguments') {
    const call = owner.parent;
    if (call?.parent?.type === 'decorator' && call.childForFieldName('function')?.text === '')
      return call.parent;
    if (parent.type === 'arguments') return;
  }
  if (isUnboundPosition(node, group)) return owner;
  if (owner?.type === 'call_expression' && owner.childForFieldName('function')?.id === group.id)
    return owner;
}

export function immediateInvocation(node: SyntaxNode) {
  const owner = groupedCallableOwner(node);
  if (owner?.type === 'call_expression') return owner;
}

function soleChild(parent: SyntaxNode) {
  let value: SyntaxNode | undefined;
  for (let child = parent.firstNamedChild; child; child = child.nextNamedSibling) {
    if (child.isExtra) continue;
    if (value) return;
    value = child;
  }
  return value;
}

function directParameterCall(owner: SyntaxNode) {
  const list = owner.childForFieldName('parameters');
  const slot = list ? soleChild(list) : owner.childForFieldName('parameter');
  const parameter = slot?.childForFieldName('pattern') ?? slot;
  if (parameter?.type !== 'identifier' || slot?.childForFieldName('value')) return;

  const call = directReturnValue(owner);
  if (call?.type !== 'call_expression') return;
  const callee = unwrapLiteral(call.childForFieldName('function'));
  if (
    callee?.type === 'identifier' &&
    canonicalTypeScriptName(callee.text) === canonicalTypeScriptName(parameter.text)
  )
    return call;
}

/** A sole literal argument reaches a sole plain parameter. Requiring its call
 * to be the entire body excludes preceding writes and dynamic rebinding. */
export function immediateArgumentInvocation(
  node: SyntaxNode,
  argument = outerParenthesizedExpression(node),
) {
  const args = argument.parent;
  if (args?.type !== 'arguments' || node.childForFieldName('name')) return;
  const outer = args.parent;
  if (outer?.type !== 'call_expression') return;
  const owner = unwrapLiteral(outer.childForFieldName('function'));
  if (
    !owner ||
    (owner.type !== 'arrow_function' && owner.type !== 'function_expression') ||
    owner.childForFieldName('name') ||
    soleChild(args)?.id !== argument.id
  )
    return;
  const call = directParameterCall(owner);
  if (call) return { owner, call };
}

function isUnboundPosition(node: SyntaxNode, value = node): boolean {
  const parent = value.parent;
  if (parent?.type === 'arguments')
    return (
      parent.parent?.type === 'call_expression' &&
      (isDetachedCallback(node) ||
        parent.parent.parent?.type === 'expression_statement' ||
        !!immediateArgumentInvocation(node, value))
    );
  if (parent?.type === 'assignment_expression')
    return parent.childForFieldName('left')?.type === 'identifier';
  // A returned array can contain several callers, each with its own source span.
  const result = parent?.type === 'array' ? parent : value;
  const owner = result.parent;
  return (
    owner?.type === 'return_statement' ||
    (owner?.type === 'arrow_function' && owner.childForFieldName('body')?.id === result.id)
  );
}

/** Direct callees, exported expressions, callbacks and returns may lack a local binding. */
export function unboundCallableName(node: SyntaxNode): string | undefined {
  if (!callableKinds.has(node.type)) return undefined;
  const parent = node.parent;
  const grouped = groupedCallableOwner(node);
  if (
    !grouped &&
    (parent?.type === 'export_statement' || parent?.type === 'parenthesized_expression')
  )
    return anonymousDefaultKeyword(node)?.text;
  if (!grouped && !isUnboundPosition(node)) return undefined;
  return callbackDisplayName(node);
}

export const pairKeyName = (keyNode: SyntaxNode | null | undefined): string | null => {
  if (!keyNode) return null;
  if (keyNode.type === 'property_identifier' || keyNode.type === 'identifier') {
    return methodPropertyName(keyNode) ?? keyNode.text;
  }
  if (keyNode.type === 'string') return methodPropertyName(keyNode) ?? null;
  if (keyNode.type === 'computed_property_name') {
    const value = keyNode.parent?.childForFieldName('value');
    if (value?.type === 'arrow_function' || value?.type === 'function_expression')
      return methodPropertyName(keyNode) ?? null;
  }
  return null;
};

/** Only direct bindings establish a signature. A caller anchor for a
 * wrapped callback does not prove that the wrapper returns that callback. */
export function callableFlowName(node: SyntaxNode): string | undefined {
  if (!callableKinds.has(node.type)) return;
  const parent = node.parent;
  if (parent?.type === 'variable_declarator') {
    const binding = parent.childForFieldName('name');
    return binding?.type === 'identifier' ? binding.text : undefined;
  }
  const owner = outerParenthesizedExpression(node).parent;
  if (owner?.type === 'pair') return pairKeyName(owner.childForFieldName('key')) ?? undefined;
  return unboundCallableName(node);
}

// Shared by the TS and JS grammars, with the same INNER anchor as the CFG.
export function unboundCallableQuery(
  anchor: 'definition.function' | 'declaration.function',
): string {
  const declaration = anchor === 'declaration.function';
  const marker = declaration ? ' @callable.unbound' : '';
  const argument = declaration ? ' @callable.argument' : '';
  // Use the public ESM name while keeping the body at the callable's own position.
  const name = declaration ? 'declaration.name' : 'name';
  const anonymous = '[(arrow_function) (function_expression !name) (generator_function !name)]';
  const callable = `[(arrow_function) (function_expression) (generator_function)] @${anchor}${marker}`;
  // A computed pair has no raw identifier. Only the language's key decoder
  // can prove its name. The scope keeps both the property and its function.
  const key =
    `(computed_property_name ${methodPropertyKeyQuery})` +
    (declaration ? ' @declaration.name @literal.key' : '');
  const value = '[(arrow_function) (function_expression)]';
  const namedProperty = declaration ? 'declaration.property' : 'definition.property';
  const decoded = declaration ? 'literal.key' : 'name.literal';
  // Both graph queries already declare plain return-statement fields.
  // Concise arrows and grouped returns use the same object and key anchors.
  const returned = `(object [
    (pair key: (property_identifier) @${name} value: (identifier)) @${namedProperty}
    (shorthand_property_identifier) @${name} @${namedProperty}
  ])`;
  const property = declaration
    ? `
(variable_declarator name: (identifier)
  value: (object (pair key: ${key} value: ${value}) @declaration.property))`
    : '';
  return `
(export_statement "default" @${name} value: ${anonymous} @${anchor})
; A pair can name a grouped function even when it has a private recursion name.
(parenthesized_expression [(arrow_function) (function_expression) (generator_function)] @${anchor})
; Expose the raw name only for a single fragment spanning the whole key.
; Escape sequences leave it unset so the provider decodes the complete string.
(pair key: (string . (string_fragment)? @${name} .)
  value: [(arrow_function) (function_expression)] @${anchor})
(pair key: ${key} value: ${value} @${anchor})
${property}
${declaration ? `(return_statement ${returned})` : ''}
(return_statement (parenthesized_expression ${returned}))
(arrow_function body: (parenthesized_expression ${returned}))
; A literal key holding a named value has its own declaration, separate
; from the value selected at a call.
(variable_declarator name: (identifier)
  value: (object (pair key: [(string) (number) (computed_property_name ${literalPropertyKeyQuery})] @${name} @${decoded}
    value: [(identifier) (parenthesized_expression)]) @${namedProperty}))
(expression_statement
  (call_expression
    arguments: (arguments ${callable})))
(call_expression function: ${callable})
((decorator (call_expression function: (identifier) @_decorator.marker
  arguments: (arguments [(arrow_function) (function_expression) (generator_function)] @${anchor})))
  (#eq? @_decorator.marker ""))
(call_expression function: [(function_expression !name)
                            (parenthesized_expression [(arrow_function) (function_expression !name)])]
  arguments: (arguments . (comment)* ${anonymous} @${anchor}${argument} (comment)* .))
(assignment_expression left: (identifier) right: ${callable})
(return_statement ${callable})
(return_statement (array ${callable}))
(arrow_function body: ${callable})
(arrow_function body: (array ${callable}))
`;
}

/** A named function or class expression binds its private name inside itself.
 * The public binding still names the sole definition. */
export function expressionNameBinding(scope: Scope) {
  if ((scope.kind !== 'Function' && scope.kind !== 'Class') || !scope.ownedDefs.length) return;
  // Local loaders record parameters at the same range. A parameter or
  // declaration with this spelling shadows the expression's name.
  const self = scope.nameClaims?.find(
    (claim) =>
      claim.kind === 'binding' &&
      claim.purpose === (scope.kind === 'Class' ? 'both' : 'value') &&
      claim.hoisted &&
      !claim.isParameter &&
      sourceRangeKey(claim.range) === sourceRangeKey(scope.range),
  );
  if (!self || scope.bindings.has(self.name) || nameClaimsFor(scope, self.name).length !== 1)
    return;
  const defs = scope.ownedDefs.filter(
    (def) =>
      def.type === scope.kind &&
      def.declarationRange &&
      sourceRangeKey(def.declarationRange) === sourceRangeKey(scope.range),
  );
  if (defs.length !== 1) return;
  return { name: self.name, def: defs[0], range: self.range };
}

export function bindFunctionExpressionNames(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
) {
  const additions = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  function bind(scope: Scope) {
    const self = expressionNameBinding(scope);
    if (!self) return;
    const bucket = additions.get(scope.id) ?? new Map<string, BindingRef[]>();
    if (bucket.has(self.name)) return;
    bucket.set(self.name, [{ def: self.def, origin: 'local', declarationRange: self.range }]);
    additions.set(scope.id, bucket);
  }
  for (const file of files) for (const scope of file.scopes) bind(scope);
}
