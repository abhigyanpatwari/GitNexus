/**
 * `emitScopeCaptures` for TypeScript.
 *
 * Drives the TypeScript scope query against tree-sitter-typescript and groups
 * raw matches into `CaptureMatch[]` for the central extractor. Layers
 * synthesized streams on top:
 *
 *   1. **Import decomposition** — each `import_statement` / re-export is
 *      re-emitted with `@import.kind/source/name/alias/type-only` markers so
 *      `interpretTsImport` can recover the `ParsedImport` shape without
 *      re-parsing raw text (see `import-decomposer.ts`). Unit 2 adds this;
 *      until then, raw `@import.statement` matches flow through as-is.
 *   2. **Dynamic imports** — `import('./m')` is re-emitted as a
 *      decomposed `@import.statement` with `@import.kind=dynamic` so the
 *      central extractor treats it uniformly with static imports.
 *   3. **Function-decl arity metadata** (Unit 5) — `@declaration.parameter-count`
 *      / `@declaration.required-parameter-count` / `@declaration.parameter-types`
 *      synthesized onto function-like declarations so the registry can narrow
 *      overloads.
 *   4. **Callsite arity metadata** (Unit 5) — `@reference.arity` /
 *      `@reference.parameter-types` on every callsite.
 *   5. **Receiver-binding synthesis** (Unit 3) — `this` type anchors on
 *      instance methods, with arrow-function lexical-this walk-up.
 *
 * Derives captures from its inputs and records CommonJS classification for
 * immediate side-channel collection. Performs no I/O.
 */

import {
  recordCommonJsModuleKind,
  recordConditionalEsmExports,
  recordIndexedInvocationFacts,
  recordGenericResults,
  recordReturnedCallables,
  recordAwaitedValue,
} from './module-kind.js';
import {
  captureFactoryReturn,
  captureResultCall,
  type ReturnedCallables,
} from './returned-callables.js';
import { enumConstants, type EnumValues } from './enum-arguments.js';
import {
  captureGenericCall,
  captureGenericResult,
  type GenericResults,
} from './generic-results.js';
import {
  namedUnion,
  positionOf,
  recordGuardDeclaration,
  type ReceiverGuards,
} from './receiver-guards.js';
import {
  importTypePath,
  recordObjectConstraint,
  recordParameterProjection,
  recordProjection,
  recordConstructorMember,
  type TypeProjections,
} from './type-projections.js';
import {
  recordEnumIndexKeys,
  recordIndexSignature,
  type IndexSignatures,
} from './index-signatures.js';
import {
  createTsIndexOperandClassifier,
  createInvocationGuard,
  recordEarlierFieldClear,
  recordFieldReceiverGuard,
  savedIndexRoute,
} from './index-operand.js';
import {
  argumentEvidence,
  inferArgType,
  callRangeKey,
  constructionTypes,
  tsJsCallArguments,
  argumentOperand,
  assertedArgument,
} from './argument-evidence.js';
import {
  makeScopeId,
  type Capture,
  type CaptureMatch,
  type IndexOperand,
  type ReferenceSite,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { classNameAnchor } from '../../class-extractors/configs/typescript-javascript.js';
import { synthesizeTsJsClassIdentity } from './class-identity.js';
import {
  findNodeAtRange,
  findObjectLiteralBindingInfo,
  nodeToCapture,
  outerParenthesizedExpression,
  syntheticCapture,
  type SyntaxNode,
  sourceRangeKey,
} from '../../utils/ast-helpers.js';
import {
  interpretTsTypeBinding,
  isNamedType,
  reducesToContainedType,
  stripNullableUnion,
} from './interpret.js';
import {
  collectTsExportEvidence,
  isDeclarationFileTree,
  namespacePublications,
} from './namespace-exports.js';
import { addEsmExportMarkerCaptures, recordEsmDefault } from '../../ts-js-export-marker.js';
import { splitImportStatement, validImportTypeArguments } from './import-decomposer.js';
import { getTsParser, getTsScopeQueryForTree, tsCachedTreeMatchesGrammar } from './query.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { literalAccessKey, synthesizeTsReceiverBinding } from './receiver-binding.js';
import { recoverJsTsSyntax } from './syntax-recovery.js';
import { validResourceDeclaration } from './resource-declarations.js';
import { inferenceBranch } from './conditional-inference.js';
import {
  arrayBindings,
  arrayParameterPattern,
  captureDestructuredParamNames,
  captureIndexedBinding,
  guardedAccess,
  guardedExpression,
  type PreviousStatement,
  leadingStatement,
  recordParamAccessGuards,
  synthesizeTsDestructuredParamBindings,
} from './param-destructuring.js';
import { tupleBinding } from './tuple-elements.js';
import {
  canonicalTypeScriptName,
  canonicalTypeSpelling,
  unwrappedType,
  isLexicalPropertyKey,
  unwrapLiteral,
  qualifiedHeritageName,
  assertionTypeTail,
  isSymbolShadowed,
  isValueIdentifier,
  literalMethodName,
  methodPropertyName,
  SIMPLE_IDENT_RE,
  patternDeclaresName,
} from './identifiers.js';
import { declaredSymbolKey } from './index-values.js';
import { callableKinds, defaultFactoryResult, outerReference } from './default-factory.js';
import {
  captureIteration,
  captureIterationCall,
  forAwait,
  tsIterationSource,
} from './iteration.js';
import { callableFlowName, unboundCallableName } from './unbound-callables.js';
import {
  constructedOperand,
  recordIndexedInvocation,
  recordIndexedInvocationMember,
  type IndexedInvocations,
} from './indexed-invocations.js';
import { computeTsArityMetadata } from './arity-metadata.js';
import { overloadImplementation } from './overload-implementation.js';
import {
  assignedCallableType,
  callableFieldSignature,
  castTarget,
  closureFieldInitializer,
  enclosingCallableField,
  hasMethodModifier,
  initializerParent,
  isStaticField,
} from './callable-fields.js';
import { isArrayMethodCallbackArrow } from './array-callback.js';
import {
  cjsExportedName,
  isShadowedCjsExportAssignment,
  isUnexportedMemberAssignmentValue,
  keepThisMemberDeclaration,
} from './cjs-export-assignment.js';
import { hasKeyword } from '../../field-extractors/configs/helpers.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import {
  synthesizeCallableFlowCaptures,
  type CallableFlowCaptureOptions,
} from '../../utils/callable-flow-captures.js';
import { jsxCallableSites } from './jsx.js';
import { expressionBranch, guardedAssignment } from './write-paths.js';
import { indexNamedTree } from '../../utils/named-tree.js';
import { synthesizeCjsModuleExports, wrapperThisBinding } from './cjs-module-exports.js';
import {
  constFunctionResult,
  embeddedMemberWrite,
  explicitConstructor,
  synthesizeTsLocalImports,
} from './local-loaders.js';
import {
  applyCallableAliases,
  constructionText,
  choiceOperator,
  selectedOperand,
  tsJsCallableAlternatives,
  type CallableSelector,
  directlyConsumedPropertyAlias,
  prototypeMutation,
  namedObjectAssignment,
  freshAssignArguments,
  immediateObjectResult,
  literalBindings,
  literalCondition,
  captureObjectArgument,
} from './callable-aliases.js';
import { preservePromiseShadows, type CallableAnnotation, type ReceiverFacts } from './awaited.js';
import {
  synthesizePropertyAssignmentLoop,
  propertyValueNode,
  isDefinitePropertyBody,
  type PropertyLoopContext,
} from './property-assignment-loop.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { classifyUntypedMethodReturn } from '../../utils/untyped-method-return.js';
import {
  MAX_CHAIN_DEPTH,
  unwrapTransparentReceiver,
  type ElementIndexEvidence,
} from '../../utils/call-analysis.js';
import {
  deriveDefaultExportHocName,
  isBlockedDefaultExportHoc,
  isBlockedPairCallbackRegistration,
  isComponentHelper,
  isDefaultExportHocFunctionNode,
} from '../../ts-js-hoc-utils.js';

const TS_JS_NESTED_SCOPE_TYPES = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
  'class_declaration',
  'class',
  'generator_function',
  'generator_function_declaration',
]);

function tsJsEnclosingClassName(fnNode: SyntaxNode): string | null {
  let cur: SyntaxNode | null = fnNode.parent;
  while (cur !== null) {
    if (cur.type === 'class_declaration' || cur.type === 'class') {
      return cur.childForFieldName('name')?.text ?? null;
    }
    cur = cur.parent;
  }
  return null;
}

const WRAPPED_METHOD_MODIFIERS = new Set(['async', '*', 'get', 'set', 'static']);
const STATEMENT_BLOCK = new Set(['statement_block']);
const VARIABLE_DECLARATIONS = new Set(['lexical_declaration', 'variable_declaration']);

function methodAliasAssignment(stmt: SyntaxNode) {
  if (!VARIABLE_DECLARATIONS.has(stmt.type) || stmt.namedChildCount !== 1) return null;
  const declaration = stmt.namedChild(0);
  const name = declaration?.childForFieldName('name');
  if (name?.type !== 'identifier') return null;
  return {
    targetName: canonicalTypeScriptName(name.text),
    valueNode: declaration?.childForFieldName('value') ?? null,
  };
}

function conditionalArms(stmt: SyntaxNode) {
  if (stmt.type !== 'if_statement') return null;
  const first = stmt.childForFieldName('consequence');
  const alternate = stmt.childForFieldName('alternative');
  const last = alternate?.type === 'else_clause' ? alternate.namedChild(0) : alternate;
  return first && last ? [first, last] : null;
}

function callsParentMethod(expr: SyntaxNode, methodName: string | undefined): boolean {
  if (expr.type !== 'call_expression' || methodName === undefined) return false;
  const fn = expr.childForFieldName('function');
  if (fn?.childForFieldName('object')?.type !== 'super') return false;
  if (fn.type === 'member_expression') return fn.childForFieldName('property')?.text === methodName;
  return (
    fn.type === 'subscript_expression' &&
    methodPropertyName(fn.childForFieldName('index')) === methodName
  );
}

function methodWriteTarget(write: SyntaxNode, initializedThrough: number) {
  if (write.type === 'variable_declarator') {
    // A later `var x = ...` can overwrite the same function-scoped binding.
    if (write.startIndex < initializedThrough || write.parent?.type !== 'variable_declaration')
      return null;
    return write.childForFieldName('value') && write.childForFieldName('name');
  }
  const kind = write.childForFieldName('kind')?.type;
  if (kind === 'let' || kind === 'const') return null;
  return write.childForFieldName(write.type === 'update_expression' ? 'argument' : 'left');
}

/** Include captured assignments, but leave a nested function's own bindings alone. */
function methodWriteLookup(body: SyntaxNode | null) {
  let writes: SyntaxNode[] | undefined;
  return (name: string, initializedThrough = 0): boolean => {
    if (!body) return false;
    writes ??= body.descendantsOfType([
      'assignment_expression',
      'augmented_assignment_expression',
      'update_expression',
      'for_in_statement',
      'variable_declarator',
    ]);
    return writes.some((write) => {
      const target = methodWriteTarget(write, initializedThrough);
      if (!target || !patternDeclaresName(unwrapTransparentReceiver(target), name)) return false;
      return !isSymbolShadowed(write, name, body);
    });
  };
}

function classifyTsJsUntypedMethodReturn(
  fnNode: SyntaxNode,
  methodName: string | undefined,
  documentedType?: string | null,
): SymbolDefinition['untypedReturnKind'] {
  if (fnNode.type !== 'method_definition') return undefined;
  const className = tsJsEnclosingClassName(fnNode);
  const declared = fnNode.childForFieldName('return_type')?.namedChild(0)?.text ?? documentedType;
  if (declared && declared !== className) return undefined;
  if (fnNode.children.some((child) => WRAPPED_METHOD_MODIFIERS.has(child.type))) {
    return declared ? undefined : 'unknown';
  }
  const body = fnNode.childForFieldName('body');
  const isWritten = methodWriteLookup(body);
  const kind = classifyUntypedMethodReturn(body, {
    nestedScopeTypes: TS_JS_NESTED_SCOPE_TYPES,
    blockTypes: STATEMENT_BLOCK,
    returnNodeType: 'return_statement',
    unwrapReturnExpr: (ret) => {
      const expr = ret.namedChildren.find((child) => !child.isExtra);
      return expr ? unwrapTransparentReceiver(expr) : null;
    },
    isSelfExpr: (expr) => expr.type === 'this',
    isSelfConstructionExpr: (expr) => {
      const ctor = expr.type === 'new_expression' ? expr.childForFieldName('constructor') : null;
      if (ctor?.type !== 'identifier' || !className) return false;
      const name = canonicalTypeScriptName(className);
      return (
        canonicalTypeScriptName(ctor.text) === name &&
        !isSymbolShadowed(ctor, name, fnNode.parent) &&
        !isWritten(name)
      );
    },
    isSuperCallExpr: (expr) => callsParentMethod(expr, methodName),
    aliasName: (expr) => {
      if (expr.type !== 'identifier') return undefined;
      const name = canonicalTypeScriptName(expr.text);
      return isSymbolShadowed(expr, name, body) ? undefined : name;
    },
    isAliasWritten: isWritten,
    parseSimpleAssignment: methodAliasAssignment,
    extractExhaustiveBranchArms: conditionalArms,
  });
  // When delegating to a parent declared to return its own class, its body
  // distinguishes returning the original receiver from constructing a fresh instance.
  if (declared) return kind === 'self' ? kind : undefined;
  return kind ?? 'unknown';
}

// A field's public signature can differ from the function assigned to it.
// Only a direct, non-generic declaration supplies a closed result here.
function callableFieldReturn(fn: SyntaxNode) {
  const field = enclosingCallableField(fn);
  if (!field) return;
  const signature = callableFieldSignature(field, fn);
  const result = signature?.childForFieldName('return_type');
  if (!signature || !result || signature.childForFieldName('type_parameters')) return;
  return result.type === 'type_annotation'
    ? result.namedChildren.find((node) => !node.isExtra)
    : result;
}

// Objects and large or complex classes can lack a complete shape. Keep
// access information on the declaration when a shape cannot supply it.
export function recordTsJsMethodAccess(
  node: SyntaxNode,
  grouped: CaptureMatch,
  filePath: string,
  facts?: TypeProjections,
  access?: 'private' | 'protected',
) {
  if (!grouped['@declaration.method']) return facts;
  const name = grouped['@declaration.name']?.text;
  if (access || node.firstChild?.type !== 'property_identifier') {
    const accessor = hasMethodModifier(node, 'get') || hasMethodModifier(node, 'set');
    if (access || accessor)
      facts = additionalMethodAccess(node, name, filePath, facts, accessor, access);
  }
  return name === 'constructor' ? recordConstructorMember(node, facts) : facts;
}

function additionalMethodAccess(
  node: SyntaxNode,
  name: string | undefined,
  filePath: string,
  facts: TypeProjections | undefined,
  accessor: boolean,
  access?: 'private' | 'protected',
) {
  const { row, column } = node.startPosition;
  const key = row + 1 + ':' + column;
  const owner = node.parent?.parent?.startPosition;
  const shape = owner && facts?.[owner.row + 1 + ':' + owner.column];
  if (!access && shape?.kind === 'shape' && shape.accessors?.[key]) return facts;
  facts ??= {};
  facts[key] = { kind: 'method-access', access, accessor };
  // A graph-selected object method can omit its range. Use the parser's
  // owner, which can differ from the name used to invoke a copied object.
  if (name && node.parent?.type === 'object') {
    const binding = findObjectLiteralBindingInfo(node, filePath);
    if (binding) facts[literalAccessKey(binding.ownerId, name)] = facts[key];
  }
  return facts;
}

export function captureTsJsMethodReturn(
  node: SyntaxNode,
  grouped: Record<string, Capture>,
  documentedType?: string | null,
): void {
  const anchor = grouped['@declaration.method'];
  if (!anchor || grouped['@declaration.overload-signature']) return;
  const result = documentedType ?? grouped['@declaration.return-type']?.text;
  if (!result) {
    const type = callableFieldReturn(node);
    if (type)
      grouped['@declaration.return-type'] = tsJsScopeCapture('@declaration.return-type', type);
  }
  if (result && hasMethodModifier(node, 'get')) {
    grouped['@declaration.field-type'] = syntheticCapture('@declaration.field-type', node, result);
  }
  const kind = classifyTsJsUntypedMethodReturn(
    node,
    grouped['@declaration.name']?.text,
    documentedType,
  );
  if (documentedType) {
    grouped['@declaration.method'] = {
      ...anchor,
      declaration: { returnType: documentedType, untypedReturnKind: kind ?? 'unknown' },
    };
  } else if (kind) {
    grouped['@declaration.method'] = { ...anchor, declaration: { untypedReturnKind: kind } };
  }
}

function memberNameCaptureTag(grouped: CaptureMatch) {
  if (grouped['@computed.key']) return;
  if (
    grouped['@declaration.method'] ||
    grouped['@declaration.property'] ||
    grouped['@enum.member'] ||
    grouped['@literal.key']
  )
    return '@declaration.name';
  if (grouped['@reference.call.member'] || grouped['@reference.literal-key'])
    return '@reference.name';
  if (grouped['@type-binding.return']) return '@type-binding.name';
}

function constructorIdentifier(node: SyntaxNode | null | undefined) {
  const value = node && unwrapTransparentReceiver(node);
  // Both grammars give undefined its own kind even when it names a local value.
  if (value?.type === 'identifier' || value?.type === 'undefined')
    return canonicalTypeScriptName(value.text);
}

/** Every possible result must name the same lexical binding. */
function constructorBranch(node: SyntaxNode) {
  const conditional = node.type === 'ternary_expression';
  const op = conditional ? '?' : node.childForFieldName('operator')?.type;
  if (op !== '?' && op !== '&&' && op !== '||' && op !== '??') return;
  let left = node.childForFieldName(conditional ? 'consequence' : 'left');
  const right = node.childForFieldName(conditional ? 'alternative' : 'right');
  // The left of || can only win when both operands of its && are truthy.
  if (op === '||' && left?.childForFieldName('operator')?.type === '&&')
    left = left.childForFieldName('right');
  const name = constructorIdentifier(left);
  return name && name === constructorIdentifier(right) ? name : undefined;
}

function constructorNamespace(node: SyntaxNode) {
  if (node.type === 'member_expression' && !node.hasError && node.text.includes('!'))
    return constructorNamespaceChain(node);
  const identifier = constructorIdentifier(node);
  if (identifier) return identifier;
  if (node.type === 'ternary_expression' || node.type === 'binary_expression')
    return constructorBranch(node);
  const operand = castOperand(node);
  if (!operand) return;
  if (node.type === 'satisfies_expression') return constructorIdentifier(operand);
  const query = castTarget(node);
  if (query?.type !== 'type_query') return;
  const name = constructorIdentifier(propertyValueNode(operand));
  return name && name === constructorIdentifier(codeChildren(query)[0]) ? name : undefined;
}

// Non-null assertions can occur between any two namespace components.
// Require an identifier root, so a cast to any cannot supply a binding.
function constructorNamespaceChain(node: SyntaxNode) {
  const path: string[] = [];
  let current = node;
  while (current.type === 'member_expression') {
    const object = current.childForFieldName('object');
    const member = constructorMember(current);
    if (!object || !member || current.childForFieldName('optional_chain')) return;
    path.push(member.name);
    current = unwrapTransparentReceiver(object);
  }
  const root = constructorIdentifier(current);
  if (!root) return;
  path.push(root);
  path.reverse();
  return path.join('.');
}

function constructorMember(target: SyntaxNode) {
  const property = target.childForFieldName('property');
  if (property?.type === 'property_identifier')
    return { property, name: canonicalTypeScriptName(property.text) };
  const index = target.childForFieldName('index');
  const name = literalMethodName(index);
  // A literal dot belongs to the key and cannot introduce a namespace.
  if (index && name && SIMPLE_IDENT_RE.test(name)) return { property: index, name };
}

function constructorPath(node: SyntaxNode) {
  const value = unwrapTransparentReceiver(node);
  const target = value.type === 'instantiation_expression' ? codeChildren(value)[0] : value;
  if (!target) return;
  const path =
    constructorIdentifier(target) ??
    qualifiedHeritageName(target) ??
    tsJsCallableReference(target)?.qualifiedName;
  if (path) return { target, path };
  if (target.type !== 'member_expression' && target.type !== 'subscript_expression') return;
  const object = target.childForFieldName('object');
  const member = constructorMember(target);
  if (!object || !member) return;
  const base = unwrapTransparentReceiver(object);
  const { name } = member;
  if (base.type === 'object') {
    const field = literalBindings(base)?.get(name);
    if (field?.type === 'shorthand_property_identifier') return { target, path: name };
    const value = field?.childForFieldName('value');
    const binding = value && qualifiedHeritageName(value);
    if (binding) return { target, path: binding };
    return;
  }
  const namespace = constructorNamespace(base) ?? qualifiedHeritageName(base);
  if (namespace) return { target, path: namespace + '.' + name };
}

/** Parentheses and non-null assertions are not part of the constructor's lookup name. */
function groupedConstructionReceiver(operand: SyntaxNode): string | undefined {
  const target = operand.childForFieldName('constructor');
  if (
    !target ||
    (target.type !== 'parenthesized_expression' &&
      target.type !== 'non_null_expression' &&
      target.type !== 'subscript_expression' &&
      !(target.type === 'member_expression' && /[(!]/.test(target.text)))
  )
    return;
  const name = constructorPath(target);
  // A lexical key may change the length of the receiver later. Keep its
  // original producer range just as for a literal index.
  if (!name)
    return unwrapLiteral(target)?.type === 'subscript_expression' ? operand.text : undefined;
  return constructionText(operand, name.path, appliedCallTypes(operand));
}

/** Decode identifier escapes in property names and type parameters before shared parsing. */
export function tsJsScopeCapture(tag: string, node: SyntaxNode): Capture {
  const capture = nodeToCapture(tag, node);
  if (node.type === 'type_parameters' && capture.text.includes('\\'))
    return { ...capture, text: canonicalTypeSpelling(capture.text) };
  // A new-expression can contain trivia or assertions between namespace components.
  // Keep the written range and use the same path for the call and its result.
  if (
    (tag === '@reference.qualified-name' || tag === '@type-binding.type') &&
    node.type === 'member_expression' &&
    /[(!\s/\\]/.test(capture.text) &&
    node.parent?.type === 'new_expression'
  ) {
    const path = constructorPath(node)?.path;
    if (path) return { ...capture, text: path };
  }
  if (
    (tag === '@declaration.name' || tag === '@reference.name' || tag === '@type-binding.name') &&
    capture.text.includes('\\') &&
    (node.type === 'property_identifier' || node.type === 'private_property_identifier')
  )
    return { ...capture, text: canonicalTypeScriptName(capture.text) };
  return capture;
}

/** tree-sitter-typescript node types for function-like scopes that may
 *  carry a synthesized `this` binding. Kept in sync with the
 *  `@scope.function` patterns in `query.ts`. */
export const FUNCTION_NODE_TYPES = [
  'method_definition',
  'method_signature',
  'abstract_method_signature',
  'arrow_function',
  'function_expression',
  'function_declaration',
  'generator_function_declaration',
  // The EXPRESSION form (`const g = function* () {}`). Both queries capture it
  // as `@scope.function`, and both `this`-boundary lists already carry it, but
  // this list did not — so callable-flow synthesis and the body-block filter
  // treated a generator expression as a non-function.
  //
  // Measured: adding it changes no graph output today. A generator-expression
  // binding still emits a `Const` node rather than a `Function` one, so the
  // call never resolves either way — that label comes from the definition
  // rules, not from here, and closing it is a separate change. This entry is
  // list consistency, enforced by
  // `test/unit/ts-js-function-node-type-lists.test.ts`.
  'generator_function',
  'function_signature',
  'class_static_block',
] as const;

/** Nodes whose `statement_block` child is their BODY, not a nested block.
 *  Such a block duplicates the enclosing Function scope — see the emit-side
 *  filter in `emitTsScopeCaptures`. */
const FUNCTION_BODY_OWNER_TYPES: ReadonlySet<string> = new Set(FUNCTION_NODE_TYPES);

/** Direct-child node types that create a BINDING in their enclosing block.
 *  `variable_declaration` (`var`) is deliberately absent: it hoists past the
 *  block to the function, so a block containing only `var` binds nothing. */
const BLOCK_BINDING_CHILD_TYPES: ReadonlySet<string> = new Set([
  'lexical_declaration',
  'interface_declaration',
  'type_alias_declaration',
  'class_declaration',
  'function_declaration',
  'generator_function_declaration',
]);

/** True when `block` directly declares a name, i.e. it is a real environment
 *  record rather than punctuation. A block that binds nothing is transparent to
 *  every scope-chain walk — a lookup finds nothing in it and continues to the
 *  parent — so emitting a scope for it costs tree size and walk depth and buys
 *  exactly nothing. Only DIRECT children count: a declaration in a nested block
 *  belongs to that block, which gets its own scope by the same rule. */
const blockDeclaresBinding = (block: SyntaxNode): boolean => {
  const owner = block.parent?.type;
  // An explicit export list makes unlisted declarations private to that
  // ambient module block. Implicit exports still participate in augmentation.
  if (owner === 'module') return !namespacePublications(block).implicit;
  if (owner === 'internal_module' || owner === 'ambient_declaration') return false;
  for (let i = 0; i < block.namedChildCount; i++) {
    const child = block.namedChild(i);
    if (child !== null && BLOCK_BINDING_CHILD_TYPES.has(child.type)) return true;
    if (child?.type === 'using_declaration' && validResourceDeclaration(child)) return true;
  }
  return false;
};

/** Declaration anchors that carry function-like arity metadata. */
const FUNCTION_DECL_TAGS = ['@declaration.method', '@declaration.function'] as const;

/** Callsite anchors that should carry `@reference.arity` + param types. */
const CALL_TAGS = [
  '@reference.call.free',
  '@reference.call.member',
  '@reference.call.constructor',
] as const;

function selectedIdentifier(node: SyntaxNode, select: CallableSelector) {
  const operand = node.type === 'parenthesized_expression' ? unwrapTransparentReceiver(node) : node;
  const selected = select(operand);
  if (selected !== operand && selected.type === 'identifier') return selected;
}

function indexedCallableReference(
  member: SyntaxNode,
  assigned: SyntaxNode | undefined,
  select: CallableSelector,
) {
  const write = member.parent;
  if (
    write?.type !== 'assignment_expression' &&
    write?.type !== 'variable_declarator' &&
    !(write?.type === 'augmented_assignment_expression' && guardedAssignment(write))
  )
    return;
  const anchor = member.childForFieldName('index');
  const name = methodPropertyName(anchor && select(anchor));
  const object = member.childForFieldName('object');
  const receiver = object && unwrapTransparentReceiver(object);
  if (!anchor || !name || name.includes('.') || receiver?.type !== 'identifier') return;
  const qualifiedName = canonicalTypeScriptName(receiver.text) + '.' + name;
  return { anchor: assigned ?? anchor, name, qualifiedName };
}

/** A computed store with no proven key must not seed the receiver as a
 * callable. Only logical compound assignments can store the RHS itself. */
export function callableAssignment(
  node: SyntaxNode,
  select: CallableSelector = selectedOperand,
): readonly [] | undefined {
  if (node.type === 'augmented_assignment_expression' && !guardedAssignment(node)) return [];
  if (node.type === 'variable_declarator') return;
  const left = propertyValueNode(node.childForFieldName('left') ?? undefined);
  if (left?.type === 'subscript_expression' && !indexedCallableReference(left, undefined, select))
    return [];
}

// The module's this can name an export. Inside a method only the write
// destination needs qualification, so this.run cannot seed a lexical run.
function qualifiedThisMember(receiver: SyntaxNode, member: SyntaxNode, assigned: boolean) {
  if (wrapperThisBinding(receiver)) return true;
  const write = member.parent;
  return (
    !assigned &&
    (write?.type === 'assignment_expression' ||
      write?.type === 'augmented_assignment_expression') &&
    write.childForFieldName('left')?.id === member.id
  );
}

// Preserve the property span while normalizing the receiver path. A call,
// index expression or other computed receiver cannot identify a module here.
export function tsJsCallableReference(
  node: SyntaxNode,
  select: CallableSelector = selectedOperand,
): ReturnType<NonNullable<CallableFlowCaptureOptions['extractCallableReference']>> {
  const selected = selectedIdentifier(node, select);
  if (selected) return { anchor: selected, name: canonicalTypeScriptName(selected.text) };
  // A function installed on a member is a qualified target with its own
  // declaration span. Its key alone is not a lexical reference.
  const assigned = callableKinds.has(node.type) && node.parent?.type === 'assignment_expression';
  const member = assigned ? node.parent.childForFieldName('left') : node;
  if (member?.type === 'subscript_expression')
    return indexedCallableReference(member, assigned ? node : undefined, select);
  if (member?.type !== 'member_expression') return;
  const text = member.text;
  if (!assigned && !text.startsWith('this.') && !/[?(\s/\\]/.test(text)) return;
  const object = member.childForFieldName('object');
  const anchor = member.childForFieldName('property');
  if (!object || anchor?.type !== 'property_identifier') return;
  const receiver = unwrapTransparentReceiver(object);
  if (receiver.type === 'this' && !qualifiedThisMember(receiver, member, assigned)) return;
  const owner =
    receiver.type === 'identifier' || receiver.type === 'this'
      ? canonicalTypeScriptName(receiver.text)
      : qualifiedHeritageName(receiver);
  if (!owner) return;
  const name = canonicalTypeScriptName(anchor.text);
  return { anchor: assigned ? node : anchor, name, qualifiedName: owner + '.' + name };
}

export function scopedCallableOptions(
  defaults: CallableFlowCaptureOptions,
  select?: CallableSelector,
): CallableFlowCaptureOptions {
  if (!select) return defaults;
  return {
    ...defaults,
    extractCallCallee(call) {
      const callee = defaults.extractCallCallee?.(call) ?? call.childForFieldName('function');
      if (callee?.type !== 'parenthesized_expression') return callee ?? undefined;
      // Return the identifier itself so local copies use the binding path.
      return selectedIdentifier(callee, select) ?? callee;
    },
    extractAssignment: (node) => callableAssignment(node, select),
    extractCallableReference: (node) => tsJsCallableReference(node, select),
    valueAlternatives: (node) => tsJsCallableAlternatives(node, select),
  };
}

const TS_CALLABLE_CAPTURE_OPTIONS = {
  extractCallableReference: tsJsCallableReference,
  functionName: callableFlowName,
  extractFunctionParameters: tsJsCallableParameters,
  extractParameterBinding: tsJsParameterBinding,
  functionNodeTypes: new Set<string>(FUNCTION_NODE_TYPES),
  ...jsxCallableSites,
  extractCallArguments: tsJsCallArguments,
  parameterListNodeTypes: new Set(['formal_parameters', 'arguments']),
  parameterNodeTypes: new Set([
    'required_parameter',
    'optional_parameter',
    'rest_pattern',
    'identifier',
  ]),
  bindingNodeTypes: new Set(['variable_declarator']),
  assignmentNodeTypes: new Set(['assignment_expression', 'augmented_assignment_expression']),
  extractAssignment: callableAssignment,
  valueAlternatives: tsJsCallableAlternatives,
  identifierNodeTypes: new Set([
    'identifier',
    'property_identifier',
    'shorthand_property_identifier_pattern',
    'private_property_identifier',
  ]),
} as const;

/** Match runtime argument slots, including bare arrows and excluding the
 * compile-time-only TypeScript receiver annotation. */
export function tsJsFunctionParameters(node: SyntaxNode): SyntaxNode[] {
  const list = node.childForFieldName('parameters');
  if (!list) {
    const parameter = node.childForFieldName('parameter');
    return parameter ? [parameter] : [];
  }
  return list.namedChildren.filter(
    (p) =>
      !p.isExtra &&
      !(p.type === 'required_parameter' && p.childForFieldName('pattern')?.type === 'this'),
  );
}

/** Each top-level binding in a destructured rest tuple receives one actual argument. */
export function tsJsCallableParameters(node: SyntaxNode): SyntaxNode[] {
  const slots = tsJsFunctionParameters(node);
  const last = slots.at(-1);
  const rest = last?.type === 'required_parameter' ? last.childForFieldName('pattern') : last;
  const tuple = rest?.type === 'rest_pattern' && arrayParameterPattern(rest);
  if (!tuple) return slots;
  const start = slots.length - 1;
  for (const { path, local, rest } of arrayBindings(tuple)) {
    if (rest || path.length !== 1) continue;
    const index = start + path[0];
    while (slots.length <= index) slots.push(tuple);
    slots[index] = local;
  }
  return slots;
}

/** A destructured field or a rest array cannot stand for the argument itself. */
export function tsJsParameterBinding(parameter: SyntaxNode): SyntaxNode | undefined {
  if (isValueIdentifier(parameter)) return parameter;
  const name = parameter.childForFieldName(
    parameter.type === 'assignment_pattern' ? 'left' : 'pattern',
  );
  return isValueIdentifier(name) ? name : undefined;
}

function callbackArgumentSite(
  facts: ReturnedCallables,
  call: SyntaxNode,
  args: readonly SyntaxNode[],
  grouped: Record<string, Capture>,
) {
  const free = grouped['@reference.call.free'];
  if (free) {
    if (args.length === 1 && args[0].type === 'identifier')
      captureParameterCall(facts, free, call, args[0]);
    return free;
  }
  const member = grouped['@reference.call.member'];
  if (!member) return;
  const callee = call.childForFieldName('function');
  const name = callee?.childForFieldName('property')?.text;
  if (args.length && (name === 'call' || name === 'apply')) {
    facts.callbackInvocations ??= {};
    facts.callbackInvocations[sourceRangeKey(member.range)] = null;
    return member;
  }
  captureParameterCall(facts, member, call, callee?.childForFieldName('object'));
}

/** A single plain assignment may replace the receiver before the invocation. */
function assignedReceiver(block: SyntaxNode, receiver: SyntaxNode) {
  const statement = block.firstNamedChild;
  const write = statement?.firstNamedChild;
  if (
    block.namedChildCount !== 2 ||
    statement?.type !== 'expression_statement' ||
    write?.type !== 'assignment_expression'
  )
    return;
  const left = write.childForFieldName('left');
  const right = write.childForFieldName('right');
  if (
    left?.type === 'identifier' &&
    right?.type === 'identifier' &&
    canonicalTypeScriptName(left.text) === canonicalTypeScriptName(receiver.text)
  )
    return right;
}

function directConsumer(call: SyntaxNode, receiver: SyntaxNode) {
  const parent = outerReference(call).parent;
  const block =
    parent?.type === 'return_statement' || parent?.type === 'expression_statement'
      ? parent.parent
      : undefined;
  const fn = block?.type === 'statement_block' ? block.parent : parent;
  if (
    fn?.type !== 'arrow_function' &&
    fn?.type !== 'function_declaration' &&
    fn?.type !== 'function_expression'
  )
    return;
  const source =
    block && block.namedChildCount !== 1 ? assignedReceiver(block, receiver) : receiver;
  if (source) return { fn, source };
}

/** Defaults and patterns can modify a sibling parameter. */
function captureParameterCall(
  facts: ReturnedCallables,
  at: Capture,
  call: SyntaxNode,
  receiver: SyntaxNode | null | undefined,
) {
  if (receiver?.type !== 'identifier') return;
  const consumer = directConsumer(call, receiver);
  if (!consumer) return;
  const name = canonicalTypeScriptName(consumer.source.text);
  const current = canonicalTypeScriptName(receiver.text);
  let owned = false;
  let slot = -1;
  for (const [i, parameter] of tsJsFunctionParameters(consumer.fn).entries()) {
    if (parameter.type === 'assignment_pattern' || parameter.childForFieldName('value')) return;
    const binding = tsJsParameterBinding(parameter);
    if (!binding) return;
    const identifier = canonicalTypeScriptName(binding.text);
    if (identifier === current) owned = true;
    if (identifier === name) {
      if (slot !== -1) return;
      slot = i;
    }
  }
  if (!owned || slot === -1) return;
  facts.callbackInvocations ??= {};
  facts.callbackInvocations[sourceRangeKey(at.range)] = slot;
}

function assignedObjectKeys(
  grouped: Record<string, Capture>,
  index: number,
  object: SyntaxNode,
  freeTarget: boolean,
  captured?: ReturnType<typeof captureObjectArgument>,
) {
  if (!index || object.type !== 'object') return null;
  const name = grouped['@reference.name']?.text;
  if (!freeTarget && name !== 'assign' && name !== 'defineProperties') return null;
  // Callback capture already inspected a free call's object in reverse.
  if (captured !== undefined) return captured && { assignedKeys: [...captured.keys()].reverse() };
  const fields = literalBindings(object);
  return fields ? { assignedKeys: [...fields.keys()] } : null;
}

// This only gates key capture. The resolver still checks the value at
// the alias declaration. An escape can spell part of either identifier.
export function mayCopyMutator(text: string) {
  return (
    text.includes('import') ||
    text.includes('require') ||
    text.includes(String.raw`\u`) ||
    text.includes(String.raw`\x`) ||
    (text.includes('Object') && (text.includes('assign') || text.includes('defineProperties')))
  );
}

export function captureTsJsArguments(
  grouped: Record<string, Capture>,
  call: SyntaxNode,
  facts: ReturnedCallables,
  jsDocCast?: (node: SyntaxNode) => string | undefined,
  copiedMutator = false,
) {
  const args = tsJsCallArguments(call);
  const tagged = args[0]?.type === 'template_string' && args[0].parent?.id === call.id;
  const free = grouped['@reference.call.free'];
  const supplied = !tagged && callbackArgumentSite(facts, call, args, grouped);
  let details: NonNullable<ReferenceSite['argumentDetails']>[number][] | undefined;
  let spreadCount = 0;
  const types = args.map((arg, index) => {
    if (tagged && index === 0) return 'TemplateStringsArray';
    if (arg.type === 'spread_element' && spreadCount++ === 0)
      grouped['@reference.first-positional-spread'] = syntheticCapture(
        '@reference.first-positional-spread',
        call,
        String(index),
      );
    const ctor = arg.type === 'new_expression' ? arg.childForFieldName('constructor') : null;
    if (ctor?.type === 'identifier') {
      // Array and RegExp literals have the same type spelling as a direct
      // construction. Only a written callee requires a value lookup.
      details ??= args.map(() => ({}));
      details[index] = { lookup: { kind: 'call', name: canonicalTypeScriptName(ctor.text) } };
      return ctor.text;
    }
    return inferArgType(arg);
  });
  if (details)
    grouped['@reference.argument-details'] = syntheticCapture(
      '@reference.argument-details',
      call,
      JSON.stringify(details),
    );
  const evidence = args.map((arg, index) => {
    if (tagged && index === 0) return { templateObject: true as const };
    const value = argumentOperand(arg, jsDocCast);
    if (typeof value === 'string') return assertedArgument(value);
    if (!value) return null;
    // The grammar names this identifier like a literal. It can still be
    // bound by a parameter, import or local declaration.
    if (value.type === 'undefined') {
      types[index] = '';
      return { binding: 'undefined' };
    }
    if (value.type === 'unary_expression' && value.childForFieldName('operator')?.type === 'void') {
      types[index] = 'undefined';
      return null;
    }
    if (!types[index] && value.type === 'identifier')
      return { binding: canonicalTypeScriptName(value.text) };
    const fact = argumentEvidence(value, inferArgType);
    let captured: ReturnType<typeof captureObjectArgument> | undefined;
    if (!fact && value.type === 'object' && supplied && !spreadCount && (free || !index))
      captured = captureObjectArgument(facts, supplied.range, index, value);
    if (value.type === 'template_string' && fact === null) {
      types[index] = '';
      return { deferredTemplate: true as const };
    }
    return (
      fact ??
      assignedObjectKeys(
        grouped,
        index,
        value,
        copiedMutator && !types[0] && (!!free || !!grouped['@reference.call.member']),
        captured,
      )
    );
  });
  if (spreadCount)
    grouped['@reference.spread-count'] = syntheticCapture(
      '@reference.spread-count',
      call,
      String(spreadCount),
    );
  grouped['@reference.arity'] = syntheticCapture('@reference.arity', call, String(args.length));
  grouped['@reference.parameter-types'] = syntheticCapture(
    '@reference.parameter-types',
    call,
    JSON.stringify(types),
  );
  return {
    args,
    tagged,
    evidence: evidence.some((value) => value !== null) ? evidence : undefined,
  };
}

function pickFirstCapture(grouped: CaptureMatch, tags: readonly string[]): Capture | undefined {
  for (const tag of tags) {
    const cap = grouped[tag];
    if (cap !== undefined) return cap;
  }
  return undefined;
}

function pickFirstNode(
  grouped: Record<string, SyntaxNode | undefined>,
  tags: readonly string[],
): SyntaxNode | undefined {
  for (const tag of tags) {
    const node = grouped[tag];
    if (node !== undefined) return node;
  }
  return undefined;
}

// Qualified constructors and JSX names have their own query captures.
const MEMBER_TARGETS = new Map<
  string,
  readonly [field: string, tag: '@reference.call.member' | '@reference.write.member' | null]
>([
  ['call_expression', ['function', '@reference.call.member']],
  ['assignment_expression', ['left', '@reference.write.member']],
  ['augmented_assignment_expression', ['left', '@reference.write.member']],
  ['update_expression', ['argument', '@reference.write.member']],
  ['new_expression', ['constructor', null]],
  ['jsx_self_closing_element', ['name', null]],
  ['jsx_opening_element', ['name', null]],
]);

// A satisfaction check keeps the operand's signature. A cast can replace it,
// so require a type query on the very same property path.
function preservesMemberCall(
  wrapper: SyntaxNode,
  member: SyntaxNode,
  operand: SyntaxNode,
): boolean {
  const kind = wrapper.type;
  if (kind === 'instantiation_expression') return codeChildren(wrapper)[0]?.id === operand.id;
  if (kind !== 'satisfies_expression' && kind !== 'as_expression' && kind !== 'type_assertion')
    return false;
  if (castOperand(wrapper)?.id !== operand.id) return false;
  if (kind === 'satisfies_expression') return true;
  const type = castTarget(wrapper);
  if (type?.type !== 'type_query') return false;
  const path = qualifiedHeritageName(member);
  const query = codeChildren(type)[0];
  return path !== undefined && !!query && qualifiedHeritageName(query) === path;
}

function appliedCallTypes(call: SyntaxNode) {
  const direct = call.childForFieldName('type_arguments');
  if (direct) return direct;
  const callee = call.childForFieldName('function') ?? call.childForFieldName('constructor');
  if (callee?.type !== 'parenthesized_expression') return;
  const value = unwrapTransparentReceiver(callee);
  return value.type === 'instantiation_expression'
    ? value.childForFieldName('type_arguments')
    : undefined;
}

// Defer an identifier key until lexical binding proves its constant value.
// The index expression remains a separate lexical read.
function deferConstructorKey(
  callee: SyntaxNode | null,
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
) {
  const target = unwrapLiteral(callee);
  if (target?.type !== 'subscript_expression' || callee?.parent?.type !== 'new_expression')
    return false;
  const key = unwrapLiteral(target.childForFieldName('index'));
  const object = target.childForFieldName('object');
  if (key?.type !== 'identifier' || object?.type !== 'identifier') return false;
  grouped['@computed.constructor'] = syntheticCapture('@computed.constructor', callee.parent, '');
  if (grouped['@reference.call.constructor']) {
    grouped['@reference.name'] = nodeToCapture('@reference.name', key);
    nodes['@reference.name'] = key;
    grouped['@reference.qualified-name'] = nodeToCapture('@reference.qualified-name', target);
    nodes['@reference.qualified-name'] = target;
  }
  return true;
}

// A construction can supply another constructor. Keep the outer operand's
// written range. Its identity comes from the inner invocation, never its name.
function captureGroupedConstructor(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
): boolean {
  const tag = grouped['@type-binding.constructor'] ? '@type-binding.type' : '@reference.name';
  const operand = nodes[tag];
  // Only a proven constructor path can supply an inferred type. Stripping an
  // opaque qualifier would turn (api as any).Group into the local Group.
  if (tag === '@type-binding.type' && operand?.type === 'member_expression')
    return isNamedType(grouped[tag].text);
  if (
    operand?.type !== 'parenthesized_expression' &&
    operand?.type !== 'non_null_expression' &&
    operand?.type !== 'subscript_expression'
  )
    return true;
  const value =
    operand.parent?.type === 'variable_declarator' ? unwrapTransparentReceiver(operand) : undefined;
  const callee = value ? value.childForFieldName('constructor') : operand;
  const qualified = callee && constructorPath(callee);
  if (!qualified)
    return (
      deferConstructorKey(callee, grouped, nodes) ||
      (tag === '@reference.name' &&
        operand.parent?.type === 'new_expression' &&
        !tsJsCallArguments(operand.parent).length &&
        !!constructedOperand(operand))
    );
  const { target, path } = qualified;
  if (
    tag === '@reference.name' &&
    (target.type === 'member_expression' || target.type === 'subscript_expression')
  ) {
    const member = constructorMember(target);
    if (!member) return false;
    grouped['@reference.qualified-name'] = syntheticCapture(
      '@reference.qualified-name',
      target,
      path,
    );
    nodes['@reference.qualified-name'] = target;
    grouped[tag] = syntheticCapture(tag, member.property, member.name);
    nodes[tag] = member.property;
  } else {
    grouped[tag] = syntheticCapture(tag, target, path);
    nodes[tag] = target;
  }
  return true;
}

// Only the terminal member of an inline import denotes a type. Route it
// through ordinary type capture so signature and alias owners are preserved.
function captureImportType(
  member: SyntaxNode,
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
) {
  // A written typeof queries a value, not its instance type.
  if (member.parent?.type === 'type_query') return false;
  const target = importTypePath(member);
  const qualifier = member.childForFieldName('qualifier');
  const terminal = qualifier?.childForFieldName('name') ?? qualifier;
  if (!target || !terminal || !validImportTypeArguments(target.call)) return false;
  grouped['@reference.name'] = tsJsScopeCapture('@reference.name', terminal);
  nodes['@reference.name'] = terminal;
  grouped['@reference.qualified-name'] = syntheticCapture(
    '@reference.qualified-name',
    member,
    target.path,
  );
  grouped['@reference.lookup-purpose'] = syntheticCapture(
    '@reference.lookup-purpose',
    member,
    'type',
  );
  return true;
}

function captureGroupedCall(
  callee: SyntaxNode,
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  groupedChoices?: Map<Capture, SyntaxNode>,
): boolean {
  const value = selectedOperand(unwrapTransparentReceiver(callee));
  const name = value.type === 'instantiation_expression' ? codeChildren(value)[0] : value;
  // Member calls have their own match. A grouped call result is not another call of its producer.
  if (name?.type !== 'identifier') {
    if (!groupedChoices || !choiceOperator(value)) return false;
    // Capture the arguments now. The lexical pass decides whether this call
    // has a unique name, or should be dropped with the other opaque callees.
    groupedChoices.set(grouped['@reference.name'], value);
    return true;
  }
  grouped['@reference.name'] = nodeToCapture('@reference.name', name);
  nodes['@reference.name'] = name;
  return true;
}

/**
 * Classify the access by the operation using its value. Grouping and a non-null
 * assertion preserve a member reference: `(s.run)()` and `this.onChange!(v)` call it.
 */
export function classifyMemberAccess(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  groupedChoices?: Map<Capture, SyntaxNode>,
  superCallBoundaries: readonly string[] = FUNCTION_NODE_TYPES,
): boolean {
  const imported = nodes['@reference.type_reference'];
  if (imported?.type === 'import_type') return captureImportType(imported, grouped, nodes);
  // super() invokes the inherited constructor. Keep the keyword's original
  // range and reuse the extends-only dispatch used for super.method().
  const receiver = nodes['@reference.receiver'];
  if (
    grouped['@reference.call.member'] &&
    receiver?.type === 'super' &&
    !grouped['@reference.name']
  ) {
    const method = findSelfOrAncestorOfTypes(receiver, superCallBoundaries);
    if (!method || method.parent?.type !== 'class_body' || !explicitConstructor(method))
      return false;
    grouped['@reference.name'] = syntheticCapture('@reference.name', receiver, 'constructor');
    return true;
  }
  const callee = nodes['@reference.name'];
  if (grouped['@reference.call.free'] && callee?.type === 'parenthesized_expression') {
    if (!captureGroupedCall(callee, grouped, nodes, groupedChoices)) return false;
  }
  if (
    (grouped['@reference.call.constructor'] || grouped['@type-binding.constructor']) &&
    !captureGroupedConstructor(grouped, nodes)
  )
    return false;
  const member = nodes['@reference.read.member'];
  // Tree-sitter aliases inner qualifiers of a type like api.lib.Models.User to
  // member expressions. A read of api.lib would claim the type's start offset.
  if (!member) return true;
  if (
    assertionTypeTail(receiver) ||
    (member.grammarType === 'nested_identifier' && member.closest('nested_type_identifier'))
  )
    return false;
  return classifyMemberOperation(member, grouped, nodes);
}

/** The colliding export has no callable declaration in the graph (#2723).
 * Its write cannot target the unrelated lexical callable of the same name. */
function shadowedExportWrite(assignment: SyntaxNode): boolean {
  if (assignment.type !== 'assignment_expression') return false;
  const value = assignment.childForFieldName('right');
  return (
    !!value &&
    callableKinds.has(value.type) &&
    isShadowedCjsExportAssignment(value, assignment.tree.rootNode)
  );
}

function classifyMemberOperation(
  member: SyntaxNode,
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
): boolean {
  let operand = member;
  let parent = operand.parent;
  let asserted = false;
  while (parent) {
    const kind = parent.type;
    if (kind !== 'parenthesized_expression' && kind !== 'non_null_expression') {
      if (!preservesMemberCall(parent, member, operand)) break;
      asserted = true;
    }
    operand = parent;
    parent = parent.parent;
  }
  // The TS grammar places await inside the callee of an explicit generic call.
  if (parent?.type === 'await_expression') {
    operand = parent;
    parent = parent.parent;
    if (parent?.type !== 'call_expression') return true;
  }
  if (!parent || (asserted && parent.type !== 'call_expression')) return true;
  const target = MEMBER_TARGETS.get(parent.type);
  if (!target || parent.childForFieldName(target[0])?.id !== operand.id) return true;
  const tag = target[1];
  if (tag === null || shadowedExportWrite(parent)) return false;
  delete grouped['@reference.read.member'];
  delete nodes['@reference.read.member'];
  grouped[tag] = nodeToCapture(tag, parent);
  nodes[tag] = parent;
  return true;
}

/**
 * Is this `(this)` node the `this` of a STATIC method?
 *
 * `this` in a static method is the class object, so `this.x = new Y()` there
 * assigns a STATIC property and must never type the instance field of the same
 * name (#2807). Every other context that rebinds `this` is excluded
 * structurally, by the query's `class_body → method_definition →
 * statement_block → expression_statement` nesting; `static` is the one
 * constraint tree-sitter cannot carry, because it is an ANONYMOUS token with no
 * field name and patterns cannot negate one.
 *
 * The caller only reaches here for a capture the query already pinned inside a
 * class method, so the `method_definition` lookup is a short walk. Detection is
 * the shared `hasKeyword`, which is what the TypeScript METHOD EXTRACTOR already
 * uses to decide the same question — matching on child TEXT, and skipping the
 * `name` field so a method literally called `static()` is not misread.
 *
 * Text, not node type: `static` reaches the tree as an anonymous token in some
 * grammar versions and as a keyword node in others, so a
 * `child.type === 'static'` test silently stops
 * firing on a grammar bump and every static `this.x = new Y()` starts typing the
 * instance field of that name. `hasKeyword` scans the whole `method_definition`
 * rather than stopping at the name, which is safe here because a
 * `method_definition`'s own children are its modifiers, name, parameters and
 * body — a mention of `static` inside the BODY is a descendant of the body node,
 * never a direct child.
 */
function isStaticMethodThis(thisNode: SyntaxNode): boolean {
  const method = findSelfOrAncestorOfType(thisNode, 'method_definition');
  if (method === null) return false;
  return hasKeyword(method, 'static');
}

/**
 * A type-binding anchor that assigns an existing variable instead of declaring
 * one: `repo = new Value()`, `repo = make()`, `repo = other`, or a for-of/in
 * loop with no `const`/`let`/`var`. The variable keeps its declared type
 * (#4483).
 */
function isTsVariableWrite(anchor: SyntaxNode): boolean {
  if (anchor.type === 'assignment_expression')
    return anchor.childForFieldName('left')?.type === 'identifier';
  return (
    anchor.type === 'for_in_statement' &&
    anchor.childForFieldName('kind') === null &&
    anchor.childForFieldName('left')?.type === 'identifier'
  );
}

/**
 * Mark every type fact of a `var` that redeclares a parameter of its own
 * function (`function f(x: Base) { var x = new Sub(); }`, `for (var x of xs)`)
 * a write: `var` is function-scoped, so it names the parameter's variable,
 * which keeps its declared type (#4483). `sites` are the declared names'
 * ranges, decided against the parameter claims (`synthesizeTsLocalImports`).
 */
function markParameterRedeclarations(out: CaptureMatch[], sites: ReadonlySet<string>): void {
  if (sites.size === 0) return;
  for (let i = 0; i < out.length; i++) {
    const match = out[i];
    const name = match['@type-binding.name'];
    if (name === undefined || match['@type-binding.write'] !== undefined) continue;
    if (!sites.has(sourceRangeKey(name.range))) continue;
    out[i] = {
      ...match,
      '@type-binding.write': { ...name, name: '@type-binding.write', text: '' },
    };
  }
}

/**
 * Drop assignment facts for names in annotated parameter patterns (#4483).
 * In `function f({ value }: { value: Base }) { value = new Sub(); }` the
 * parameter still declares Base. For-of bindings likewise retain their
 * own element type across writes. Keep the pattern's own facts, even when
 * resolving a named property type needs a later pass.
 * `sites` are the written names' ranges (`synthesizeTsLocalImports`).
 */
function dropOpaqueParameterWrites(
  out: CaptureMatch[],
  sites: ReadonlySet<string>,
  vars?: ReadonlySet<string>,
): void {
  if (!vars) return dropRebindingFacts(out, sites);
  dropRebindingFacts(out, vars, sites);
}

/** Filter only standalone type facts. A co-located declaration, call or
 * initializer still contributes independent evidence to the graph. */
export function dropRebindingFacts(
  out: CaptureMatch[],
  sites: ReadonlySet<string>,
  additional?: ReadonlySet<string>,
): void {
  if (!sites.size && !additional?.size) return;
  let kept = 0;
  for (const match of out) {
    const name = match['@type-binding.name'];
    const typeFactOnly =
      name !== undefined &&
      Object.keys(match).every(
        (tag) => tag.startsWith('@type-binding.') || tag.startsWith('@type.'),
      );
    if (typeFactOnly) {
      const key = sourceRangeKey(name.range);
      if (sites.has(key) || additional?.has(key)) continue;
    }
    out[kept++] = match;
  }
  out.length = kept;
}

/** The class-field declaration node a field `@type-binding.*` match anchors on
 *  in TypeScript/TSX. JavaScript spells the same construct `field_definition`
 *  and passes its own set in — the predicate below is shared because both
 *  grammars carry `static` identically, but each language must NAME its own
 *  node type. Listing both here made `field_definition` a dead literal in the
 *  typescript grammar, which `grammar-literal-validation` fails on: the gate
 *  checks every literal against the grammar of the FILE it appears in, and a
 *  node type that is dead there is exactly how a guard silently stops firing. */
export const TS_CLASS_FIELD_DEFINITION_TYPES: ReadonlySet<string> = new Set([
  'public_field_definition',
]);

/**
 * Keep class-scope type bindings for instances. Class-value chains start from
 * the static Property on the declaring owner, even for same-named fields.
 * Each grammar supplies its own field node types. A key named `static` is
 * an identifier, only the modifier token selects the class side.
 */
export function isStaticClassFieldBinding(
  anchorNode: SyntaxNode | undefined,
  fieldDefinitionTypes: ReadonlySet<string>,
): boolean {
  if (anchorNode === undefined) return false;
  if (!fieldDefinitionTypes.has(anchorNode.type)) return false;
  return isStaticField(anchorNode);
}

function propertyOwnerName(node: SyntaxNode): string | undefined {
  const value = propertyValueNode(node);
  return value?.type === 'identifier' ? canonicalTypeScriptName(value.text) : undefined;
}

// Mark both identifier arms for the lexical pass, which already tracks
// escapes and writes. A choice itself does not allocate a new receiver.
function captureObjectChoice(
  grouped: Record<string, Capture>,
  kind: string,
  value: SyntaxNode | undefined,
) {
  // Collect receiver uses now. A call can only be marked fresh once the
  // lexical pass has ruled out a locally defined Object.assign.
  if (kind !== 'const' || !value) return;
  if (
    freshAssignArguments(value) ||
    (value.type === 'ternary_expression' &&
      propertyValueNode(value.childForFieldName('consequence') ?? undefined)?.type ===
        'identifier' &&
      propertyValueNode(value.childForFieldName('alternative') ?? undefined)?.type === 'identifier')
  )
    grouped['@declaration.object-choice'] = syntheticCapture(
      '@declaration.object-choice',
      value,
      '',
    );
}

function captureFreshObject(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  facts: ReceiverFacts,
): void {
  const name = nodes['@declaration.name'];
  const declaration = name?.parent;
  if (declaration?.type !== 'variable_declarator') return;
  const kind = declaration.parent?.firstChild?.type;
  if (kind === 'var')
    grouped['@declaration.var-owner'] = syntheticCapture(
      '@declaration.var-owner',
      nodes['@declaration.name'],
      '',
    );
  if (kind === 'const' || kind === 'let' || kind === 'var') {
    // A constructor can explicitly return an existing object. Only literal allocations
    // establish a new receiver on each evaluation, including under TS wrappers.
    const initializer = declaration.childForFieldName('value');
    const value = propertyValueNode(initializer ?? undefined);
    captureObjectChoice(grouped, kind, value);
    // Grouping preserves an identifier alias. Assertions and other
    // expressions have their own binding precedence.
    if (
      kind === 'const' &&
      initializer?.type === 'parenthesized_expression' &&
      value?.type === 'identifier' &&
      outerParenthesizedExpression(value).id === initializer.id
    ) {
      Object.assign(grouped, typeBindingMatch(declaration, name, value, '@type-binding.alias'));
      return captureValueAlias(declaration, grouped, facts, value);
    }
    if (
      value &&
      (value.type === 'object' ||
        value.type === 'array' ||
        (kind === 'const' && immediateObjectResult(value)))
    ) {
      // The graph records a const object under Const. Position joins are
      // label-scoped, so a Variable def can otherwise fall back to a
      // same-named object in an outer scope.
      const variable = grouped['@declaration.variable'];
      if (kind === 'const' && value.type === 'object' && variable) {
        grouped['@declaration.const'] = { ...variable, name: '@declaration.const' };
        delete grouped['@declaration.variable'];
      }
      grouped['@declaration.fresh-object'] = syntheticCapture(
        '@declaration.fresh-object',
        value,
        kind,
      );
    }
  }
}

function captureValueIdentifier(
  grouped: Record<string, Capture>,
  value: SyntaxNode,
  range = value,
) {
  const name = canonicalTypeScriptName(value.text);
  grouped['@reference.value-ref'] = syntheticCapture('@reference.value-ref', range, name);
  grouped['@reference.name'] = syntheticCapture('@reference.name', value, name);
  return name;
}

function captureAssignmentValue(
  grouped: Record<string, Capture>,
  assignment: SyntaxNode,
  right: SyntaxNode | null | undefined,
): string | null | undefined {
  const identifier = propertyValueNode(right ?? undefined);
  if (right && identifier?.type === 'identifier')
    return captureValueIdentifier(grouped, identifier, right);
  if (!grouped['@reference.property-key']) {
    delete grouped['@reference.value-ref'];
    return;
  }
  // Keep the RHS range for evaluation order. An opaque expression has no
  // referenced function name. The written property key is already separate.
  if (right) grouped['@reference.value-ref'] = syntheticCapture('@reference.value-ref', right, '');
  grouped['@reference.property-owner-clobber'] = syntheticCapture(
    '@reference.property-owner-clobber',
    assignment,
    'true',
  );
}

export function previousPropertyStatement(
  statement: SyntaxNode,
  previousStatements: Map<number, SyntaxNode | null>,
): SyntaxNode | null | undefined {
  // Tree-sitter walks sibling prefixes for previousNamedSibling. Index a
  // statement list once, skipping comments without revisiting that prefix.
  if (!previousStatements.has(statement.id)) {
    let prior: SyntaxNode | null = null;
    for (const sibling of statement.parent?.namedChildren ?? []) {
      if (sibling.isExtra) continue;
      previousStatements.set(sibling.id, prior);
      prior = sibling;
    }
  }
  return previousStatements.get(statement.id);
}

// These RHS literals cannot invoke another reader between adjacent writes.
const LITERAL_PROPERTY_VALUES = new Set(['number', 'string', 'true', 'false', 'null']);

function previousMemberAssignment(
  statement: SyntaxNode,
  previousStatements: Map<number, SyntaxNode | null>,
) {
  const prior = previousPropertyStatement(statement, previousStatements);
  if (prior?.type !== 'expression_statement') return;
  const write = propertyValueNode(prior.firstNamedChild ?? undefined);
  // A call may install a property. The read checks the operation and source.
  if (write?.type === 'call_expression') return write;
  if (write?.type !== 'assignment_expression') return;
  const left = propertyValueNode(write.childForFieldName('left') ?? undefined);
  if (left?.type === 'member_expression' || left?.type === 'subscript_expression') return write;
}

/** A direct invocation, return operand or first declarator's initializer
 * begins immediately after its preceding statement. In a chain only the
 * receiver is evaluated first, never an argument or computed property. */
function precedingMemberWrite(
  call: SyntaxNode,
  previousStatements: Map<number, SyntaxNode | null>,
): SyntaxNode | null | undefined {
  let first = call;
  let parent = first.parent;
  while (
    parent?.type === 'member_expression' &&
    parent.childForFieldName('object')?.id === first.id
  ) {
    const invoke = parent.parent;
    if (
      invoke?.type !== 'call_expression' ||
      invoke.childForFieldName('function')?.id !== parent.id
    )
      return;
    first = invoke;
    parent = first.parent;
  }
  const statement = leadingStatement(first, parent);
  if (!statement) return;
  if (statement.parent?.type !== 'statement_block' && statement.parent?.type !== 'program') return;
  const write = previousMemberAssignment(statement, previousStatements);
  if (write?.type === 'call_expression') return precedingAssignedValue(write, call);
  return write?.childForFieldName('right');
}

/** The dispatch pass matches this range only within the same receiver and key.
 * A shadowed Object.assign contributes no registration at the range. */
function precedingAssignedValue(write: SyntaxNode, call: SyntaxNode) {
  const assignment = namedObjectAssignment(write.childForFieldName('arguments'));
  if (!assignment) return;
  const source = propertyValueNode(assignment.args.at(-1));
  const member = call.childForFieldName('function');
  const key =
    member?.childForFieldName('property')?.text ??
    methodPropertyName(member?.childForFieldName('index') ?? null);
  if (!key || source?.type !== 'object') return;
  const field = literalBindings(source)?.get(key);
  return field?.type === 'shorthand_property_identifier'
    ? field
    : field?.childForFieldName('value');
}

// The grouped target can wrap a member at any depth. A grouped variable
// assignment remains the responsibility of the lexical pass.
function groupedPropertyOwner(nodes: Record<string, SyntaxNode>, grouped: Record<string, Capture>) {
  const target = nodes['@reference.property-owner'];
  if (target?.type !== 'parenthesized_expression' || nodes['@reference.property-key'])
    return target;
  const member = propertyValueNode(target);
  const owner = member?.childForFieldName('object');
  const key = member?.childForFieldName('property') ?? member?.childForFieldName('index');
  if (!owner || !key) {
    delete grouped['@reference.property-owner'];
    delete nodes['@reference.property-owner'];
    return;
  }
  nodes['@reference.property-owner'] = owner;
  nodes['@reference.property-key'] = key;
  grouped['@reference.property-key'] = nodeToCapture('@reference.property-key', key);
  return owner;
}

function propertyWriteExpression(owner: SyntaxNode) {
  const member = owner.parent;
  return member && outerParenthesizedExpression(member).parent;
}

export function capturePropertyOwner(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  previousStatements: Map<number, SyntaxNode | null>,
  definiteBodies: Map<number, boolean>,
  propertyLoops: Map<number, PropertyLoopContext | null>,
  out: CaptureMatch[],
): void {
  const wrapped = nodes['@reference.value-ref'];
  const assignment = groupedPropertyOwner(nodes, grouped);
  if (!assignment && wrapped?.type === 'parenthesized_expression') {
    const identifier = propertyValueNode(wrapped);
    if (identifier?.type !== 'identifier') {
      delete grouped['@reference.value-ref'];
      delete grouped['@reference.property-key'];
      return;
    }
    captureValueIdentifier(grouped, identifier);
  }
  const key = nodes['@reference.property-key'];
  if (key && key.type !== 'property_identifier' && key.type !== 'shorthand_property_identifier') {
    const name = methodPropertyName(key);
    if (!name && !(assignment && isLexicalPropertyKey(key))) {
      // The key is unknown, but evaluating the RHS still reads its binding.
      delete grouped['@reference.property-key'];
      delete grouped['@reference.property-owner'];
      if (assignment)
        captureAssignmentValue(
          grouped,
          assignment,
          propertyWriteExpression(assignment)?.childForFieldName('right'),
        );
      return;
    }
    // A blank key reserves the write for the lexical pass. Never register
    // the identifier's spelling as the property that it might select.
    grouped['@reference.property-key'] = syntheticCapture(
      '@reference.property-key',
      key,
      name ?? '',
    );
    // Computed pairs do not imply a global registration by spelling. A private
    // literal can supply the receiver later, at its declaration.
    if (!nodes['@reference.property-owner'])
      grouped['@reference.property-owner'] = syntheticCapture('@reference.property-owner', key, '');
  }
  capturePropertyReference(grouped, nodes, previousStatements, definiteBodies);
  synthesizePropertyAssignmentLoop(grouped, nodes, propertyLoops, out);
}

function precedingConstDeclarator(
  node: SyntaxNode,
  previousStatements: Map<number, SyntaxNode | null>,
) {
  if (node.type === 'variable_declarator') {
    const declaration = node.parent;
    if (!declaration) return;
    if (declaration.namedChildCount > 1) {
      const sibling = previousPropertyStatement(node, previousStatements);
      if (sibling) return sibling;
    }
    node = declaration;
  }
  const prior = previousPropertyStatement(node, previousStatements);
  if (prior?.type === 'lexical_declaration' && prior.firstChild?.type === 'const')
    return prior.lastNamedChild;
}

function followsPropertyWrite(
  statement: SyntaxNode,
  previousStatements: Map<number, SyntaxNode | null>,
  owner: string,
  key: string,
) {
  const left = propertyValueNode(
    previousMemberAssignment(statement, previousStatements)?.childForFieldName('left') ?? undefined,
  );
  const priorOwner = left?.childForFieldName('object');
  if (priorOwner)
    return (
      propertyOwnerName(priorOwner) === owner &&
      (left.childForFieldName('property')?.text ??
        methodPropertyName(left.childForFieldName('index'))) === key
    );
  // No reader can observe the new object between its const initializer
  // and adjacent copies of that same binding. Stop at any other operation,
  // including a later declarator that could already invoke a reader.
  let expected: string | undefined;
  let matches = false;
  for (
    let current = precedingConstDeclarator(statement, previousStatements);
    current;
    current = precedingConstDeclarator(current, previousStatements)
  ) {
    const id = current.childForFieldName('name');
    const name = id && propertyOwnerName(id);
    if (!name) return false;
    matches ||= owner === name;
    const value = propertyValueNode(current.childForFieldName('value') ?? undefined);
    if (value?.type === 'object') return matches && (!expected || expected === name);
    const source = value && propertyOwnerName(value);
    if (!source || (expected && expected !== name && expected !== source)) return false;
    expected = source;
  }
  return false;
}

function definitePropertyStatement(expression: SyntaxNode, bodies: Map<number, boolean>) {
  const outer = outerParenthesizedExpression(expression);
  const statement = outer.parent;
  if (statement?.type !== 'expression_statement') {
    // Eager operands inside an initializer take effect before the next
    // statement. Other operands can still observe the previous value.
    if (expression.type !== 'assignment_expression') return;
    const owner = embeddedMemberWrite(expression)?.parent?.parent;
    if (owner && isDefinitePropertyBody(owner, bodies)) return 'standalone';
    return;
  }
  if (isDefinitePropertyBody(statement.parent, bodies)) return statement;
  if (expression.type !== 'assignment_expression') return;
  const path = expressionBranch(outer);
  if (!path) return;
  // A primitive test cannot observe the receiver before the store. Only
  // the chosen arm can replace the preceding registration unconditionally.
  const test = propertyValueNode(path.statement.childForFieldName('condition') ?? undefined);
  if (!test || !LITERAL_PROPERTY_VALUES.has(test.type)) return;
  const value = literalCondition(test);
  if (value === undefined || Boolean(value) === path.alternate) return;
  if (!isDefinitePropertyBody(path.statement.parent, bodies)) return;
  // Only the first statement in the arm can be consecutive with an
  // assignment outside the conditional.
  return path.branch.type === 'statement_block' && path.branch.firstNamedChild?.id !== statement.id
    ? statement
    : path.statement;
}

function capturePropertyReference(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  previousStatements: Map<number, SyntaxNode | null>,
  definiteBodies: Map<number, boolean>,
): void {
  const assignment = nodes['@reference.property-owner'];
  const key = nodes['@reference.property-key'];
  if (!assignment && key && directlyConsumedPropertyAlias(key))
    delete grouped['@reference.property-key'];
  const receiver = nodes['@reference.call.member'] && nodes['@reference.receiver'];
  if (!assignment && receiver?.type === 'identifier') {
    const value = precedingMemberWrite(nodes['@reference.call.member'], previousStatements);
    if (value)
      grouped['@reference.preceding-member-write'] = syntheticCapture(
        '@reference.preceding-member-write',
        value,
        '',
      );
    return;
  }
  const owner = assignment ?? receiver;
  if (!owner) return;
  const name = propertyOwnerName(owner);
  grouped['@reference.property-owner'] = syntheticCapture(
    '@reference.property-owner',
    owner,
    name ?? '',
  );
  if (!assignment) return;
  const expression = propertyWriteExpression(assignment);
  const right = expression?.childForFieldName('right');
  const valueName = captureAssignmentValue(grouped, assignment, right);
  const statement = expression && definitePropertyStatement(expression, definiteBodies);
  if (!statement) return;
  const consecutive =
    statement !== 'standalone' &&
    name &&
    (valueName || LITERAL_PROPERTY_VALUES.has(right?.type ?? '')) &&
    followsPropertyWrite(
      statement,
      previousStatements,
      name,
      grouped['@reference.property-key'].text,
    );
  grouped['@reference.property-owner-straight'] = syntheticCapture(
    '@reference.property-owner-straight',
    assignment,
    consecutive ? 'consecutive' : 'standalone',
  );
}

/** Walks the parent chain from `node` (inclusive), returning the first node
 *  whose type matches, or null. Faster than `findNodeAtRange` when the caller
 *  already holds the anchor node — avoids re-scanning the tree from the root. */
export function findSelfOrAncestorOfType(
  node: SyntaxNode | undefined,
  type: string,
): SyntaxNode | null {
  if (node === undefined) return null;
  let current: SyntaxNode | null = node;
  while (current !== null) {
    if (current.type === type) return current;
    current = current.parent;
  }
  return null;
}

/** Named children that are not comments: a comment inside a cast is a named child too. */
function codeChildren(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter(
    (c): c is SyntaxNode => c !== null && !c.type.includes('comment'),
  );
}

/** The expression a cast, assertion or `satisfies` is applied to, or `undefined`. */
function castOperand(node: SyntaxNode): SyntaxNode | undefined {
  if (node.type === 'as_expression' || node.type === 'satisfies_expression') {
    return codeChildren(node)[0];
  }
  if (node.type === 'type_assertion') return codeChildren(node).at(-1);
  return undefined;
}

/** A destructuring pattern has no object binding to receive these fields.
 * Its parameter pass already projects each property onto its local name. */
function isParameterPatternField(field: SyntaxNode | undefined) {
  if (field?.type !== 'property_signature') return false;
  let parent = field.parent?.parent;
  while (parent?.type === 'parenthesized_type' || parent?.type === 'union_type')
    parent = parent.parent;
  const parameter = parent?.type === 'type_annotation' && parent.parent;
  if (
    !parameter ||
    (parameter.type !== 'required_parameter' && parameter.type !== 'optional_parameter')
  )
    return false;
  const pattern = parameter.childForFieldName('pattern');
  return pattern?.type === 'object_pattern' || pattern?.type === 'array_pattern';
}

/** Preserve the public type separately from the scope owning the function body. */
function recordAssignedCallable(
  fn: SyntaxNode,
  anchor: Capture,
  facts: ReceiverFacts,
  returned: ReturnedCallables,
) {
  const owner = callableKinds.has(fn.type) ? initializerParent(fn) : undefined;
  const assigned =
    owner?.type === 'variable_declarator' ? assignedCallableType(owner, fn) : undefined;
  if (assigned) recordCallableType(assigned, anchor, facts);
  const signature = assigned?.type === 'function_type' ? assigned : fn;
  const type = callableReturnType(signature);
  if (type?.type !== 'function_type') return;
  returned.signatures ??= {};
  returned.signatures[sourceRangeKey(anchor.range)] = callableSignature(type);
}

function callableReturnType(signature: SyntaxNode) {
  const annotation = signature.childForFieldName('return_type');
  return unwrappedType(
    annotation?.type === 'type_annotation' ? annotation.lastNamedChild : annotation,
  );
}

function callableSignature(type: SyntaxNode, depth = 1): CallableAnnotation {
  if (type.type === 'predefined_type') return type.text === 'any' ? 'untyped' : 'noncallable';
  if (type.type !== 'function_type') return 'indirect';
  const result = callableReturnType(type);
  return {
    range: nodeToCapture('@scope.function', type).range,
    arity: computeTsArityMetadata(type, true),
    returned: result && depth < MAX_CHAIN_DEPTH ? callableSignature(result, depth + 1) : undefined,
  };
}

function recordCallableType(
  type: SyntaxNode | null | undefined,
  anchor: Capture,
  facts: ReceiverFacts,
) {
  if (!type) return;
  const key = sourceRangeKey(anchor.range);
  facts.annotatedCallables ??= {};
  facts.annotatedCallables[key] = callableSignature(type);
}

function valueAliasName(target: SyntaxNode) {
  return target.type === 'identifier'
    ? canonicalTypeScriptName(target.text)
    : qualifiedHeritageName(target);
}

function recordValueAlias(target: SyntaxNode, anchor: Capture, facts: ReceiverFacts) {
  const name = valueAliasName(target);
  if (!name) return;
  facts.valueAliases ??= {};
  facts.valueAliases[sourceRangeKey(anchor.range)] = name;
  return name;
}

function captureClassQuery(annotation: SyntaxNode, grouped: Record<string, Capture>) {
  // Constructor resolution follows the immutable initializer above. An
  // instance inferred through this alias sees the declared type instead.
  const operand = codeChildren(annotation)[0];
  const query = operand && constructorPath(operand);
  if (!query) return;
  const args = operand.childForFieldName('type_arguments');
  grouped['@type-binding.type'] = syntheticCapture(
    '@type-binding.type',
    annotation,
    'typeof ' + query.path + (args?.text ?? ''),
  );
  grouped['@type.constructor-value'] = syntheticCapture(
    '@type.constructor-value',
    query.target,
    query.path,
  );
}

/** Record candidate value aliases before the chain walk loses the distinction
 * from inferred bindings. Local write analysis discards reassigned variables. */
function captureValueAlias(
  declared: SyntaxNode,
  grouped: Record<string, Capture>,
  facts: ReceiverFacts,
  value = declared.childForFieldName('value'),
) {
  const anchor = grouped['@type-binding.alias'] ?? grouped['@type-binding.member-alias'];
  if (!anchor || declared.type !== 'variable_declarator') return;
  const kind = declared.parent?.firstChild?.type;
  if (kind !== 'const' && kind !== 'let') return;
  const target = value?.type === 'instantiation_expression' ? codeChildren(value)[0] : value;
  const alias = target && recordValueAlias(target, anchor, facts);
  const annotation = declared.childForFieldName('type');
  if (!annotation) return;
  const type = unwrappedType(annotation.lastNamedChild);
  const source = type?.type === 'type_query' && codeChildren(type)[0];
  if (
    source &&
    kind === 'const' &&
    (target?.type === 'identifier' || target?.type === 'member_expression')
  )
    captureClassQuery(type, grouped);
  if (!alias && target?.type !== 'call_expression') return;
  // `const copy: typeof fn = fn` preserves the source signature.
  if (alias && target === value && source && alias === valueAliasName(source)) return;
  recordCallableType(type, anchor, facts);
}

function awaitReceiverChain(
  operand: SyntaxNode,
  member: Capture | undefined,
  facts: ReceiverFacts,
) {
  const value = codeChildren(operand)[0];
  const call = value && unwrapTransparentReceiver(value);
  if (member && call?.type === 'identifier') {
    facts.awaitedValues ??= {};
    facts.awaitedValues[sourceRangeKey(member.range)] = canonicalTypeScriptName(call.text);
  }
  if (call?.type !== 'call_expression') return;
  const callee = call.childForFieldName('function');
  // A free call stores its return binding under the function name.
  if (callee?.type === 'identifier')
    return encodeReceiverChain(canonicalTypeScriptName(callee.text), [{ kind: 'await' }]);
  const target = callee && unwrapTransparentReceiver(callee);
  if (member && (target?.type === 'member_expression' || target?.type === 'subscript_expression')) {
    facts.awaitedReceiverCalls ??= {};
    facts.awaitedReceiverCalls[sourceRangeKey(member.range)] = sourceRangeKey(
      syntheticCapture('@reference.call.member', call, '').range,
    );
  }
}

function receiverChainForOperand(
  operand: SyntaxNode,
  member: Capture | undefined,
  facts: ReceiverFacts,
) {
  if (operand.type === 'await_expression') return awaitReceiverChain(operand, member, facts);
  // A quoted prototype is the same named property as .prototype. Preserve
  // that key before the array element classifier can decline the subscript.
  if (
    operand.type === 'subscript_expression' &&
    methodPropertyName(operand.childForFieldName('index')) === 'prototype'
  ) {
    const base = operand.childForFieldName('object');
    if (base?.type === 'identifier')
      return encodeReceiverChain(canonicalTypeScriptName(base.text), [
        { kind: 'field', name: 'prototype' },
      ]);
  }
}

/** A call below a saved subscript or a fresh allocation has no lexical
 * receiver chain. Preserve only the subscripts attached to that exact call. */
function captureIndexedCall(
  value: SyntaxNode,
  facts: ReceiverFacts,
  index: ReturnType<typeof createTsIndexOperandClassifier>,
  operands: IndexOperand[] = [],
) {
  if (!index || value.type !== 'subscript_expression') return;
  let node = value;
  while (node.type === 'subscript_expression') {
    const object = node.childForFieldName('object');
    if (!object || operands.length >= MAX_CHAIN_DEPTH) return;
    const operand = index(node);
    if (!operand) return;
    operands.push(operand);
    node = unwrapTransparentReceiver(object);
  }
  const callee = node.type === 'call_expression' && node.childForFieldName('function');
  if (!callee || unwrapTransparentReceiver(callee).type !== 'member_expression') return;
  const call = syntheticCapture('@call-result-assignment.call', node, '');
  facts.indexedResults ??= {};
  operands.reverse();
  facts.indexedResults[sourceRangeKey(call.range)] = operands;
  return { call, producer: node };
}

function captureAwaitedValue(
  grouped: Record<string, Capture>,
  alias: Capture | undefined,
  facts: ReceiverFacts,
) {
  if (alias && grouped['@type-binding.awaited']) {
    facts.awaitedValues ??= {};
    const value = grouped['@type.awaited-value'];
    facts.awaitedValues[sourceRangeKey(alias.range)] = value
      ? canonicalTypeScriptName(value.text)
      : null;
  }
}

/** A literal source limits Object.assign to its own enumerable keys.
 * An opaque spread or computed key can replace any method. */
function prototypeSourceKeys(args: readonly SyntaxNode[]) {
  const keys: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const source = propertyValueNode(args[i]);
    const fields = source?.type === 'object' && literalBindings(source);
    if (!fields) return;
    for (const key of fields.keys()) keys.push(key);
  }
  return keys;
}

function prototypeAssignmentKeys(member: SyntaxNode) {
  const target = outerParenthesizedExpression(member);
  const list = target.parent;
  const operation = prototypeMutation(list);
  if (!list || !operation) return true;
  const { receiver, method } = operation;
  const args = list.namedChildren.filter((c) => !c.isExtra);
  if (receiver === 'Object' && method === 'assign' && args[0]?.id !== target.id)
    return { receiver, keys: [] };
  if (args[0]?.id !== target.id) return true;
  if (receiver === 'Object' && (method === 'assign' || method === 'defineProperties')) {
    const keys = prototypeSourceKeys(args);
    return keys ? { receiver, keys } : true;
  }
  if (
    method === 'defineProperty' ||
    (receiver === 'Reflect' && (method === 'set' || method === 'deleteProperty'))
  ) {
    const key = methodPropertyName(args[1] ?? null);
    return key === undefined ? true : { receiver, keys: [key] };
  }
  if (
    /^(?:getOwnPropertyDescriptor|getPrototypeOf|isExtensible)$/.test(method) ||
    (receiver === 'Object' &&
      /^(?:create|freeze|getOwnPropertyDescriptors|getOwnPropertyNames|getOwnPropertySymbols|hasOwn|is|isFrozen|isSealed|keys|seal)$/.test(
        method,
      )) ||
    (receiver === 'Reflect' && method === 'ownKeys')
  )
    return { receiver, keys: [] };
  return true;
}

function capturePrototypeAccess(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  facts: ReceiverFacts,
) {
  if (grouped['@reference.name']?.text !== 'prototype') return;
  // Index writes before binding any consumer, even when the importing
  // file sorts before the file containing the assignment.
  facts.prototypeEscapes ??= {};
  const member = nodes['@reference.read.member'];
  if (member && exposesPrototype(member))
    facts.prototypeEscapes[sourceRangeKey(grouped['@reference.read.member'].range)] =
      prototypeAssignmentKeys(member);
}

function exposesPrototype(member: SyntaxNode) {
  const parent = outerParenthesizedExpression(member).parent;
  if (!parent) return false;
  if (
    parent.type === 'arguments' ||
    parent.type === 'variable_declarator' ||
    parent.type === 'assignment_expression'
  )
    return true;
  if (parent.type !== 'member_expression' && parent.type !== 'subscript_expression') return false;
  const group = outerParenthesizedExpression(parent);
  const operation = group.parent;
  if (operation?.type === 'unary_expression' && operation.firstChild?.type === 'delete')
    return true;
  return (
    parent.type === 'subscript_expression' &&
    operation?.childForFieldName('left')?.id === group.id &&
    methodPropertyName(parent.childForFieldName('index')) === undefined
  );
}

/** Keep the receiver's written range and use the operand for lookup. A grouped
 * bare name like `(s)` or `s!` has no chain steps to identify the binding. */
export function captureTsJsReceiver(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  facts: ReceiverFacts,
): void {
  const receiver = nodes['@reference.receiver'];
  const alias = grouped['@type-binding.alias'];
  const declared = nodes['@type-binding.alias'] ?? nodes['@type-binding.member-alias'];
  if (declared) captureValueAlias(declared, grouped, facts);
  else if (nodes['@declaration.variable'] || nodes['@declaration.const'])
    captureFreshObject(grouped, nodes, facts);
  const queried = nodes['@type.constructor-value'];
  const parameter = grouped['@type-binding.parameter'];
  if (queried && parameter) recordValueAlias(queried, parameter, facts);
  captureAwaitedValue(grouped, alias, facts);
  if (!receiver || !grouped['@reference.receiver']) return;
  capturePrototypeAccess(grouped, nodes, facts);
  const operand = unwrapTransparentReceiver(receiver);
  const constructed =
    operand.type === 'new_expression' ? groupedConstructionReceiver(operand) : undefined;
  const wrapped = receiver.id !== operand.id || constructed !== undefined;
  const member = grouped['@reference.call.member'];
  // Keep the exact producer range across wrappers and decoded escapes.
  // Explicit type arguments need it to specialize a directly chained call.
  if (
    member &&
    (operand.type === 'call_expression' || operand.type === 'new_expression') &&
    (wrapped ||
      grouped['@reference.receiver'].text.includes('\\') ||
      (operand.type === 'call_expression' && operand.childForFieldName('type_arguments')))
  ) {
    facts.wrappedReceiverCalls ??= {};
    facts.wrappedReceiverCalls[sourceRangeKey(member.range)] = sourceRangeKey(
      syntheticCapture('@reference.call.member', operand, '').range,
    );
  }
  const encoded = receiverChainForOperand(operand, member, facts);
  if (encoded)
    grouped['@reference.receiver-chain'] = syntheticCapture(
      '@reference.receiver-chain',
      receiver,
      encoded,
    );
  // Resolve the written namespace at the call position even with optional access or trivia.
  const path =
    operand.type === 'member_expression' && /[?(\s/\\]/.test(grouped['@reference.receiver'].text)
      ? tsJsCallableReference(operand)?.qualifiedName
      : undefined;
  const text =
    constructed ?? castReceiverText(operand) ?? path ?? (wrapped ? operand.text : undefined);
  if (text !== undefined)
    grouped['@reference.receiver'] = syntheticCapture('@reference.receiver', receiver, text);
}

/** Bound on stacked casts such as `x as unknown as Svc`; nothing real nests deeper. */
const MAX_CAST_DEPTH = 8;

/**
 * Receiver text in the `(Type) operand` shape for a TypeScript cast whose outermost
 * target is a plain type name: `x as Svc` and `<Svc>x`. The operand is the value
 * underneath every stacked cast, so `u as unknown as Svc` reads as `(Svc) u` and the
 * resolver can see what `u` is. `undefined` for anything else (`as const`, generic,
 * qualified or array targets, a non-cast, casts stacked past `MAX_CAST_DEPTH`).
 */
function castReceiverText(node: SyntaxNode): string | undefined {
  const typeNode = castTarget(node);
  if (typeNode?.type !== 'type_identifier') return undefined;
  let operand = castOperand(node);
  for (let i = 0; operand !== undefined && i < MAX_CAST_DEPTH; i++) {
    operand = unwrapTransparentReceiver(operand);
    const inner = castOperand(operand);
    if (inner === undefined) break;
    operand = inner;
  }
  // Past the bound the value underneath is unverified, so no assertion may decide it.
  if (operand === undefined || castOperand(unwrapTransparentReceiver(operand)) !== undefined) {
    return undefined;
  }
  return `(${typeNode.text}) ${castOperandText(operand)}`;
}

/**
 * Operand text for a rewritten cast receiver: no comments, and a static string key
 * written as a dotted member, so `this['owner']` reads as `this.owner` and meets the
 * same field evidence. Anything else keeps its source text.
 */
function castOperandText(node: SyntaxNode): string {
  if (node.type === 'subscript_expression') {
    const object = node.childForFieldName('object');
    const index = node.childForFieldName('index');
    const key = index?.type === 'string' ? index.text.slice(1, -1) : undefined;
    if (object && key !== undefined && /^[A-Za-z_$][\w$]*$/.test(key)) {
      return `${castOperandText(object)}.${key}`;
    }
  }
  const comments = node.descendantsOfType('comment');
  if (comments.length === 0) return node.text;
  let text = '';
  let at = node.startIndex;
  for (const comment of comments) {
    text += node.text.slice(at - node.startIndex, comment.startIndex - node.startIndex) + ' ';
    at = comment.endIndex;
  }
  return text + node.text.slice(at - node.startIndex);
}

/** Walks the parent chain from `node` (inclusive), returning the first node
 *  whose type is in the set, or null. Plural form of {@link findSelfOrAncestorOfType}. */
export function findSelfOrAncestorOfTypes(
  node: SyntaxNode | undefined,
  types: readonly string[],
): SyntaxNode | null {
  if (node === undefined) return null;
  let current: SyntaxNode | null = node;
  while (current !== null) {
    if (types.includes(current.type)) return current;
    current = current.parent;
  }
  return null;
}

/** Look up an inferred name only inside its own true branch. Inner mapped
 * keys and generic function parameters use ordinary lexical lookup. */
function inferredTypeScope(ref: SyntaxNode, scopes: ReadonlyMap<number, Capture>) {
  const name = canonicalTypeScriptName(ref.text);
  for (let node: SyntaxNode | null = ref; node; node = node.parent) {
    const params = node.childForFieldName('type_parameters');
    if (
      params?.namedChildren.some(
        (p) => canonicalTypeScriptName(p.childForFieldName('name')?.text ?? '') === name,
      )
    )
      return;
    if (node.type === 'object_type') {
      const clause = node.firstNamedChild?.firstNamedChild;
      if (
        clause?.type === 'mapped_type_clause' &&
        canonicalTypeScriptName(clause.childForFieldName('name')?.text ?? '') === name
      )
        return;
    }
    const lookup = scopes.get(node.id);
    if (lookup) return lookup;
  }
}

type TypeAliasScope = { owner: SyntaxNode; caller: Capture };

function bindTypeReferenceScope(
  grouped: Record<string, Capture>,
  ref: SyntaxNode,
  mappedAlias: TypeAliasScope | undefined,
  inferred: ReadonlyMap<string, ReadonlyMap<number, Capture>> | undefined,
) {
  const qualified = grouped['@reference.qualified-name'];
  if (qualified) {
    const tail = assertionTypeTail(ref.parent);
    if (tail) {
      const name = tsJsScopeCapture('@reference.name', tail);
      grouped[name.name] = name;
      const text = (qualifiedHeritageName(ref) ?? qualified.text) + '.' + name.text;
      const range = { ...qualified.range, endLine: name.range.endLine, endCol: name.range.endCol };
      grouped[qualified.name] = { name: qualified.name, text, range };
      grouped['@reference.type_reference'] = { name: '@reference.type_reference', text, range };
    }
  }
  // Both TS grammars expose bare bigint as a type identifier.
  if (!qualified && grouped['@reference.name']?.text === 'bigint' && ref.type === 'type_identifier')
    return false;
  if (
    mappedAlias &&
    ref.startIndex >= mappedAlias.owner.startIndex &&
    ref.endIndex <= mappedAlias.owner.endIndex &&
    !ref.closest('method_signature')
  ) {
    grouped['@reference.caller-scope'] = mappedAlias.caller;
  }
  const scopes = !qualified && inferred?.get(canonicalTypeScriptName(ref.text));
  if (scopes) {
    const lookup = inferredTypeScope(ref, scopes);
    if (lookup) grouped['@reference.lookup-scope'] = lookup;
  }
  return true;
}

/** A nullable parameter may still have one exact module query. Keep the
 * full annotation on the binding so each use must prove the receiver. */
function annotationProjection(nodes: Record<string, SyntaxNode>) {
  const captured = nodes['@type.projection'];
  if (captured || !nodes['@type-binding.parameter']) return captured;
  const type = nodes['@type-binding.type'];
  if (type?.type !== 'union_type' || type.hasError || type.endIndex - type.startIndex > 4096)
    return;
  let arm: SyntaxNode | null = type;
  while (arm?.type === 'union_type') {
    const last: SyntaxNode | null = arm.lastNamedChild;
    arm = last?.type === 'type_query' ? last : arm.firstNamedChild;
  }
  if (
    arm?.type === 'type_query' &&
    arm.lastNamedChild?.type === 'import_type' &&
    !arm.lastNamedChild.childForFieldName('qualifier') &&
    stripNullableUnion(type.text) === arm.text
  )
    return arm;
}

export function recordPropertyGuard(
  guards: ReceiverGuards,
  nodes: Record<string, SyntaxNode>,
  memberAccess: SyntaxNode | undefined,
  previous: PreviousStatement,
) {
  const alias = nodes['@type-binding.member-alias'];
  const access = alias ? nodes['@type-binding.type'] : memberAccess;
  if (!access) return;
  if (alias && access.type === 'member_expression')
    recordEarlierFieldClear(access, alias, previous, guards);
  const guard = alias
    ? guardedExpression(access, access, previous)
    : nodes['@reference.call.member'] && guardedAccess(access, previous, guards);
  if (guard) {
    guards.optionalAccess ??= {};
    guards.optionalAccess[positionOf(alias ?? nodes['@reference.name'])] = guard;
    // In y?.read().info(), the continuation still uses y. Keep the guard
    // at the shared chain start without implying that read() is non-null.
    const producer = access.parent;
    if (
      !alias &&
      producer?.type === 'call_expression' &&
      producer.parent?.type === 'member_expression'
    ) {
      const base = access.childForFieldName('object');
      if (base && unwrapTransparentReceiver(base).type === 'identifier')
        guards.optionalAccess[positionOf(access)] = guard;
    }
  }
}

function nullablePropertyType(value: SyntaxNode) {
  return (
    value.type === 'union_type' &&
    !value.hasError &&
    value.endIndex - value.startIndex <= 4096 &&
    (isNamedType(stripNullableUnion(value.text)) || !!namedUnion(value, false, 'skip')?.length)
  );
}

function fieldTypeCapture(property: SyntaxNode) {
  // Any and unknown do not bind a class receiver. Assignment still needs
  // the written type to distinguish a broad field from an untyped one.
  if (property.type === 'public_field_definition') {
    const type = unwrappedType(property.childForFieldName('type')?.lastNamedChild);
    if (type?.type === 'predefined_type' && (type.text === 'any' || type.text === 'unknown'))
      return type;
    return;
  }
  if (property.type !== 'property_signature') return;
  const value = property.childForFieldName('type')?.firstNamedChild;
  if (
    value &&
    (value.type === 'type_identifier' ||
      (value.type === 'generic_type' &&
        value.childForFieldName('name')?.type === 'type_identifier') ||
      nullablePropertyType(value))
  )
    return value;
}

export function emitTsScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
  sourceMeta?: { scriptLanguage?: string; thisMemberUsesFunctionLabel?: boolean },
  isElementIndex?: ElementIndexEvidence,
): readonly CaptureMatch[] {
  const grammarPath = sourceMeta?.scriptLanguage === 'tsx' ? `${filePath}.tsx` : filePath;
  // Reuse a pre-parsed Tree when the caller passes one via `cachedTree`; a
  // miss re-parses. (The cache is currently always empty — its only producer,
  // the sequential parser, was removed — so this re-parses in practice.) The
  // cachedTree parameter is typed `unknown` at the LanguageProvider contract
  // layer; cast here at the use site.
  //
  // Grammar selection: `.tsx` files are parsed with the TSX grammar,
  // `.ts` files with the TypeScript grammar. The two grammars have
  // separate node-type id spaces, so a Query compiled against one
  // cannot match a Tree produced by the other. We validate the cached
  // tree's grammar against the file extension and fall back to a
  // fresh parse if they disagree (e.g. a worker-mode parse landed
  // with the wrong grammar pinned).
  let tree = cachedTree as ReturnType<ReturnType<typeof getTsParser>['parse']> | undefined;
  if (tree !== undefined && !tsCachedTreeMatchesGrammar(tree, grammarPath)) {
    tree = undefined;
  }
  if (tree === undefined) {
    tree = parseSourceSafe(getTsParser(grammarPath), sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
    recordCacheMiss();
  } else {
    recordCacheHit();
  }
  tree = recoverJsTsSyntax(tree, sourceText);

  const out: CaptureMatch[] = [];
  const groupedChoices = new Map<Capture, SyntaxNode>();
  const propertyLoops = new Map<number, PropertyLoopContext | null>();
  const previousStatements = new Map<number, SyntaxNode | null>();
  const previousStatement = (node: SyntaxNode) =>
    previousPropertyStatement(node, previousStatements);
  const definiteBodies = new Map<number, boolean>();
  const rawMatches = getTsScopeQueryForTree(grammarPath, tree.rootNode).matches(tree.rootNode);
  // Export evidence, read once per file (see `ts-js-export-marker.ts`).
  const exportEvidence = collectTsExportEvidence(tree.rootNode, filePath, sourceText);
  const returnedDefault = sourceText.includes('default')
    ? defaultFactoryResult(tree.rootNode)
    : undefined;
  const returnedDefaultId = returnedDefault?.value.id;
  let defaultDeclaration: Record<string, Capture> | undefined;
  let typeBodies: Set<number> | undefined;
  let awaitedCalls: Map<string, Capture> | undefined;
  let lastResource: { id: number; valid: boolean } | undefined;
  let enumValues: EnumValues | undefined;
  let indexSignatures: IndexSignatures | undefined;
  let projections: TypeProjections | undefined;
  let mappedAlias: TypeAliasScope | undefined;
  let inferred: Map<string, Map<number, Capture>> | undefined;
  const indexedInvocations: IndexedInvocations = { calls: {}, members: {} };
  const returnedCallables: ReturnedCallables = {};
  const copiedMutator = mayCopyMutator(sourceText);
  const genericResults: GenericResults = {};
  const receiverFacts: ReceiverFacts = {};
  const receiverGuards: ReceiverGuards = {};
  const invocationGuard = createInvocationGuard(sourceText, previousStatement, receiverGuards);
  const indexOperand = createTsIndexOperandClassifier(sourceMeta?.scriptLanguage, receiverGuards);
  // The operand classified here is the stronger evidence: it is checked against the
  // container later. Where it says nothing, a provider that embeds this grammar may
  // still refuse the subscript.
  // The same subscript can feed both an inner call and a grouped outer
  // access. Keep the root of the current synchronous receiver walk.
  let receiverRoot: SyntaxNode | undefined;
  const indexEvidence: ElementIndexEvidence = (subscript) =>
    indexOperand?.(subscript, receiverRoot) ?? isElementIndex?.(subscript);

  for (const m of rawMatches) {
    // Group captures by their tag name. Tree-sitter strips the leading
    // `@`; we put it back so the central extractor's prefix lookups
    // (`@scope.`, `@declaration.`, …) work.
    const grouped: Record<string, Capture> = {};
    const groupedNodes: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      grouped[tag] = tsJsScopeCapture(tag, c.node);
      groupedNodes[tag] = c.node;
    }
    const memberAccess = groupedNodes['@reference.read.member'];
    if (
      Object.keys(grouped).length === 0 ||
      // A projected decorator expression has no actual outer call.
      (grouped['@reference.name']?.text === '' &&
        groupedNodes['@reference.call.free']?.parent?.type === 'decorator') ||
      closureFieldInitializer(groupedNodes['@declaration.property']) ||
      isParameterPatternField(groupedNodes['@type-binding.annotation']) ||
      !classifyMemberAccess(grouped, groupedNodes, groupedChoices)
    )
      continue;
    const resource = groupedNodes['@declaration.variable'];
    if (resource?.type === 'using_declaration') {
      if (lastResource?.id !== resource.id)
        lastResource = { id: resource.id, valid: validResourceDeclaration(resource) };
      if (!lastResource.valid) continue;
    }
    indexSignatures = recordIndexSignature(groupedNodes, indexSignatures);
    const literal = groupedNodes['@scope.object'];
    if (literal?.type === 'object_type') projections = recordObjectConstraint(literal, projections);
    const alias = groupedNodes['@declaration.type_alias'];
    const shape = groupedNodes['@declaration.interface'] ?? groupedNodes['@declaration.class'];
    const projected = annotationProjection(groupedNodes);
    const type = projected ?? groupedNodes['@type-binding.type'];
    const annotation =
      groupedNodes['@type-binding.parameter'] ?? groupedNodes['@type-binding.annotation'];
    if (alias) {
      projections = recordProjection(alias, alias.childForFieldName('value'), projections);
    } else if (shape) {
      projections = recordProjection(shape, shape.childForFieldName('body'), projections);
    } else if (
      annotation &&
      type &&
      (type.type === 'lookup_type' ||
        projected?.type === 'type_query' ||
        type.type === 'import_type' ||
        type.type === 'member_expression' ||
        type.type === 'intersection_type' ||
        (type.type === 'generic_type' && type.childForFieldName('name')?.text === 'Pick'))
    ) {
      // Recovery can end a variable declaration after Item in import('m').Item[].
      // The inserted semicolon belongs to the declaration, outside the annotation.
      if (
        type.type === 'member_expression' &&
        (annotation.hasError ||
          (!annotation.nextSibling && annotation.parent?.lastChild?.isMissing))
      )
        continue;
      projections = recordProjection(annotation, type, projections);
      if (type.type !== 'generic_type')
        grouped['@type.projection'] ??= syntheticCapture('@type.projection', type, '');
    }
    const property =
      groupedNodes['@declaration.property'] ??
      (groupedNodes['@type.optional-member'] ? annotation : undefined);
    if (property) {
      const value = fieldTypeCapture(property);
      if (value) {
        if (property.type === 'property_signature' && property.children.some((c) => c.type === '?'))
          projections = recordProjection(property, value, projections);
        else
          grouped['@declaration.field-type'] = syntheticCapture(
            '@declaration.field-type',
            value,
            canonicalTypeSpelling(value.text),
          );
      }
    }
    recordIndexedInvocationMember(indexedInvocations, groupedNodes);
    if (grouped['@declaration.function'])
      captureGenericResult(
        genericResults,
        groupedNodes['@declaration.function'],
        grouped['@declaration.function'].range,
      );
    if (invocationGuard && (memberAccess || groupedNodes['@type-binding.member-alias']))
      recordPropertyGuard(receiverGuards, groupedNodes, memberAccess, previousStatement);
    recordGuardDeclaration(receiverGuards, groupedNodes);
    const enumeration = groupedNodes['@declaration.enum'];
    if (enumeration) {
      const values = enumConstants(enumeration);
      indexSignatures = recordEnumIndexKeys(enumeration, values, indexSignatures);
      if (values.length) {
        enumValues ??= {};
        enumValues[`${enumeration.startPosition.row + 1}:${enumeration.startPosition.column}`] =
          values;
      }
    }
    const method = groupedNodes['@type-binding.return'];
    if (method?.type === 'method_definition' && hasMethodModifier(method, 'get')) {
      if (hasMethodModifier(method, 'static')) continue;
      grouped['@type.member-return'] = syntheticCapture('@type.member-return', method, '');
    }
    const nameTag = memberNameCaptureTag(grouped);
    const nameNode = nameTag && groupedNodes[nameTag];
    if (
      nameTag &&
      nameNode &&
      nameNode.type !== 'identifier' &&
      nameNode.type !== 'property_identifier' &&
      nameNode.type !== 'private_property_identifier'
    ) {
      const literal = methodPropertyName(nameNode);
      const key = literal ?? declaredSymbolKey(nameNode);
      if (key === undefined) continue;
      grouped[nameTag] = { ...grouped[nameTag], text: key };
      if (nameTag === '@type-binding.name') {
        // Same-named methods on different owners may return different types.
        grouped['@type.member-return'] = syntheticCapture('@type.member-return', nameNode, key);
      } else if (nameTag === '@declaration.name' && (literal === undefined || key.includes('.'))) {
        // Inheritance needs the resolved key for aliases and names containing dots.
        grouped['@declaration.literal-member-name'] = syntheticCapture(
          '@declaration.literal-member-name',
          nameNode,
          key,
        );
      }
    }
    if (!synthesizeTsJsClassIdentity(grouped, groupedNodes)) continue;
    const qualified = grouped['@reference.qualified-name'];
    if (qualified?.text.includes('\\'))
      grouped[qualified.name] = { ...qualified, text: canonicalTypeScriptName(qualified.text) };
    const ref = groupedNodes['@reference.type_reference'];
    if (ref && !bindTypeReferenceScope(grouped, ref, mappedAlias, inferred)) continue;

    // Decompose each `import_statement` / re-export `export_statement`
    // so `interpretTsImport` sees the kind/source/name/alias markers
    // it consumes. The raw query anchor carries only @import.statement.
    // Side-effect imports emit a non-binding marker so finalize can keep
    // the file-level dependency.
    if (grouped['@import.statement'] !== undefined) {
      const stmtCapture = grouped['@import.statement'];
      const stmtNode =
        findSelfOrAncestorOfTypes(groupedNodes['@import.statement'], [
          'import_type',
          'import_statement',
          'export_statement',
        ]) ??
        findNodeAtRange(tree.rootNode, stmtCapture.range, 'import_statement') ??
        findNodeAtRange(tree.rootNode, stmtCapture.range, 'export_statement');
      if (stmtNode !== null) {
        const decomposed = splitImportStatement(stmtNode, exportEvidence);
        for (const d of decomposed) out.push(d);
      }
      // If decomposition yielded nothing (malformed/bare anchor), drop
      // the match. Emitting a bare
      // @import.statement without kind/source would confuse the
      // central extractor.
      continue;
    }

    // Dynamic imports — decompose via the same path. `@import.dynamic`
    // is anchored on a `call_expression`, which the decomposer's
    // `splitDynamicImport` branch consumes.
    if (grouped['@import.dynamic'] !== undefined) {
      const dynCapture = grouped['@import.dynamic'];
      const callNode =
        findSelfOrAncestorOfType(groupedNodes['@import.dynamic'], 'call_expression') ??
        findNodeAtRange(tree.rootNode, dynCapture.range, 'call_expression');
      if (callNode !== null) {
        const decomposed = splitImportStatement(callNode);
        for (const d of decomposed) out.push(d);
      }
      continue;
    }

    // A body-local type can hide a name in the signature. Keep a distinct
    // block only for these bodies, using the existing type capture. Keeping
    // all function body blocks cost ~6% on the 762-file corpus.
    const typeScope = groupedNodes['@scope.class'];
    // The scope match precedes references even when the declaration match
    // follows them. A signature owns its parameters, the alias owns type uses.
    if (typeScope?.type === 'type_alias_declaration') {
      const scope = makeScopeId({ filePath, range: grouped['@scope.class'].range, kind: 'Class' });
      mappedAlias = {
        owner: typeScope,
        caller: syntheticCapture('@reference.caller-scope', typeScope, scope),
      };
    }
    const typeBody = typeScope?.parent;
    if (
      typeBody?.type === 'statement_block' &&
      FUNCTION_BODY_OWNER_TYPES.has(typeBody.parent?.type ?? '') &&
      !typeBodies?.has(typeBody.id)
    ) {
      typeBodies ??= new Set();
      typeBodies.add(typeBody.id);
      out.push({ '@scope.block': nodeToCapture('@scope.block', typeBody) });
    }
    if (grouped['@scope.block'] !== undefined) {
      const blockNode = groupedNodes['@scope.block'];
      const key = groupedNodes['@scope.type-parameters'];
      if (key) {
        // Both binders write one bare parameter. Only the true branch sees an
        // inferred parameter, even if the false branch uses the same name.
        const name = canonicalTypeScriptName(key.text);
        grouped['@scope.type-parameters'] = syntheticCapture(
          '@scope.type-parameters',
          key,
          '<' + name + '>',
        );
        if (blockNode.type === 'infer_type') {
          const branch = inferenceBranch(blockNode);
          if (!branch) continue;
          // Only the binder introduces a scope. The constraint belongs to the enclosing type.
          if (key.endIndex < blockNode.endIndex) {
            const binding = grouped['@scope.block'];
            const { endLine, endCol } = grouped['@scope.type-parameters'].range;
            grouped['@scope.block'] = {
              ...binding,
              range: { ...binding.range, endLine, endCol },
              text: sourceText.slice(blockNode.startIndex, key.endIndex),
            };
          }
          const scope = makeScopeId({
            filePath,
            range: grouped['@scope.block'].range,
            kind: 'Block',
          });
          inferred ??= new Map();
          const scopes = inferred.get(name) ?? new Map<number, Capture>();
          if (!scopes.has(branch.id))
            scopes.set(branch.id, syntheticCapture('@reference.lookup-scope', key, scope));
          inferred.set(name, scopes);
        }
        out.push(grouped);
        continue;
      }
      const parentType = blockNode?.parent?.type;
      if (parentType !== undefined && FUNCTION_BODY_OWNER_TYPES.has(parentType)) continue;
      if (blockNode === undefined || !blockDeclaresBinding(blockNode)) continue;
    }

    // `this.<field> = new …` inside a STATIC method types a static property,
    // not the instance field of the same name (#2807). Every other `this`-
    // rebinding context is already excluded by the pattern's nesting — see the
    // note on it in `query.ts`; `static` is an anonymous token, so no pattern
    // can negate it and the last case is dropped here.
    const thisFieldNode = groupedNodes['@type-binding.this-field'];
    const factory = groupedNodes['@type-binding.return'];
    const returnedType = groupedNodes['@type-binding.type'];
    // A free generic's own T has no meaning in its enclosing scope. Keep
    // the declaration's return metadata, and specialize at individual calls.
    if (
      (factory?.type === 'function_declaration' || factory?.type === 'function_signature') &&
      returnedType?.type === 'type_identifier' &&
      factory
        .childForFieldName('type_parameters')
        ?.namedChildren.some((param) => param.childForFieldName('name')?.text === returnedType.text)
    )
      continue;
    if (thisFieldNode !== undefined && isStaticMethodThis(thisFieldNode)) {
      continue;
    }

    // …and a `static` FIELD is a member of the class object, not of instances,
    // so it must not type the instance field of the same name either — see
    // `isStaticClassFieldBinding`. Both class-field anchors are tested: the
    // initializer form (`static p = new Wrong()`, `@type-binding.constructor`)
    // and the annotated form (`static p: Wrong`, `@type-binding.annotation`),
    // which collide on the Class scope the same way. The predicate self-gates on
    // the anchor's node type, so the local `variable_declarator` patterns that
    // share these tags are untouched.
    if (
      isStaticClassFieldBinding(
        groupedNodes['@type-binding.constructor'],
        TS_CLASS_FIELD_DEFINITION_TYPES,
      ) ||
      isStaticClassFieldBinding(
        groupedNodes['@type-binding.annotation'],
        TS_CLASS_FIELD_DEFINITION_TYPES,
      )
    ) {
      continue;
    }

    const bound =
      groupedNodes['@type-binding.assertion'] ?? groupedNodes['@type-binding.constructor'];
    if (bound?.hasError && brokenImportCast(bound.childForFieldName('value'))) continue;

    // Read generic arguments on the existing match. An optional capture
    // defers the whole pattern past the constructor reference for plain new.
    if (groupedNodes['@type-binding.constructor']?.type === 'variable_declarator') {
      if (groupedNodes['@type-binding.constructor'].childForFieldName('type')) {
        genericResults.annotatedConstructors ??= {};
        genericResults.annotatedConstructors[
          sourceRangeKey(grouped['@type-binding.constructor'].range)
        ] = true;
      }
      const args = type?.parent?.childForFieldName('type_arguments');
      if (args)
        grouped['@type.constructor-arguments'] = tsJsScopeCapture(
          '@type.constructor-arguments',
          args,
        );
    }
    captureIteration(grouped, groupedNodes['@type-binding.alias']);

    // `repo = new Value()` and `for (repo of values)` write a variable that
    // keeps its declared type, so they never take over a parameter (#4483).
    const writeNode =
      groupedNodes['@type-binding.constructor'] ?? groupedNodes['@type-binding.alias'];
    if (writeNode !== undefined && isTsVariableWrite(writeNode)) {
      grouped['@type-binding.write'] = syntheticCapture('@type-binding.write', writeNode, '');
    }

    // #1876: drop @declaration.function for array higher-order-method
    // callbacks (`const x = arr.map(a => …)`). The HOC-wrapped-arrow
    // pattern matches them, but the binding holds a value, not a callable.
    // The binding keeps its separate @declaration.const / .variable match,
    // and the arrow's own @scope.function match (a different pattern) is
    // untouched, so inner-call attribution falls through to the enclosing
    // scope instead of a phantom Function.
    const fnDeclAnchor = grouped['@declaration.function'];
    const unbound = groupedNodes['@callable.unbound'];
    if (unbound !== undefined) {
      captureFactoryReturn(returnedCallables, unbound, grouped['@callable.unbound'].range);
      grouped['@declaration.name'] = syntheticCapture(
        '@declaration.name',
        unbound,
        unboundCallableName(unbound)!,
      );
      if (unbound.childForFieldName('name') === null) {
        grouped['@declaration.binding-name'] = syntheticCapture(
          '@declaration.binding-name',
          unbound,
          '',
        );
      }
    }
    if (fnDeclAnchor !== undefined) {
      const arrowNode = findFunctionNode(
        tree.rootNode,
        fnDeclAnchor.range,
        groupedNodes['@declaration.function'],
      );
      if (unbound === undefined && arrowNode !== null && isArrayMethodCallbackArrow(arrowNode)) {
        continue;
      }
      if (
        arrowNode !== null &&
        (isBlockedDefaultExportHoc(arrowNode) || isComponentHelper(arrowNode))
      ) {
        continue;
      }
      // Pair-value built-in registrations (`{ timer: setTimeout(() => …) }`,
      // `{ later: promise.then(() => …) }`) bind handles/values, not
      // callables. See `isBlockedPairCallbackRegistration` for why this
      // gate lives emit-side rather than in the query predicates.
      if (arrowNode !== null && isBlockedPairCallbackRegistration(arrowNode)) {
        continue;
      }
      // #2723: a CJS export assignment must not register a SECOND module-scope
      // declaration for a name the file already declares lexically — the name
      // would become ambiguous and the resolver would drop the intra-module
      // edge that resolved before #2723.
      if (arrowNode !== null && isShadowedCjsExportAssignment(arrowNode, tree.rootNode)) {
        continue;
      }
      // #2723 follow-up: the member-assignment rule matches ANY identifier
      // receiver so an `exports` alias can be recognised. A receiver that is
      // not the exports object declares nothing at module scope — drop it, or
      // every `obj.handler = fn` would bind `handler` as a module symbol.
      if (arrowNode !== null && isUnexportedMemberAssignmentValue(arrowNode, tree.rootNode)) {
        continue;
      }

      if (
        arrowNode !== null &&
        !keepThisMemberDeclaration(
          arrowNode,
          tree.rootNode,
          grouped,
          groupedNodes,
          sourceMeta?.thisMemberUsesFunctionLabel,
        )
      ) {
        continue;
      }
      const name = groupedNodes['@declaration.name'];
      if (
        name?.type === 'property_identifier' &&
        arrowNode?.parent?.type === 'assignment_expression' &&
        cjsExportedName(arrowNode, tree.rootNode) === name.text
      ) {
        grouped['@declaration.is-exported'] = syntheticCapture(
          '@declaration.is-exported',
          name,
          'true',
        );
      }
    }

    const exportAnchor = grouped['@declaration.function'];
    if (exportAnchor !== undefined) {
      const fnNode = findFunctionNode(
        tree.rootNode,
        exportAnchor.range,
        groupedNodes['@declaration.function'],
      );
      if (fnNode !== null && isDefaultExportHocFunctionNode(fnNode)) {
        grouped['@declaration.name'] = syntheticCapture(
          '@declaration.name',
          fnNode,
          deriveDefaultExportHocName(filePath),
        );
        // The graph gives the exported wrapper a synthetic name. A named
        // callback's binding is scoped to that function expression.
        grouped['@declaration.is-exported'] = syntheticCapture(
          '@declaration.is-exported',
          fnNode,
          'true',
        );
        grouped['@declaration.is-default-export'] = syntheticCapture(
          '@declaration.is-default-export',
          fnNode,
          'true',
        );
        grouped['@declaration.named-exports'] = syntheticCapture(
          '@declaration.named-exports',
          fnNode,
          '[]',
        );
      }
    }

    // Synthesize arity metadata on function-like declaration anchors
    // before pushing the match. The registry uses these to narrow
    // overloads — TypeScript supports overload signatures via
    // function_signature, so `parameterTypes` is populated when
    // available.
    const declAnchor = pickFirstCapture(grouped, FUNCTION_DECL_TAGS);
    const declAnchorNode = pickFirstNode(groupedNodes, FUNCTION_DECL_TAGS);
    if (declAnchor !== undefined) {
      const fnNode = findFunctionNode(tree.rootNode, declAnchor.range, declAnchorNode);
      if (fnNode !== null) {
        recordAssignedCallable(fnNode, declAnchor, receiverFacts, returnedCallables);
        const arity = computeTsArityMetadata(fnNode, !!grouped['@declaration.overload-signature']);
        if (grouped['@declaration.overload-signature']) {
          const position = overloadImplementation(fnNode, {
            facts: receiverFacts,
            declaration: declAnchor.range,
          });
          if (position) grouped['@declaration.graph-position'] = position;
        }
        if (arity.parameterCount !== undefined) {
          grouped['@declaration.parameter-count'] = syntheticCapture(
            '@declaration.parameter-count',
            fnNode,
            String(arity.parameterCount),
          );
        }
        if (arity.requiredParameterCount !== undefined) {
          grouped['@declaration.required-parameter-count'] = syntheticCapture(
            '@declaration.required-parameter-count',
            fnNode,
            String(arity.requiredParameterCount),
          );
        }
        if (arity.parameterTypes !== undefined) {
          grouped['@declaration.parameter-types'] = syntheticCapture(
            '@declaration.parameter-types',
            fnNode,
            JSON.stringify(arity.parameterTypes),
          );
        }
        if (arity.declaredParameterTypes !== undefined) {
          grouped['@declaration.declared-parameter-types'] = syntheticCapture(
            '@declaration.declared-parameter-types',
            fnNode,
            JSON.stringify(arity.declaredParameterTypes),
          );
        }
        const result = grouped['@declaration.function'] && constFunctionResult(fnNode);
        if (result)
          grouped['@declaration.return-type'] = tsJsScopeCapture(
            '@declaration.return-type',
            result,
          );
        captureTsJsMethodReturn(fnNode, grouped);
        projections = recordTsJsMethodAccess(fnNode, grouped, filePath, projections);
      }
    }

    // Synthesize `@reference.arity` on every callsite so the registry's
    // arity filter can narrow overloads. Count the `argument` named
    // children of the backing `arguments` node. TypeScript constructor
    // calls use `new_expression`; regular calls use `call_expression`.
    //
    // JSX call anchors (`jsx_self_closing_element` / `jsx_opening_element`
    // captured by the TSX-only suffix in `query.ts`) intentionally do NOT carry
    // arity metadata. A JSX component used as a call argument (e.g.
    // `render(<Foo .../>)`) is itself a @reference.call.* anchor; without a guard
    // the ascent below would climb from it into the enclosing call_expression and
    // mis-attribute that call's arity to the component. The early guard skips
    // arity synthesis for JSX anchors — restoring the pre-#1951 range-based
    // behavior (the old findNodeAtRange found no call_expression at the JSX
    // element's range). The guard lives here, not inside findSelfOrAncestorOfTypes
    // (shared with the import-statement and function-scope ascents). This is
    // acceptable for React: components are virtually never overloaded in the
    // current GitNexus graph model, so name-only dispatch matches the single
    // component definition. A future props-arity-aware synthesizer would count
    // `jsx_attribute` children of the opening tag instead of `arguments`.
    const callAnchor = pickFirstCapture(grouped, CALL_TAGS);
    const callAnchorNode = pickFirstNode(groupedNodes, CALL_TAGS);
    const anchorIsJsxElement =
      callAnchorNode?.type === 'jsx_self_closing_element' ||
      callAnchorNode?.type === 'jsx_opening_element';
    if (
      callAnchor !== undefined &&
      grouped['@reference.arity'] === undefined &&
      !anchorIsJsxElement
    ) {
      const callNode =
        findSelfOrAncestorOfTypes(callAnchorNode, ['call_expression', 'new_expression']) ??
        findNodeAtRange(tree.rootNode, callAnchor.range, 'call_expression') ??
        findNodeAtRange(tree.rootNode, callAnchor.range, 'new_expression');
      if (callNode !== null) {
        // The TS grammar attaches await to the callee of an explicit generic call.
        // The compiler's call expression starts at the operand, after await.
        if (callAnchor.text.startsWith('await')) {
          const callee = callNode.childForFieldName('function');
          const operand =
            callee?.type === 'await_expression'
              ? callee.namedChildren.find((child) => child && child.type !== 'comment')
              : undefined;
          if (operand) {
            grouped[callAnchor.name] = {
              ...callAnchor,
              text: sourceText.slice(operand.startIndex, callNode.endIndex),
              range: {
                ...callAnchor.range,
                startLine: operand.startPosition.row + 1,
                startCol: operand.startPosition.column,
              },
            };
            awaitedCalls ??= new Map();
            awaitedCalls.set(callRangeKey(callAnchor.range), grouped[callAnchor.name]);
          }
        }
        const { args, tagged, evidence } = captureTsJsArguments(
          grouped,
          callNode,
          returnedCallables,
          undefined,
          copiedMutator,
        );
        if (grouped['@reference.call.free'] && !tagged) {
          captureResultCall(returnedCallables, callNode, grouped[callAnchor.name].range);
          captureGenericCall(genericResults, callNode, grouped[callAnchor.name].range, args);
        }
        recordIndexedInvocation(
          indexedInvocations,
          callNode,
          grouped[callAnchor.name].range,
          args,
          invocationGuard?.(groupedNodes['@reference.call.member']),
        );
        const applied = appliedCallTypes(callNode);
        if (applied) {
          receiverFacts.explicitCallTypes ??= {};
          receiverFacts.explicitCallTypes[callRangeKey(grouped[callAnchor.name].range)] =
            constructionTypes(applied, callNode.type !== 'new_expression');
        }
        if (evidence) {
          receiverFacts.callArguments ??= {};
          receiverFacts.callArguments[callRangeKey(grouped[callAnchor.name].range)] = evidence;
        }
      }
    }

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    // `@declaration.is-exported`: a verdict for every declaration the file's
    // export surface can decide (see `ts-js-export-marker.ts`); nothing where
    // it cannot, because absence is the honest answer there.
    addEsmExportMarkerCaptures(grouped, groupedNodes['@declaration.name'], exportEvidence);
    if (returnedDefaultId !== undefined && unbound?.id === returnedDefaultId)
      defaultDeclaration = grouped;
    const declaredName = groupedNodes['@declaration.name'];
    const declarator = declaredName?.parent;
    const declaration =
      declarator?.type === 'variable_declarator' ||
      (declarator?.type === 'internal_module' && declarator.parent?.type === 'expression_statement')
        ? declarator.parent
        : declarator;
    const statement =
      declaration?.parent?.type === 'export_statement' ? declaration.parent : declaration;
    if (declaredName && statement?.parent?.parent?.type === 'internal_module') {
      // The enclosing namespace owns this export list. File-level visibility
      // is recorded independently by addEsmExportMarkerCaptures.
      const body = statement.parent;
      const publications = namespacePublications(body);
      const local = canonicalTypeScriptName(declaredName.text);
      const aliases = publications.aliases.get(local);
      // One const initializer has both a variable and a callable capture.
      // Publishing both would make the exported function ambiguous.
      const callableVariable =
        grouped['@declaration.variable'] &&
        declaration?.firstChild?.type === 'const' &&
        callableKinds.has(declarator?.childForFieldName('value')?.type ?? '');
      const names = new Set(callableVariable ? undefined : aliases?.values);
      if (!callableVariable && (statement.type === 'export_statement' || publications.implicit))
        names.add(local);
      const erased = aliases && [...aliases.types].filter((name) => !names.has(name));
      if (erased?.length) {
        grouped['@declaration.type-only-exports'] = syntheticCapture(
          '@declaration.type-only-exports',
          declaredName,
          JSON.stringify(erased),
        );
      }
      grouped['@declaration.named-exports'] = syntheticCapture(
        '@declaration.named-exports',
        declaredName,
        JSON.stringify([...names]),
      );
    }

    captureTsJsReceiver(grouped, groupedNodes, receiverFacts);
    receiverRoot = groupedNodes['@reference.receiver'];
    recordFieldReceiverGuard(receiverGuards, receiverRoot);
    synthesizeReceiverChainCapture(grouped, receiverRoot, methodPropertyName, indexEvidence);
    if (
      grouped['@reference.call.member'] &&
      !grouped['@reference.receiver-chain'] &&
      receiverRoot?.type === 'subscript_expression'
    )
      captureIndexedCall(receiverRoot, receiverFacts, indexOperand);
    // Fresh allocations and receiver evidence must precede loop classification.
    capturePropertyOwner(
      grouped,
      groupedNodes,
      previousStatements,
      definiteBodies,
      propertyLoops,
      out,
    );
    out.push(grouped);

    // Synthesize `this` receiver type-bindings on every function-like
    // scope that is structurally a class member. `receiver-binding.ts`
    // handles the walk-up (method, method_signature, abstract
    // signature, arrow/function-expression assigned to a class field).
    // Arrow functions nested inside method bodies rely on scope-chain
    // lookup instead of synthesis — covered by `tsReceiverBinding`.
    const scopeFnAnchor = grouped['@scope.function'];
    if (scopeFnAnchor !== undefined) {
      projections = recordParameterProjection(
        groupedNodes['@scope.function'],
        scopeFnAnchor.range,
        tsJsFunctionParameters,
        projections,
      );
      const fnNode = findFunctionNode(
        tree.rootNode,
        scopeFnAnchor.range,
        groupedNodes['@scope.function'],
      );
      if (fnNode !== null) {
        captureDestructuredParamNames(fnNode, grouped);
        const synth = synthesizeTsReceiverBinding(fnNode);
        if (synth !== null) out.push(synth);
      }
    }
  }

  // Synthesize object-destructuring type bindings. The tree-sitter query
  // alone can't express "give me the field NAME and the RHS identifier
  // together" in a way that produces usable @type-binding.name /
  // @type-binding.type captures, so we walk `variable_declarator` nodes
  // whose `name:` is an `object_pattern` and synthesize per-field
  // bindings keyed to the receiver-path `rhsName.fieldName`. The
  // compound-receiver resolver's Case 3b then walks that path when the
  // destructured local is used as a receiver (e.g. `address.save()`).
  synthesizeDestructuringBindings(tree.rootNode, out, receiverFacts, indexOperand);
  synthesizeTsDestructuredParamBindings(tree.rootNode, out);
  synthesizeForOfMapTupleBindings(tree.rootNode, out);
  synthesizeTsInheritanceReferences(tree.rootNode, out);
  const namedTree = indexNamedTree(tree.rootNode);
  // CommonJS module-export declarations (#2723). Shared with the JavaScript
  // emitter: a `.ts` file in a CommonJS package uses the same forms, and
  // without this the default-export NODE was emitted with nothing declaring it
  // — the "found, zero callers" state this work exists to remove (#2729 F7).
  const localImports = synthesizeTsLocalImports(namedTree, filePath, out, {
    wrappedConstructors: true,
    exportSpecifiers: exportEvidence?.localSpecifiers,
    onModuleBindingWrite:
      returnedDefault && defaultDeclaration
        ? (written, write) => {
            if (
              defaultDeclaration &&
              written === returnedDefault.name &&
              returnedDefault.isPriorWrite(write)
            ) {
              defaultDeclaration = undefined;
            }
          }
        : undefined,
    cachedTree,
    receiverGuards,
    results: genericResults,
    receiverFacts,
    returnedCallables,
  });
  const callableFlows = synthesizeCallableFlowCaptures(
    namedTree,
    scopedCallableOptions(TS_CALLABLE_CAPTURE_OPTIONS, localImports.selectCallable),
  );
  if (awaitedCalls) {
    // Argument and invocation facts join the reference by its entire call range.
    for (const match of callableFlows) {
      const site = match['@callable-flow.argument'] ?? match['@callable-flow.invoke'];
      const call = site && awaitedCalls.get(callRangeKey(site.range));
      out.push(call ? { ...match, [site.name]: { ...call, name: site.name } } : match);
    }
  } else {
    out.push(...callableFlows);
  }

  applyCallableAliases(
    out,
    localImports.callableAliases,
    localImports.indexedCalls,
    groupedChoices,
    localImports.selectCallable,
  );
  if (returnedDefault && defaultDeclaration) {
    const { value } = returnedDefault;
    recordEsmDefault(exportEvidence, defaultDeclaration['@declaration.name']);
    defaultDeclaration['@declaration.is-exported'] = syntheticCapture(
      '@declaration.is-exported',
      value,
      'true',
    );
    // The default is the result of this invocation. Later factory writes
    // cannot replace an already exported function.
    defaultDeclaration['@declaration.independent-export'] = syntheticCapture(
      '@declaration.independent-export',
      value,
      'default',
    );
    defaultDeclaration['@declaration.is-default-export'] = syntheticCapture(
      '@declaration.is-default-export',
      value,
      'true',
    );
    defaultDeclaration['@declaration.named-exports'] = syntheticCapture(
      '@declaration.named-exports',
      value,
      '[]',
    );
  }
  const declarationFacts = { enumValues, indexSignatures, receiverGuards, projections };
  const declaredCastSites = synthesizeWrappedConstructorBindings(
    tree.rootNode,
    out,
    declarationFacts,
  );
  recordCommonJsModuleKind(
    tree.rootNode,
    filePath,
    sourceText,
    out,
    receiverFacts.callArguments,
    declarationFacts,
  );
  recordIndexedInvocationFacts(filePath, indexedInvocations);
  recordReturnedCallables(filePath, returnedCallables);
  recordGenericResults(filePath, genericResults);
  recordParamAccessGuards(tree.rootNode, filePath, out);
  // A declaration file describes the public API. It has no runtime stores
  // to module.exports, even when its extension specifies CommonJS.
  if (!isDeclarationFileTree(tree))
    synthesizeCjsModuleExports(namedTree, filePath, out, localImports);

  recordConditionalEsmExports(filePath, exportEvidence, out);
  dropOpaqueParameterWrites(
    out,
    localImports.opaqueParameterWrites,
    localImports.varRedeclarations,
  );
  markParameterRedeclarations(out, localImports.parameterRedeclarations);
  preservePromiseShadows(out, tree.rootNode, localImports, receiverFacts);
  recordAwaitedValue(filePath, receiverFacts);
  return preferDeclaredTypesInConstructorCasts(out, declaredCastSites);
}

/** Select matching nodes in the existing parent-first, right-to-left order. */
function relevantNodesRightFirst(root: SyntaxNode, types: readonly string[]): SyntaxNode[] {
  const candidates = root.descendantsOfType([...types]).map((node, ordinal) => ({
    node,
    ordinal,
    start: node.startIndex,
    end: node.endIndex,
  }));
  candidates.sort((a, b) => {
    if (a.start === b.start && a.end === b.end) return a.ordinal - b.ordinal;
    if (a.start <= b.start && a.end >= b.end) return -1;
    if (b.start <= a.start && b.end >= a.end) return 1;
    return b.start - a.start;
  });
  return candidates.map(({ node }) => node);
}

/**
 * Synthesize `@reference.inherits` captures from TypeScript class heritage so
 * the registry-primary scope-resolution path emits EXTENDS / IMPLEMENTS edges
 * (mirrors C# `synthesizeCsharpInheritanceReferences` / JS
 * `synthesizeJsInheritanceReferences`). Without this, TS inheritance edges came
 * only from the legacy heritage-capture leg (removed in #942), which the worker
 * pipeline drops for registry-primary languages — yielding 0 inheritance edges
 * in worker mode (issue #1951).
 *
 * Named classes and anonymous default-export classes supply an `extends_clause`
 * value and `implements_clause` types through their `class_heritage`. Generic
 * bases agree across both paths: `extends Base<T>` is captured by the legacy
 * `extends_clause value: (identifier)` already (the `type_arguments` are a
 * sibling field), and `implements IFoo<T>` is captured by a legacy clause
 * widened to read the `generic_type`'s `name:` identifier — so the registry
 * path keeps parity on SIMPLE (unqualified) generic bases too (#1951).
 * Qualified bases (`ns.Base`, `ns.Base<T>`, `ns.IFoo<T>`) are ALSO now at parity
 * (#1956 tri-review U2): the synth resolves them by their member_expression /
 * nested_type_identifier tail, and the legacy heritage query was widened with
 * matching arms (member_expression for extends, nested_type_identifier plain +
 * generic-wrapped for implements).
 *
 * `interface_declaration` and `abstract_class_declaration` heritage IS emitted
 * (#2842 review; both were silently skipped before, so `interface B extends A`
 * and `abstract class X implements I` produced no edge and every dispatch walk
 * dead-ended on a bodiless declaration). They reach their bases by different
 * shapes: an abstract class carries the same `class_heritage` child a concrete
 * one does, while an interface's bases hang off `extends_type_clause` directly.
 * The source clause supplies the edge kind so an interface extending another
 * interface keeps its EXTENDS relationship. The base lookup name is
 * normalized to its bare simple identifier (`BaseModel<string>` → `BaseModel`,
 * `models.Base` → `Base`) so `findClassBindingInScope` resolves it.
 */
function synthesizeTsInheritanceReferences(root: SyntaxNode, out: CaptureMatch[]): void {
  for (const node of relevantNodesRightFirst(root, [
    'interface_declaration',
    'class_declaration',
    'abstract_class_declaration',
    'class',
  ])) {
    if (node.type === 'class' && !classNameAnchor(node)) continue;
    // `interface B extends A, C` hangs its bases off an `extends_type_clause`
    // DIRECTLY on the interface — there is no `class_heritage` wrapper, so the
    // class path below cannot reach them (#2842 review). The clause's `type`
    // field is `multiple: true`, so `childForFieldName('type')` would silently
    // return only `A` and drop `C`; iterate the named children instead.
    if (node.type === 'interface_declaration') {
      for (const child of node.namedChildren) {
        if (child === null || child.type !== 'extends_type_clause') continue;
        for (const base of child.namedChildren) {
          emitTsInheritanceBase(base, out, 'type');
        }
      }
      continue;
    }

    // `abstract class X implements I` carries an identical `class_heritage`
    // child, so the existing body handles it once the node type is admitted.
    // Omitting it severed the only link between an interface and the concrete
    // classes below an abstract base — a whole subtree, not a leaf.
    // Find the `class_heritage` child (holds extends / implements clauses).
    let heritage: SyntaxNode | null = null;
    for (const child of node.namedChildren) {
      if (child !== null && child.type === 'class_heritage') {
        heritage = child;
        break;
      }
    }
    if (heritage === null) continue;

    for (const clause of heritage.namedChildren) {
      if (clause === null) continue;
      if (clause.type === 'extends_clause') {
        // `extends Foo` / `extends Foo<T>` — the base is the `value:` field
        // (an identifier; generics live in a sibling `type_arguments`).
        const value = clause.childForFieldName('value') ?? clause.firstNamedChild;
        emitTsInheritanceBase(value, out, 'value');
      } else if (clause.type === 'implements_clause') {
        // `implements IFoo, IBar<T>` — each base type is a direct named child.
        for (const base of clause.namedChildren) {
          emitTsInheritanceBase(base, out, 'type');
        }
      }
    }
  }
}

/** Keep the written qualifier even when the base is parenthesized. */
function emitTsInheritanceBase(
  base: SyntaxNode | null,
  out: CaptureMatch[],
  purpose: 'value' | 'type',
): void {
  if (base === null) return;
  const operand = purpose === 'value' ? unwrapTransparentReceiver(base) : base;
  const nameNode = terminalTsTypeNameNode(operand);
  if (nameNode === null) return;
  const namedBase = operand.type === 'generic_type' ? operand.childForFieldName('name') : operand;
  const qualified = namedBase && qualifiedHeritageName(namedBase);
  // An opaque receiver cannot establish an unqualified class of the same name.
  if (!qualified && namedBase?.type === 'member_expression') return;
  let argumentsNode: SyntaxNode | null = null;
  if (base.type === 'generic_type') argumentsNode = base.childForFieldName('type_arguments');
  else if (base.parent?.type === 'extends_clause')
    argumentsNode = base.parent.childForFieldName('type_arguments') ?? base.nextNamedSibling;
  const argumentTag = '@reference.type-arguments';
  out.push({
    [argumentTag]:
      argumentsNode?.type === 'type_arguments'
        ? nodeToCapture(argumentTag, argumentsNode)
        : syntheticCapture(argumentTag, base, ''),
    '@reference.inherits': nodeToCapture('@reference.inherits', base),
    '@reference.name': qualified
      ? syntheticCapture('@reference.name', nameNode, qualified)
      : nodeToCapture('@reference.name', nameNode),
    ...(qualified &&
      namedBase && {
        '@reference.qualified-name': syntheticCapture(
          '@reference.qualified-name',
          namedBase,
          qualified,
        ),
      }),
    '@reference.heritage-kind': syntheticCapture(
      '@reference.heritage-kind',
      base,
      base.parent?.type === 'implements_clause' ? 'IMPLEMENTS' : 'EXTENDS',
    ),
    '@reference.lookup-purpose': syntheticCapture('@reference.lookup-purpose', base, purpose),
  });
}

/** Resolve a TypeScript heritage base node to its bare simple-identifier node.
 *  `Foo` → `Foo`, `Foo<T>` (generic_type) → `Foo`, `models.Base`
 *  (nested_type_identifier / member_expression) → `Base`. Mirrors C#'s
 *  `terminalTypeNameNode`; returns null when no leaf identifier is reachable. */
function terminalTsTypeNameNode(node: SyntaxNode): SyntaxNode | null {
  switch (node.type) {
    case 'identifier':
    case 'type_identifier':
    // `extends ns.Base` parses as a member_expression whose tail is a
    // `property_identifier` (not a type_identifier) — treat it as a leaf name.
    case 'property_identifier':
      return node;
    case 'generic_type': {
      // generic_type has a `name:` field (type_identifier / nested_type_identifier);
      // recurse to strip the type_arguments and reach the bare base identifier.
      const name = node.childForFieldName('name') ?? node.firstNamedChild;
      return name === null ? null : terminalTsTypeNameNode(name);
    }
    case 'nested_type_identifier':
    case 'member_expression': {
      // Qualified `A.B.Base` → tail identifier `Base`.
      const tail = node.lastNamedChild;
      return tail === null ? null : terminalTsTypeNameNode(tail);
    }
    default:
      return null;
  }
}

function captureIndexedAssignment(
  local: SyntaxNode,
  value: SyntaxNode,
  out: CaptureMatch[],
  facts: ReceiverFacts,
  index: ReturnType<typeof createTsIndexOperandClassifier>,
) {
  const declaration = local.parent;
  if (
    declaration?.parent?.childForFieldName('kind')?.type !== 'const' ||
    declaration.childForFieldName('type')
  )
    return;
  const operands: IndexOperand[] = [];
  const indexed = captureIndexedCall(value, facts, index, operands);
  if (!indexed) return captureIndexedBinding(local, value, out, operands);
  const route = savedIndexRoute(indexed.producer, declaration.parent);
  if (!route) return;
  out.push({
    '@call-result-assignment.call': indexed.call,
    '@call-result-assignment.lhs': syntheticCapture(
      '@call-result-assignment.lhs',
      local,
      local.text,
    ),
    '@call-result-assignment.scope': syntheticCapture('@call-result-assignment.scope', local, ''),
    '@call-result-assignment.element': syntheticCapture(
      '@call-result-assignment.element',
      value,
      route,
    ),
  });
}

/**
 * Walk the AST and synthesize type-binding captures for object
 * destructuring of the form `const { field } = rhs` or
 * `const { field: alias } = rhs`. Pushes one synthetic CaptureMatch
 * per destructured identifier with:
 *
 *   - `@type-binding.name` → the local identifier
 *   - `@type-binding.type` → the compound path `rhs.field`
 *   - `@type-binding.destructured` anchor
 *
 * For array patterns, record immutable slots alongside the positional bindings.
 *
 * For a saved subscript, retain the indexed read before projecting any
 * position selected by an array pattern.
 */
function synthesizeDestructuringBindings(
  root: SyntaxNode,
  out: CaptureMatch[],
  facts: ReceiverFacts,
  index: ReturnType<typeof createTsIndexOperandClassifier>,
): void {
  for (const node of relevantNodesRightFirst(root, ['variable_declarator'])) {
    const nameNode = node.childForFieldName('name');
    const valueNode = node.childForFieldName('value');
    if (nameNode === null || valueNode === null) continue;
    const kind = nameNode.type;
    if (kind === 'identifier' && valueNode.type === 'subscript_expression') {
      captureIndexedAssignment(nameNode, valueNode, out, facts, index);
    } else if (
      valueNode.type === 'identifier' &&
      (kind === 'object_pattern' || kind === 'array_pattern')
    ) {
      captureDestructuredAliases(node, nameNode, valueNode.text, facts, out);
    } else if (kind === 'array_pattern' && index) {
      const source = unwrapLiteral(valueNode);
      if (source?.type === 'subscript_expression')
        captureIndexedBinding(nameNode, source, out, index);
    }
  }
}

export function captureDestructuredAliases(
  node: SyntaxNode,
  pattern: SyntaxNode,
  source: string,
  facts: ReceiverFacts,
  out: CaptureMatch[],
) {
  const immutable =
    node.parent?.childForFieldName('kind')?.type === 'const' && !node.childForFieldName('type');
  if (pattern.type === 'object_pattern') {
    for (const field of pattern.namedChildren) {
      if (field) captureObjectSlot(field, source, immutable, facts, out);
    }
    return;
  }
  // The positional pass binds mutable locals too. Retain the exact source
  // of an immutable slot before its binding is replaced by the element type.
  if (!immutable) return;
  for (const { local, path, rest, defaulted, parentDefaults } of arrayBindings(pattern)) {
    if (rest || defaulted !== undefined || parentDefaults?.some(Boolean)) continue;
    const anchor = nodeToCapture('@type-binding.destructured', local);
    facts.valueAliases ??= {};
    facts.valueAliases[sourceRangeKey(anchor.range)] = tupleBinding(source, path, false, undefined);
  }
}

function captureObjectSlot(
  field: SyntaxNode,
  source: string,
  immutable: boolean,
  facts: ReceiverFacts,
  out: CaptureMatch[],
) {
  const pair = field.type === 'pair_pattern';
  if (!pair && field.type !== 'shorthand_property_identifier_pattern') return;
  const local = pair ? field.childForFieldName('value') : field;
  const key = pair ? field.childForFieldName('key') : field;
  if (!local || !key || (pair && local.type !== 'identifier')) return;
  const path = `${source}.${key.text}`;
  const anchor = syntheticCapture('@type-binding.destructured', field, field.text);
  if (immutable && (!pair || key.type === 'property_identifier')) {
    facts.valueAliases ??= {};
    facts.valueAliases[sourceRangeKey(anchor.range)] = path;
  }
  out.push({
    '@type-binding.name': syntheticCapture('@type-binding.name', local, local.text),
    '@type-binding.type': syntheticCapture('@type-binding.type', field, path),
    '@type-binding.destructured': anchor,
  });
}

/** Expression wrappers peeled to reach the `new` expression of an initializer. */
const CONSTRUCTOR_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'parenthesized_expression',
  'satisfies_expression',
  'as_expression',
  'type_assertion',
  'non_null_expression',
]);

/**
 * Wrapper stacks the query already binds as `@type-binding.constructor`
 * when the constructor is a bare identifier: `new X() as T`, `new X()!` and
 * `new X() as unknown as T`. Emitting them here as well would duplicate the
 * binding. (The query has no member-expression form of these, so
 * `new models.X() as T` is still bound here.)
 */
const QUERY_BOUND_WRAPPER_STACKS: ReadonlySet<string> = new Set([
  'as_expression',
  'non_null_expression',
  'as_expression>as_expression',
]);

/** `as` targets the query's `@type-binding.assertion` patterns accept. */
const ASSERTION_TARGET_TYPES: ReadonlySet<string> = new Set([
  'type_identifier',
  'nested_type_identifier',
  'generic_type',
]);

/**
 * `const u = (new User())`, `((new User()))`, `new User() satisfies Shape`,
 * `(new User() satisfies Shape)!` — bind `u` to the constructed class.
 *
 * Parentheses, `satisfies` and `!` preserve the owner. An assertion can
 * change it, so the stack gets the same two bindings the query gives an
 * unwrapped `new X() as T`: the constructor (`constructor-inferred`) and,
 * for the outermost assertion, its target (`@type-binding.assertion`, which
 * outranks it). interpretTsTypeBinding drops a non-discriminating target
 * (`any`, `unknown`), so `(new X() as any)` still binds X while
 * `(new X() as Y)` binds Y. A query pattern matches one fixed nesting depth,
 * so arbitrary stacks are walked here.
 *
 * The matches are merged into `out` in source order rather than appended:
 * equal-strength bindings for one name resolve last-wins, so an appended
 * `let x = (new A())` would override a later `x = new B()`.
 */
function synthesizeWrappedConstructorBindings(
  root: SyntaxNode,
  out: CaptureMatch[],
  facts: { projections?: TypeProjections },
): Set<string> {
  const additions: CaptureMatch[] = [];
  const wrappedNames = new Set<string>();
  const declaredCastSites = new Set<string>();
  for (const node of root.descendantsOfType('variable_declarator')) {
    const nameNode = node.childForFieldName('name');
    const wrapped = nameNode?.type === 'identifier' ? peelConstructorWrappers(node) : null;
    if (nameNode === null || wrapped === null) continue;
    wrappedNames.add(canonicalTypeScriptName(nameNode.text));
    const { stack, constructorNode } = wrapped;
    const queryBound =
      constructorNode.type === 'identifier' && QUERY_BOUND_WRAPPER_STACKS.has(stack.join('>'));
    if (!queryBound) {
      additions.push(
        typeBindingMatch(
          node,
          nameNode,
          constructorNode,
          '@type-binding.constructor',
          wrapped.typeName,
        ),
      );
    }
    if (captureConstructorCast(node, nameNode, wrapped, additions, facts))
      declaredCastSites.add(sourceRangeKey(nodeToCapture('@type-binding.name', nameNode).range));
  }
  mergeWrappedBindings(out, additions, wrappedNames);
  return declaredCastSites;
}

/** Emit the unqueried targets. Return true when the existing captures need
 * a declared-type precedence check or a container's full spelling. */
function captureConstructorCast(
  node: SyntaxNode,
  name: SyntaxNode,
  wrapped: WrappedConstructor,
  additions: CaptureMatch[],
  facts: { projections?: TypeProjections },
) {
  const written = wrapped.outermostAs && castTarget(wrapped.outermostAs);
  if (!written) return false;
  const target = assertionTarget(written);
  const declared = node.childForFieldName('type');
  const imported = target?.type === 'import_type';
  if (!declared && imported) {
    // The terminal name needs the import's module and exact source range.
    // A missing export must never fall back to a same-named local class.
    const qualifier = target.childForFieldName('qualifier');
    const terminal = qualifier?.childForFieldName('name') ?? qualifier ?? target;
    facts.projections = recordProjection(node, target, facts.projections);
    additions.push({
      ...typeBindingMatch(node, name, terminal, '@type-binding.assertion'),
      '@type.projection': syntheticCapture('@type.projection', target, ''),
    });
    return false;
  }
  const queried = wrapped.stack[0] === 'as_expression' && ASSERTION_TARGET_TYPES.has(written.type);
  if (target && !queried && !imported)
    additions.push(typeBindingMatch(node, name, target, '@type-binding.assertion'));
  if (!declared) return target?.type === 'generic_type' || target?.type === 'array_type';
  const annotation = declared.lastNamedChild;
  const type = annotation?.type === 'parenthesized_type' && assertionTarget(annotation);
  if (type) additions.push(typeBindingMatch(node, name, type, '@type-binding.annotation'));
  return true;
}

/** Distinguish a written variable type from an equally strong cast on its initializer. */
function preferDeclaredTypesInConstructorCasts(
  matches: CaptureMatch[],
  sites: ReadonlySet<string>,
): CaptureMatch[] {
  if (sites.size === 0) return matches;
  const informative = new Set<string>();
  for (const [index, match] of matches.entries()) {
    const name = match['@type-binding.name'];
    const annotation = match['@type-binding.annotation'];
    if (!name || (!annotation && !match['@type-binding.assertion'])) continue;
    const site = sourceRangeKey(name.range);
    if (!sites.has(site)) continue;
    // Preserve a collection until element access. Readonly and Awaited
    // project a value's members without introducing a container.
    const type = match['@type-binding.type'];
    if (type && !/^(?:Readonly|Awaited)</u.test(type.text) && reducesToContainedType(type.text))
      matches[index] = { ...match, '@type.projection': { ...type, name: '@type.projection' } };
    if (annotation && interpretTsTypeBinding(matches[index])) informative.add(site);
  }
  if (!informative.size) return matches;
  return matches.filter((match) => {
    const name = match['@type-binding.assertion'] && match['@type-binding.name'];
    return !name || !informative.has(sourceRangeKey(name.range));
  });
}

interface WrappedConstructor {
  /** Wrapper node types from the declarator value inward. */
  readonly stack: readonly string[];
  /** The `new` expression's constructor: an identifier or member expression. */
  readonly constructorNode: SyntaxNode;
  readonly typeName: string;
  readonly outermostAs: SyntaxNode | null;
}

// An invalid import(path).T can parse as an ERROR followed by an ordinary
// type identifier. Neither the local T nor the constructor proves its type.
function brokenImportCast(value: SyntaxNode | null): boolean {
  return (
    value?.type === 'as_expression' &&
    value.hasError &&
    value.namedChildren.some((part) => part.isError && part.firstNamedChild?.type === 'import')
  );
}

/** Peel the declarator's value down to a wrapped `new X()`; null otherwise. */
function peelConstructorWrappers(declarator: SyntaxNode): WrappedConstructor | null {
  let value = declarator.childForFieldName('value');
  const stack: string[] = [];
  let outermostAs: SyntaxNode | null = null;
  while (value !== null && CONSTRUCTOR_WRAPPER_TYPES.has(value.type)) {
    stack.push(value.type);
    if (value.type === 'as_expression' || value.type === 'type_assertion') outermostAs ??= value;
    value =
      value.type === 'type_assertion'
        ? (castOperand(value) ?? null)
        : (value.namedChildren.find((child) => !child.isExtra) ?? null);
  }
  if (stack.length === 0 || value?.type !== 'new_expression' || brokenImportCast(outermostAs))
    return null;
  const constructorNode = value.childForFieldName('constructor');
  if (!constructorNode) return null;
  const typeName = constructorPath(constructorNode)?.path;
  return typeName ? { stack, constructorNode, typeName, outermostAs } : null;
}

/** Only discard arms that contribute no member. Keep competing owners
 * together for the existing union and intersection resolution policies. */
function assertionTarget(written: SyntaxNode): SyntaxNode | null {
  let target = unwrappedType(written);
  while (target?.type === 'union_type' || target?.type === 'intersection_type') {
    const union = target.type === 'union_type';
    const arms = codeChildren(target).filter((node) => {
      if (!union) return node.type !== 'object_type' || codeChildren(node).length > 0;
      return node.type !== 'literal_type' || (node.text !== 'null' && node.text !== 'undefined');
    });
    if (arms.length !== 1) return target;
    target = unwrappedType(arms[0]);
  }
  if (!target) return null;
  if (target.type === 'import_type') return target;
  return target.type === 'array_type' || ASSERTION_TARGET_TYPES.has(target.type) ? target : null;
}

function typeBindingMatch(
  declarator: SyntaxNode,
  nameNode: SyntaxNode,
  typeNode: SyntaxNode,
  anchor:
    | '@type-binding.constructor'
    | '@type-binding.assertion'
    | '@type-binding.annotation'
    | '@type-binding.alias',
  typeText = typeNode.text,
): CaptureMatch {
  const match: Record<string, Capture> = {
    '@type-binding.name': syntheticCapture('@type-binding.name', nameNode, nameNode.text),
    '@type-binding.type': syntheticCapture('@type-binding.type', typeNode, typeText),
    [anchor]: syntheticCapture(anchor, declarator, declarator.text),
  };
  // A qualifier in a compound type belongs to one arm, not the whole binding.
  if (typeNode.type === 'union_type' || typeNode.type === 'intersection_type')
    match['@type.projection'] = syntheticCapture('@type.projection', typeNode, '');
  return match;
}

/**
 * The extractor takes the last equally strong binding for each name. Query
 * matches and independently synthesized matches can arrive in different
 * orders, so sort the competing bindings by their identifier positions.
 */
function mergeWrappedBindings(
  out: CaptureMatch[],
  additions: readonly CaptureMatch[],
  wrappedNames: ReadonlySet<string>,
): void {
  if (wrappedNames.size === 0) return;
  for (const addition of additions) out.push(addition);

  const slots: number[] = [];
  const bindings: CaptureMatch[] = [];
  for (const [index, match] of out.entries()) {
    const name = match['@type-binding.name'];
    if (
      !name ||
      !match['@type-binding.type'] ||
      !wrappedNames.has(canonicalTypeScriptName(name.text))
    )
      continue;
    slots.push(index);
    bindings.push(match);
  }
  const ordered = bindingsInSourceOrder(bindings);
  for (const [i, slot] of slots.entries()) out[slot] = ordered[i];
}

/** Stable byte passes on Tree-sitter's unsigned row and column preserve same-site capture order. */
function bindingsInSourceOrder(bindings: CaptureMatch[]): CaptureMatch[] {
  const rangeOf = (match: CaptureMatch) => match['@type-binding.name'].range;
  const inOrder = bindings.every((match, index) => {
    if (index === 0) return true;
    const prev = rangeOf(bindings[index - 1]);
    const next = rangeOf(match);
    return (
      prev.startLine < next.startLine ||
      (prev.startLine === next.startLine && prev.startCol <= next.startCol)
    );
  });
  if (inOrder) return bindings;

  let input = bindings;
  let output = new Array<CaptureMatch>(bindings.length);
  const offsets = new Uint32Array(256);
  // Column is the secondary key. Each stable pass keeps all less-significant ordering.
  for (const key of ['startCol', 'startLine'] as const) {
    const first = rangeOf(input[0])[key];
    let varyingBits = 0;
    for (const match of input) varyingBits |= first ^ rangeOf(match)[key];
    for (let shift = 0; shift < 32; shift += 8) {
      if (((varyingBits >>> shift) & 255) === 0) continue;
      scatterBindingByte(input, output, offsets, key, shift);
      [input, output] = [output, input];
    }
  }
  return input;
}

function scatterBindingByte(
  input: readonly CaptureMatch[],
  output: CaptureMatch[],
  offsets: Uint32Array,
  key: 'startCol' | 'startLine',
  shift: number,
): void {
  const bucketOf = (match: CaptureMatch) =>
    (match['@type-binding.name'].range[key] >>> shift) & 255;
  offsets.fill(0);
  for (const match of input) offsets[bucketOf(match)]++;
  let next = 0;
  for (let bucket = 0; bucket < offsets.length; bucket++) {
    const count = offsets[bucket];
    offsets[bucket] = next;
    next += count;
  }
  for (const match of input) output[offsets[bucketOf(match)]++] = match;
}

/**
 * `for (const [k, v] of mapId)` over a `Map<K,V>` — synthesize per-slot
 * type bindings so `v` resolves like a `Map` iterator tuple element.
 * The sentinel also records whether an asynchronous iterator may supply the tuple.
 */
export function synthesizeForOfMapTupleBindings(root: SyntaxNode, out: CaptureMatch[]): void {
  for (const node of relevantNodesRightFirst(root, ['for_in_statement'])) {
    if (node.childForFieldName('operator')?.type !== 'of') continue;
    const left = node.childForFieldName('left');
    if (left?.type !== 'array_pattern') continue;
    const rhs = tsIterationSource(node);
    if (rhs) emitMapTupleBindings(node, left, rhs, out);
  }
}

function emitMapTupleBindings(
  node: SyntaxNode,
  left: SyntaxNode,
  rhs: string,
  out: CaptureMatch[],
) {
  const prefix = forAwait(node) ? '__ASYNC_MAP_TUPLE_' : '__MAP_TUPLE_';
  for (const {
    local: child,
    path: [slot, ...nested],
    rest,
    defaulted,
  } of arrayBindings(left)) {
    if (rest && !nested.length) continue;
    const localName = child.text;
    const item = `${prefix}${slot}__:${rhs}`;
    const projected = nested.length > 0 || defaulted !== undefined;
    const group: Record<string, Capture> = {
      '@type-binding.name': syntheticCapture('@type-binding.name', child, localName),
      '@type-binding.type': syntheticCapture(
        '@type-binding.type',
        child,
        projected ? tupleBinding(item, nested, rest, defaulted) : item,
      ),
      '@type-binding.map-tuple-entry': syntheticCapture(
        '@type-binding.map-tuple-entry',
        child,
        String(slot),
      ),
    };
    if (!projected) captureIterationCall(group, node, item);
    out.push(group);
  }
}

/** Find the first TypeScript function-like node at the given range.
 *  The `@scope.function` anchor range covers the whole node, but the
 *  tag alone doesn't identify which node type among the many TS
 *  function-likes. */
function findFunctionNode(
  rootNode: SyntaxNode,
  range: Capture['range'],
  anchorNode?: SyntaxNode,
): SyntaxNode | null {
  const fromAnchor = findSelfOrAncestorOfTypes(anchorNode, FUNCTION_NODE_TYPES);
  if (fromAnchor !== null) return fromAnchor;
  for (const nodeType of FUNCTION_NODE_TYPES) {
    const n = findNodeAtRange(rootNode, range, nodeType);
    if (n !== null) return n;
  }
  return null;
}
